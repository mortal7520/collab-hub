import { channelAllowed, recentEvidence, webAnswerer } from './routing.mjs';
import { makeError, nowIso, parseRetryAfterSeconds, resolveRuntimeConfig } from '../core/config.mjs';
import { getActiveCooldown, listAgents, setCooldown } from '../core/db.mjs';
import { runProcess } from '../core/proc.mjs';
import {
  AGY_NATIVE_DEFAULT_HEARTBEAT_MS,
  AGY_NATIVE_DEFAULT_STEP_MS,
  AGY_NATIVE_DEFAULT_TOTAL_MS,
  runAgyNativeImplementTurn,
} from './agy-native.mjs';
import { extractCliErrorTail, invalidateCliProbeCache, probeOfficialCli, RATE_LIMIT_RE, runGeminiCliTurn, runOfficialCliTurn } from './cli.mjs';
import { probeCloudDriver, runCodexCloudTurn, runCodyncTurn, runDotsGithubTurn, runJulesCliTurn, runMagpieTurn } from './cloud.mjs';
import { probeDshDriver, runDshBatonTurn, steerDshSession } from './dsh.mjs';
import { probeMuseDriver, runMuseTailnetTurn } from './muse.mjs';

const DOMAIN_PREFS = Object.freeze({
  ui: ['claude', 'agy', 'codex', 'codync', 'dsh'],
  backend: ['codex', 'claude', 'dsh', 'codync'],
  writing: ['agy', 'claude', 'muse', 'codync'],
  background: ['dsh', 'muse', 'codync', 'claude', 'codex'],
});

const DOMAIN_SIGNALS = Object.freeze({
  ui: /\b(?:ui|ux|css|html|frontend|tailwind|animation|typography|webpage|styling)\b|审美|界面|前端|配色|排版|动效|视觉/g,
  backend: /\b(?:backend|database|sqlite|sql|security|concurrency|mutex|race\s+condition|sandbox|kernel|refactor|transaction|lock)\b|后端|并发|安全|严谨|架构|内核|状态机|算法/g,
  writing: /\b(?:copywriting|readme|changelog|blog|article|essay|documentation|prose)\b|文案|写作|润色|长文|文档/g,
  background: /\b(?:wsl|linux|shell|bash|cron|cleanup|chore|smoke\s+test|batch|scrape)\b|杂活|后台|巡检|清理|脚本/g,
});

export function inferTaskDomain(prompt = '', role = 'implementer', requiredCapabilities = []) {
  const caps = new Set((requiredCapabilities || []).map((c) => String(c).toLowerCase()));
  if (caps.has('ui')) return 'ui';
  if (caps.has('background') || caps.has('local_linux')) return 'background';
  const txt = String(prompt || '').toLowerCase();
  if (!txt) return role === 'researcher' ? 'writing' : (role === 'tester' ? 'background' : null);
  let best = null;
  let bestScore = 0;
  for (const [dom, re] of Object.entries(DOMAIN_SIGNALS)) {
    const score = (txt.match(re) || []).length;
    if (score > bestScore) { bestScore = score; best = dom; }
  }
  return best;
}

const AGY_IMPLEMENT_CAPS = Object.freeze(['coding', 'local_fs']);
function isLocalCommandCap(cap) {
  return String(cap || '').trim().toLowerCase() === 'local_command';
}

function withDerivedAgentAccess(agent, { intent, role }) {
  if (agent.driver === 'codex-cli') {
    const capabilities = agent.capabilities.filter((c) => !isLocalCommandCap(c));
    if (intent === 'implement' && ['implementer', 'tester'].includes(role) && agent.roles.includes(role)
        && capabilities.includes('local_fs') && !['offline', 'needs_auth'].includes(agent.status)) {
      capabilities.push('local_command');
    }
    return { ...agent, capabilities };
  }
  const baseCaps = (agent.capabilities || []).filter((c) => !isLocalCommandCap(c));
  if (agent.driver !== 'agy-acp' || intent !== 'implement') {
    return baseCaps.length === (agent.capabilities || []).length
      ? agent
      : { ...agent, capabilities: baseCaps };
  }
  const roles = agent.roles.includes('implementer') ? agent.roles : [...agent.roles, 'implementer'];
  const capabilities = [...new Set([...baseCaps, ...AGY_IMPLEMENT_CAPS])];
  return { ...agent, roles, capabilities };
}

function autoAccess(agent, intent, role, caps, allowAutoAgy) {
  if (agent.driver === 'agy-acp' && intent === 'implement' &&
      (!allowAutoAgy || role !== 'implementer' || agent.status !== 'online' ||
       !AGY_IMPLEMENT_CAPS.every(c => caps.includes(c)))) return 'agy_review_only';
  if (!agent.roles.includes(role)) return 'missing_role';
  if (!channelAllowed(agent, caps)) return 'channel_not_requested';
  return null;
}

function pinnedEngine(agents, member, isEligible) {
  const picked = agents.find((a) => a.id === member);
  if (!picked) throw makeError('AGENT_NOT_FOUND', `Unknown or disabled engine: "${member}"`);
  const check = isEligible(picked, false);
  if (check.reason === 'missing_capability:local_command') {
    throw makeError('ENGINE_UNAVAILABLE', 'AGY cannot guarantee local_command. Use native implement for file preparation only (coding, local_fs) and a separately authorized host for commands.');
  }
  if (!check.ok) throw makeError('ENGINE_UNAVAILABLE', `Engine "${member}" unavailable (${check.reason})`);
  return { agent: check.agent, fallback_used: false, skipped: [], domain: null, routing: { mode: 'pinned' } };
}

export function selectEngine(db, {
  member = 'auto', role = 'implementer', intent: declaredIntent, allowAutoAgy = declaredIntent === 'implement', exclude = [], requiredCapabilities = [], prompt = '', domain = null, preferredMember = null,
} = {}) {
  const now = nowIso();
  const intent = declaredIntent ?? 'implement';
  const banned = new Set(exclude || []);
  const agents = listAgents(db, { onlyEnabled: true });
  if (!Array.isArray(requiredCapabilities)) throw makeError('INVALID_ARGUMENT', 'required_capabilities must be an array', { status_code: 400 });
  const requiresLocalCommand = requiredCapabilities.some(isLocalCommandCap);

  const isEligible = (a, isAuto) => {
    if (banned.has(a.id)) return { ok: false, reason: 'excluded' };
    if (!Array.isArray(a.roles)) return { ok: false, reason: 'missing_role' };
    const effective = withDerivedAgentAccess(a, { intent, role });
    const reason = isAuto && autoAccess(effective, intent, role, requiredCapabilities, allowAutoAgy);
    if (reason) return { ok: false, reason };
    if (a.driver === 'agy-acp' && requiresLocalCommand) {
      return { ok: false, reason: 'missing_capability:local_command' };
    }
    if (requiredCapabilities.length && !requiredCapabilities.every((c) => effective.capabilities.includes(c))) {
      return { ok: false, reason: 'missing_capability' };
    }
    const cd = getActiveCooldown(db, a.id, 'default', now);
    if (cd) return { ok: false, reason: `cooldown_until:${cd.until_at}` };
    if (isAuto && a.status === 'needs_auth') return { ok: false, reason: 'needs_auth' };
    if (a.status === 'offline' && (isAuto || a.fail_streak >= 3)) return { ok: false, reason: 'offline' };
    return { ok: true, agent: effective };
  };

  if (member && member !== 'auto') {
    return pinnedEngine(agents, member, isEligible);
  }

  const effDomain = domain || inferTaskDomain(prompt, role, requiredCapabilities);
  const prefs = Object.hasOwn(DOMAIN_PREFS, effDomain) ? DOMAIN_PREFS[effDomain] : [];
  const matchesDomain = prefs.length
    ? (historicalPrompt) => historicalPrompt && inferTaskDomain(historicalPrompt, role) === effDomain
    : null;
  const skipped = [];
  const eligible = [];
  for (const a of agents) {
    const check = isEligible(a, true);
    if (!check.ok) {
      skipped.push({ id: a.id, reason: check.reason });
      continue;
    }
    const evidence = recentEvidence(db, a, role, now, matchesDomain);
    if (evidence.blocked) {
      skipped.push({ id: a.id, reason: 'recent_access_failure' });
      continue;
    }
    const rank = prefs.indexOf(a.id);
    eligible.push({
      agent: check.agent, rank: rank < 0 ? prefs.length : rank,
      adjustment: evidence.adjustment, reworked: evidence.reworked, score: a.priority + evidence.adjustment,
    });
  }
  eligible.sort((a, b) => a.rank - b.rank || a.score - b.score || a.agent.priority - b.agent.priority);
  const preferred = eligible.find((e) => e.agent.id === preferredMember);
  const first = eligible[0];
  // Keep the sort transitive even when a neutral member separates the two.
  const alternative = !preferred && first?.rank < prefs.length && first.adjustment > 0
    ? eligible.find((e) => e.rank < prefs.length && e.adjustment < 0)
    : null;
  const pick = preferred || alternative || first;
  if (pick) {
    const routing = { mode: 'auto', domain: effDomain, eligible: eligible.length,
      priority: pick.agent.priority, ci_adjustment: pick.adjustment,
      filtered: [...new Set(skipped.map((s) => s.reason.split(':')[0]))] };
    if (alternative) {
      routing.domain_override = { reason: 'matched_ci', from: first.agent.id, to: pick.agent.id };
      if (first.reworked) routing.domain_override.reworked = first.reworked;
    }
    return { agent: pick.agent, fallback_used: skipped.some((s) => s.reason === 'recent_access_failure' ||
      agents.some((a) => a.id === s.id && a.priority < pick.agent.priority)), skipped, domain: effDomain, routing };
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

async function runWebAnswer({ config }, { cwd, prompt, trackKey, stepMs, totalMs, heartbeatMs = 60000, onSpawn }) {
  // The bridge adds 30 s to its timeout. Gemini buffers output. Only Muse sends poll heartbeats.
  const silent = config.site === 'gemini' ? heartbeatMs : Infinity;
  const seconds = Math.min(120, Math.floor((Math.min(stepMs, totalMs, silent) - 35000) / 1000));
  if (!Number.isFinite(seconds) || seconds < 20) throw makeError('WEB_BUDGET_TOO_SHORT', 'Not enough time for a web turn.');
  const end = '[[end-' + trackKey + ']]';
  const stdinText = prompt + '\n答复完成后，最后单独一行原样写 ' + end;
  const argv = [...config.args.slice(0, -1), cwd, '--task-id', trackKey, '--timeout', String(seconds), '--json'];
  const res = await runProcess(config.command, argv, { cwd, stdinText, trackKey, stepMs, totalMs, heartbeatMs, onSpawn });
  return browserReply(res, config.site, trackKey, end);
}

// The bridge may flatten partial replies into completed records.
function completeBody(reply, end) {
  const text = typeof reply === 'string' ? reply.trim() : '';
  const body = text.slice(0, -end.length).trimEnd();
  return text.endsWith('\n' + end) && !body.includes(end) ? body : '';
}

function receiptError(res, receipt, matched) {
  const timeout = receipt?.status === 'timeout' || ['TIMEOUT', 'EGO_PROCESS_TIMEOUT'].includes(receipt?.code);
  const causes = [];
  if (Number.isInteger(res.code) && res.code !== 0) causes.push('Bridge exit ' + res.code + '.');
  if (!matched) causes.push('Missing or mismatched task or site.');
  if (timeout) causes.push(matched ? 'Bridge timeout.' : 'Unattributed timeout reported.');
  return makeError('INCOMPLETE_WEB_ANSWER', [...causes, 'Inspect the incomplete bridge receipt before any further action.'].join(' '));
}

function browserReply(res, site, task, end) {
  let r;
  try { r = JSON.parse(res.stdout); } catch { /* an ambiguous receipt is not an answer */ }
  const matched = r?.task_id === task && r.site === site;
  const body = completeBody(r?.reply, end);
  if (matched && ['RATE_LIMITED','429','QUOTA_EXCEEDED'].includes(String(r.code))) {
    throw makeError('RATE_LIMITED', 'Browser provider rate limited this turn.');
  }
  if (!matched || !body || res.code !== 0 || r.code || r.ok !== true || r.status !== 'completed' || r.partial || r.deduplicated) {
    throw receiptError(res, r, matched);
  }
  return { ok: true, text: body };
}

const DRIVER_DISPATCH = Object.freeze({
  'codex-cli': (_db, _a, o) => runOfficialCliTurn('codex', o),
  'claude-cli': (_db, _a, o) => runOfficialCliTurn('claude', o),
  'agy-acp': (_db, _a, o) => (o?.intent === 'implement' ? runAgyNativeImplementTurn(o) : runOfficialCliTurn('agy', o)),
  'gemini-cli': (_db, _a, o) => runGeminiCliTurn(o),
  'dsh-baton': (_db, _a, o) => runDshBatonTurn(o),
  'muse-tailnet': (_db, _a, o) => runMuseTailnetTurn(o),
  'codex-cloud': (_db, a, o) => runCodexCloudTurn({ ...o, envId: a.config?.env_id, branch: a.config?.branch }),
  'jules-cli': (_db, a, o) => runJulesCliTurn({ ...o, repoName: a.config?.repo_name }),
  'dots-github': (db, a, o) => runDotsGithubTurn(db, { ...o, approvalId: o.approvalId ?? a.config?.approval_id ?? null, dryRun: Boolean(o.dryRun || a.config?.dry_run), repoName: a.config?.repo_name }),
  'codync-acp': (_db, a, o) => runCodyncTurn({ ...o, botName: o.botName || null, defaultBot: a.config?.bot || null, roleBots: a.config?.role_bots || null }),
  'magpie-api': (_db, a, o) => runMagpieTurn(a, o),
  'generic-cli': (_db, a, o) => o.cfg?.teamAnswer ? runWebAnswer(a, o) : runGenericCli(a, o),
});

const DEFAULT_TURN_MS = Object.freeze({ stepMs: 180000, totalMs: 300000 });
const AGY_NATIVE_TURN_MS = Object.freeze({
  stepMs: AGY_NATIVE_DEFAULT_STEP_MS,
  totalMs: AGY_NATIVE_DEFAULT_TOTAL_MS,
  heartbeatMs: AGY_NATIVE_DEFAULT_HEARTBEAT_MS,
});
function resolveTurnDeadlines(isAgyNative, raw) {
  const base = isAgyNative ? AGY_NATIVE_TURN_MS : DEFAULT_TURN_MS;
  const out = { stepMs: raw.stepMs ?? base.stepMs, totalMs: raw.totalMs ?? base.totalMs };
  if (isAgyNative) out.heartbeatMs = raw.heartbeatMs ?? base.heartbeatMs;
  else if (raw.heartbeatMs !== undefined) out.heartbeatMs = raw.heartbeatMs;
  return out;
}

function buildTurnOptions(agent, opts) {
  const raw = opts || {};
  const intent = raw.intent || 'review';
  const isAgyNative = Boolean(agent && agent.driver === 'agy-acp' && intent === 'implement');
  return {
    intent: 'review', sessionId: null, externalId: null, trackKey: null,
    cfg: resolveRuntimeConfig(), approvalId: null, dryRun: false, pollOnly: false,
    onSpawn: null, onExternalRef: null, testExecutor: null,
    ...raw,
    intent,
    ...resolveTurnDeadlines(isAgyNative, raw),
    refreshAgyProgress: agent?.driver === 'agy-acp' && intent === 'review' && raw.stepMs === undefined,
  };
}

function recordClientUnsupported(db, agent, message) {
  invalidateCliProbeCache(agent.id);
  db.prepare("UPDATE agents SET status = 'needs_auth', fail_streak = 0, last_error = ?, last_probe_at = ? WHERE id = ?")
    .run((message || 'client unsupported').slice(0, 200), nowIso(), agent.id);
}

function recordRateLimitCooldown(db, agent, err, message) {
  const parsed = Number(err.retry_after_s) || parseRetryAfterSeconds(message) || 300;
  err.is429 = true;
  err.cooldown = setCooldown(db, agent.id, parsed, message || 'HTTP 429 rate limited');
}

function recordTurnFailure(db, agent, err) {
  if (!err) return;
  const message = err.message ? String(err.message) : '';
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'CLIENT_UNSUPPORTED') recordClientUnsupported(db, agent, message);
  if (err.is429 || code === 'RATE_LIMITED' || (!code.startsWith('AGY_') && RATE_LIMIT_RE.test(message))) {
    recordRateLimitCooldown(db, agent, err, message);
  }
}

export async function runEngineTurn(db, agent, opts = {}) {
  const fullOpts = buildTurnOptions(agent, opts);
  const bind = fullOpts.cfg?.teamAnswer;
  if (bind && (agent.id !== bind.id || agent.family !== bind.family || agent.driver !== bind.driver ||
      fullOpts.role !== 'reviewer' || fullOpts.intent !== 'review' || !fullOpts.trackKey ||
      (bind.driver === 'generic-cli' && !webAnswerer(agent, bind.pool)))) {
    throw makeError('TEAM_ROUTE_CHANGED', 'The selected independent answer route changed.');
  }
  try {
    if (bind && (bind.task !== fullOpts.trackKey || bind.dir !== fullOpts.cwd || bind.prompt !== fullOpts.prompt)) {
      throw makeError('TEAM_ROUTE_CHANGED', 'The selected task, directory or question changed.');
    }
    if (typeof fullOpts.testExecutor === 'function') return await fullOpts.testExecutor(agent, fullOpts);
    const handler = DRIVER_DISPATCH[agent.driver];
    if (!handler) throw makeError('UNKNOWN_DRIVER', `Unsupported driver: ${agent.driver}`);
    return await handler(db, agent, fullOpts);
  } catch (err) {
    recordTurnFailure(db, agent, err);
    throw err;
  }
}

export async function steerEngine(db, task, message, cfg = resolveRuntimeConfig(), { testExecutor = null } = {}) {
  if (task?.file_set_corrupt || task?.constraints_corrupt || (task?.status === 'needs_human' && ['CORRUPT_FILE_SET', 'CORRUPT_CONSTRAINTS', 'FILE_SET_CHANGED'].includes(task?.error_code))) {
    throw makeError('CORRUPT_FILE_SET', `Refusing to steer corrupt or quarantined task "${task?.id || 'unknown'}"`, { status_code: 409 });
  }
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
  if (['codex-cloud', 'jules-cli', 'dots-github', 'codync-acp', 'magpie-api'].includes(a.driver)) return probeCloudDriver(a.driver, cfg, a.config || {});
  return { status: a.enabled ? 'online' : 'offline', available: Boolean(a.enabled), detail: 'configured' };
}

export async function probeEngines(db, cfg = resolveRuntimeConfig(), { concurrency = 2, probeFn = null } = {}) {
  const agents = listAgents(db);
  const now = nowIso();
  const upd = db.prepare('UPDATE agents SET status = ?, fail_streak = ?, last_probe_at = ?, last_error = ? WHERE id = ?');
  const results = [];
  const probed = new Array(agents.length);
  let cursor = 0;
  const runProbe = typeof probeFn === 'function' ? probeFn : probeOneAgent;

  // Bounded concurrency prevents 11-way subprocess probe storms on 16 GB RAM hosts; isolate per-agent probe errors
  const workers = Array.from({ length: Math.min(Math.max(1, Number(concurrency) || 2), agents.length) }, async () => {
    while (cursor < agents.length) {
      const idx = cursor++;
      const a = agents[idx];
      try {
        probed[idx] = { a, r: await runProbe(a, cfg) };
      } catch (err) {
        probed[idx] = { a, r: { status: 'offline', available: false, detail: `probe error: ${String(err?.message || err).slice(0, 160)}` } };
      }
    }
  });
  await Promise.all(workers);

  for (const { a, r } of probed) {
    // Preserve explicit CLIENT_UNSUPPORTED needs_auth state until API key / replacement auth is configured
    if (a.driver === 'gemini-cli' && a.status === 'needs_auth' && /no longer supported/i.test(String(a.last_error || '')) && !process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY && r.status === 'online') {
      results.push({ id: a.id, driver: a.driver, status: 'needs_auth', fail_streak: 0, detail: a.last_error });
      continue;
    }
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
