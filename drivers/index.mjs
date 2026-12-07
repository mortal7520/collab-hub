import { makeError, nowIso, parseRetryAfterSeconds, resolveRuntimeConfig } from '../core/config.mjs';
import { getActiveCooldown, listAgents, setCooldown } from '../core/db.mjs';
import { runProcess } from '../core/proc.mjs';
import { extractCliErrorTail, probeOfficialCli, RATE_LIMIT_RE, runGeminiCliTurn, runOfficialCliTurn } from './cli.mjs';
import { probeCloudDriver, runCodexCloudTurn, runCodyncTurn, runDotsGithubTurn, runJulesCliTurn, runMagpieTurn } from './cloud.mjs';
import { probeDshDriver, runDshBatonTurn, steerDshSession } from './dsh.mjs';
import { probeMuseDriver, runMuseTailnetTurn } from './muse.mjs';

export function selectEngine(db, {
  member = 'auto', role = 'implementer', intent = 'implement', exclude = [], requiredCapabilities = [],
} = {}) {
  const now = nowIso();
  const banned = new Set(exclude || []);
  const agents = listAgents(db, { onlyEnabled: true });

  const isEligible = (a, isAuto) => {
    if (banned.has(a.id)) return { ok: false, reason: 'excluded' };
    if (a.driver === 'agy-acp' && intent === 'implement') return { ok: false, reason: 'agy_review_only' };
    if (requiredCapabilities.length && !requiredCapabilities.every((c) => a.capabilities.includes(c))) {
      return { ok: false, reason: 'missing_capability' };
    }
    const cd = getActiveCooldown(db, a.id, 'default', now);
    if (cd) return { ok: false, reason: `cooldown_until:${cd.until_at}` };
    if (isAuto && a.status === 'needs_auth') return { ok: false, reason: 'needs_auth' };
    if (a.status === 'offline' && a.fail_streak >= 3) return { ok: false, reason: 'offline' };
    return { ok: true };
  };

  if (member && member !== 'auto') {
    const picked = agents.find((a) => a.id === member);
    if (!picked) throw makeError('AGENT_NOT_FOUND', `Unknown or disabled engine: "${member}"`);
    const check = isEligible(picked, false);
    if (!check.ok) throw makeError('ENGINE_UNAVAILABLE', `Engine "${member}" unavailable (${check.reason})`);
    return { agent: picked, fallback_used: false, skipped: [] };
  }

  const skipped = [];
  const sorted = [...agents].sort((a, b) => {
    const aRole = a.roles.includes(role) ? 0 : 1;
    const bRole = b.roles.includes(role) ? 0 : 1;
    return (aRole - bRole) || (a.priority - b.priority);
  });

  for (const a of sorted) {
    const check = isEligible(a, true);
    if (check.ok) return { agent: a, fallback_used: skipped.length > 0, skipped };
    skipped.push({ id: a.id, reason: check.reason });
  }
  throw makeError('NO_AVAILABLE_ENGINE', `No eligible engine available (skipped: ${skipped.map((s) => `${s.id}:${s.reason}`).join(', ')})`);
}

async function runGenericCli(agent, { cwd, prompt, trackKey, stepMs, totalMs, onSpawn }) {
  const cmd = agent.config?.command;
  if (!cmd) throw makeError('INVALID_AGENT_CONFIG', `generic-cli agent "${agent.id}" missing command`);
  const argv = (agent.config.args || []).map((a) => String(a).replace(/\{\{prompt\}\}/g, String(prompt || '')).replace(/\{\{cwd\}\}/g, String(cwd || '')));
  const res = await runProcess(cmd, argv, { cwd, stdinText: argv.some((a) => a === String(prompt || '')) ? null : String(prompt || ''), trackKey, stepMs, totalMs, onSpawn });
  if (res.code !== 0) {
    const detail = extractCliErrorTail(res, agent.id);
    const is429 = RATE_LIMIT_RE.test(detail);
    throw makeError(is429 ? 'RATE_LIMITED' : 'CLI_EXIT_FAILED', detail, { is429 });
  }
  return { ok: true, text: res.stdout.trim() };
}

const DRIVER_DISPATCH = Object.freeze({
  'codex-cli': (_db, _a, o) => runOfficialCliTurn('codex', o),
  'claude-cli': (_db, _a, o) => runOfficialCliTurn('claude', o),
  'agy-acp': (_db, _a, o) => runOfficialCliTurn('agy', o),
  'gemini-cli': (_db, _a, o) => runGeminiCliTurn(o),
  'dsh-baton': (_db, _a, o) => runDshBatonTurn(o),
  'muse-tailnet': (_db, _a, o) => runMuseTailnetTurn(o),
  'codex-cloud': (_db, a, o) => runCodexCloudTurn({ ...o, envId: a.config?.env_id, branch: a.config?.branch }),
  'jules-cli': (_db, a, o) => runJulesCliTurn({ ...o, repoName: a.config?.repo_name }),
  'dots-github': (db, a, o) => runDotsGithubTurn(db, { ...o, approvalId: o.approvalId ?? a.config?.approval_id ?? null, dryRun: Boolean(o.dryRun || a.config?.dry_run), repoName: a.config?.repo_name }),
  'codync-acp': (_db, a, o) => runCodyncTurn({ ...o, botName: a.config?.bot || null }),
  'magpie-api': (_db, a, o) => runMagpieTurn(a, o),
  'generic-cli': (_db, a, o) => runGenericCli(a, o),
});

export async function runEngineTurn(db, agent, opts = {}) {
  const fullOpts = {
    intent: 'review', sessionId: null, externalId: null, trackKey: null,
    cfg: resolveRuntimeConfig(), approvalId: null, dryRun: false, pollOnly: false,
    onSpawn: null, onExternalRef: null, stepMs: 180000, totalMs: 300000, testExecutor: null,
    ...opts,
  };
  try {
    if (typeof fullOpts.testExecutor === 'function') return await fullOpts.testExecutor(agent, fullOpts);
    const handler = DRIVER_DISPATCH[agent.driver];
    if (!handler) throw makeError('UNKNOWN_DRIVER', `Unsupported driver: ${agent.driver}`);
    return await handler(db, agent, fullOpts);
  } catch (err) {
    if (err?.is429 || err?.code === 'RATE_LIMITED' || RATE_LIMIT_RE.test(String(err?.message || ''))) {
      const parsed = Number(err.retry_after_s) || parseRetryAfterSeconds(err?.message || '') || 300;
      const cd = setCooldown(db, agent.id, parsed, err.message || 'HTTP 429 rate limited');
      err.is429 = true;
      err.cooldown = cd;
    }
    throw err;
  }
}

export async function steerEngine(db, task, message, cfg = resolveRuntimeConfig(), { testExecutor = null } = {}) {
  const agent = listAgents(db).find((a) => a.id === task.member);
  if (!agent) throw makeError('AGENT_NOT_FOUND', `Unknown engine "${task.member}"`);
  if (agent.driver === 'dsh-baton' && task.session_id) return steerDshSession(task, message, cfg);
  if (['codex-cli', 'claude-cli', 'gemini-cli'].includes(agent.driver) && task.session_id) {
    if (task.status === 'running') {
      return { ok: true, transport: 'queued_note', note: 'Active turn running on worktree; steering note persisted in steps for next turn' };
    }
    const steerIntent = task.constraints?.intent || (task.role === 'reviewer' ? 'review' : 'implement');
    const r = await runEngineTurn(db, agent, {
      cwd: task.worktree_path || task.project_dir, prompt: message, intent: steerIntent,
      sessionId: task.session_id, trackKey: task.id, cfg, testExecutor,
    });
    return { ok: true, transport: `${agent.driver}:resume`, intent: steerIntent, result: r };
  }
  return { ok: true, transport: 'queued_note', note: 'Steering note persisted in steps for next turn' };
}

async function probeOneAgent(a, cfg) {
  if (a.driver === 'codex-cli') return probeOfficialCli('codex', cfg);
  if (a.driver === 'claude-cli') return probeOfficialCli('claude', cfg);
  if (a.driver === 'agy-acp') return probeOfficialCli('agy', cfg);
  if (a.driver === 'gemini-cli') return probeOfficialCli('gemini', cfg);
  if (a.driver === 'dsh-baton') return probeDshDriver(cfg);
  if (a.driver === 'muse-tailnet') return probeMuseDriver(cfg);
  if (['codex-cloud', 'jules-cli', 'dots-github', 'codync-acp', 'magpie-api'].includes(a.driver)) return probeCloudDriver(a.driver, cfg);
  return { status: a.enabled ? 'online' : 'offline', available: Boolean(a.enabled), detail: 'configured' };
}

export async function probeEngines(db, cfg = resolveRuntimeConfig()) {
  const agents = listAgents(db);
  const now = nowIso();
  const upd = db.prepare('UPDATE agents SET status = ?, fail_streak = ?, last_probe_at = ?, last_error = ? WHERE id = ?');
  const results = [];

  const probed = await Promise.all(agents.map(async (a) => ({ a, r: await probeOneAgent(a, cfg) })));
  for (const { a, r } of probed) {
    const isOk = r.status === 'online';
    const nextStreak = isOk ? 0 : (r.status === 'needs_auth' ? 0 : (a.fail_streak || 0) + 1);
    const nextStatus = r.status === 'needs_auth'
      ? 'needs_auth'
      : (isOk ? 'online' : (nextStreak >= 3 ? 'offline' : (a.status === 'online' ? 'degraded' : 'offline')));
    upd.run(nextStatus, nextStreak, now, isOk ? null : String(r.detail || '').slice(0, 200), a.id);
    results.push({ id: a.id, driver: a.driver, status: nextStatus, fail_streak: nextStreak, detail: r.detail || '' });
  }
  return results;
}
