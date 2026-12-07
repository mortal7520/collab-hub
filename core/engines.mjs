import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { makeError, nowIso, resolveRuntimeConfig, safeJsonParse, toWslPath } from './config.mjs';
import { getActiveCooldown, listAgents, setCooldown } from './db.mjs';
import { probeOfficialCli, RATE_LIMIT_RE, runOfficialCliTurn } from './cli-drivers.mjs';
import { probeCloudDriver, runCodexCloudTurn, runDotsGithubTurn, runGeminiCliTurn, runJulesCliTurn } from './cloud-drivers.mjs';
import { killProcessTree, runProcess } from './proc.mjs';
import { assertMagpieOAuthClean, getToolPath } from './tools.mjs';

const BATON_POOL = new Map();
let exitHookInstalled = false;

function destroyBaton(key, entry) {
  if (!entry) return;
  if (key && BATON_POOL.get(key) === entry) BATON_POOL.delete(key);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.closed) return;
  entry.closed = true;
  for (const w of entry.pending.values()) w.reject(makeError('BATON_CLOSED', 'DSH baton worker closed'));
  entry.pending.clear();
  try { entry.rl?.close(); } catch { /* ignore */ }
  killProcessTree(entry.child);
}

function getBatonWorker(nodeExe, launcher) {
  const key = `${nodeExe}::${launcher}`;
  const cur = BATON_POOL.get(key);
  if (cur && !cur.closed && cur.child.exitCode === null) return cur;
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => { for (const [k, e] of [...BATON_POOL]) destroyBaton(k, e); });
  }
  const child = spawn(nodeExe, [launcher], { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
  const entry = { key, child, pending: new Map(), nextId: 1, closed: false, rl: null, idleTimer: null, initialized: null };
  const resetIdle = () => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => { if (entry.pending.size === 0) destroyBaton(key, entry); }, 90000).unref();
  };
  child.on('exit', () => destroyBaton(key, entry));
  child.on('error', () => destroyBaton(key, entry));
  entry.rl = readline.createInterface({ input: child.stdout });
  entry.rl.on('line', (line) => {
    const msg = safeJsonParse(line.trim());
    if (!msg || msg.id === undefined || !entry.pending.has(msg.id)) return;
    const w = entry.pending.get(msg.id);
    entry.pending.delete(msg.id);
    if (entry.pending.size === 0) { child.unref(); resetIdle(); }
    if (msg.error) w.reject(makeError('BATON_RPC_ERROR', msg.error.message || 'Baton error'));
    else w.resolve(msg.result);
  });
  entry.rpc = (method, params, timeoutMs = 45000) => new Promise((resolve, reject) => {
    if (entry.closed) return reject(makeError('BATON_CLOSED', 'Baton worker closed'));
    child.ref();
    const id = entry.nextId++;
    const timer = setTimeout(() => {
      entry.pending.delete(id);
      reject(makeError('BATON_TIMEOUT', `Baton ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    entry.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  entry.initialized = entry.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v10', version: '10.0.0' } }, 15000)
    .then(() => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      resetIdle();
    });
  BATON_POOL.set(key, entry);
  return entry;
}

async function callDshBaton(toolName, args, cfg = resolveRuntimeConfig(), timeoutMs = 60000) {
  const { nodeExe, batonLauncher } = cfg.integrations;
  if (!batonLauncher || !fs.existsSync(batonLauncher)) throw makeError('DSH_UNCONFIGURED', 'dsh-baton launcher not configured');
  const worker = getBatonWorker(nodeExe, batonLauncher);
  await worker.initialized;
  const raw = await worker.rpc('tools/call', { name: toolName, arguments: args }, timeoutMs);
  if (raw?.isError) throw makeError('DSH_ERROR', (raw.content || []).map((c) => c.text || '').join('\n') || 'DSH tool error');
  return raw?.structuredContent || safeJsonParse((raw?.content || []).map((c) => c.text || '').join('\n'), { raw_text: (raw?.content || []).map((c) => c.text || '').join('\n') });
}

async function callMuseOperator(method, route, bodyObj = null, cfg = resolveRuntimeConfig()) {
  const { wslDistro, wslUser, museOperatorClient, musePublisherSocket } = cfg.integrations;
  if (!wslDistro || !wslUser || !museOperatorClient || !musePublisherSocket) {
    throw makeError('MUSE_UNCONFIGURED', 'Muse tailnet operator not configured');
  }
  const tmpFile = bodyObj ? path.join(cfg.dataDir, `muse-${Date.now()}.json`) : null;
  if (tmpFile) fs.writeFileSync(tmpFile, JSON.stringify(bodyObj), 'utf8');
  try {
    const args = ['-d', wslDistro, '-u', wslUser, '--exec', 'python3', museOperatorClient, '--socket', musePublisherSocket, method, route, ...(tmpFile ? ['--body-file', toWslPath(tmpFile)] : [])];
    const res = await runProcess('wsl.exe', args, { stepMs: 45000, totalMs: 50000, heartbeatMs: 45000 });
    const parsed = safeJsonParse(res.stdout.trim(), null);
    if (parsed !== null) return parsed;
    throw makeError('MUSE_ERROR', (res.stderr || res.stdout || `exit ${res.code}`).slice(0, 240));
  } finally {
    if (tmpFile) try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

export function selectEngine(db, {
  member = 'auto',
  role = 'implementer',
  intent = 'implement',
  exclude = [],
  requiredCapabilities = [],
} = {}) {
  const now = nowIso();
  const banned = new Set(exclude || []);
  const agents = listAgents(db, { onlyEnabled: true });

  const isEligible = (a) => {
    if (banned.has(a.id)) return { ok: false, reason: 'excluded' };
    if (a.driver === 'agy-acp' && intent === 'implement') return { ok: false, reason: 'agy_review_only' };
    if (requiredCapabilities.length && !requiredCapabilities.every((c) => a.capabilities.includes(c))) {
      return { ok: false, reason: 'missing_capability' };
    }
    const cd = getActiveCooldown(db, a.id, 'default', now);
    if (cd) return { ok: false, reason: `cooldown_until:${cd.until_at}` };
    if (a.status === 'offline' && a.fail_streak >= 3) return { ok: false, reason: 'offline' };
    return { ok: true };
  };

  if (member && member !== 'auto') {
    const picked = agents.find((a) => a.id === member);
    if (!picked) throw makeError('AGENT_NOT_FOUND', `Unknown or disabled engine: "${member}"`);
    const check = isEligible(picked);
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
    const check = isEligible(a);
    if (check.ok) return { agent: a, fallback_used: skipped.length > 0, skipped };
    skipped.push({ id: a.id, reason: check.reason });
  }
  throw makeError('NO_AVAILABLE_ENGINE', `No eligible engine available (skipped: ${skipped.map((s) => `${s.id}:${s.reason}`).join(', ')})`);
}

export async function runEngineTurn(db, agent, {
  cwd, prompt, intent = 'review', sessionId = null, externalId = null, trackKey = null, cfg = resolveRuntimeConfig(),
  approvalId = null, dryRun = false, onSpawn = null, onExternalRef = null, stepMs = 180000, totalMs = 300000, testExecutor = null,
} = {}) {
  try {
    if (typeof testExecutor === 'function') {
      return await testExecutor(agent, { cwd, prompt, intent, sessionId, externalId, trackKey, approvalId, dryRun, onSpawn, onExternalRef });
    }
    if (agent.driver === 'codex-cli') return await runOfficialCliTurn('codex', { cwd, prompt, intent, sessionId, cfg, trackKey, onSpawn, stepMs, totalMs });
    if (agent.driver === 'claude-cli') return await runOfficialCliTurn('claude', { cwd, prompt, intent, sessionId, cfg, trackKey, onSpawn, stepMs, totalMs });
    if (agent.driver === 'agy-acp') return await runOfficialCliTurn('agy', { cwd, prompt, intent, sessionId, cfg, trackKey, onSpawn, stepMs, totalMs });
    if (agent.driver === 'gemini-cli') return await runGeminiCliTurn({ cwd, prompt, intent, sessionId, trackKey, onSpawn, stepMs, totalMs });
    if (agent.driver === 'codex-cloud') return await runCodexCloudTurn({ cwd, prompt, externalId, cfg, trackKey, onSpawn, onExternalRef, stepMs, totalMs, envId: agent.config?.env_id, branch: agent.config?.branch });
    if (agent.driver === 'jules-cli') return await runJulesCliTurn({ cwd, prompt, externalId, trackKey, onSpawn, onExternalRef, stepMs, totalMs, repoName: agent.config?.repo_name });
    if (agent.driver === 'dots-github') return await runDotsGithubTurn(db, { cwd, prompt, externalId, approvalId: approvalId ?? agent.config?.approval_id ?? null, dryRun: Boolean(dryRun || agent.config?.dry_run), repoName: agent.config?.repo_name, onExternalRef, stepMs });
    if (agent.driver === 'dsh-baton') {
      // Persist run_id immediately on dsh_send; loop dsh_wait with cursor until explicit terminal state!
      let runId = externalId || null;
      let sid = sessionId || null;
      if (!runId) {
        const sent = await callDshBaton('dsh_send', { cwd, prompt, ...(sid ? { session_id: sid, mode: 'followup' } : {}) }, cfg, 60000);
        runId = sent?.run_id || null;
        sid = sent?.session_id || sid;
        if (runId || sid) onExternalRef?.({ external_id: runId, session_id: sid });
        if (!runId) {
          if (sent?.final_text) return { ok: true, session_id: sid, external_id: null, reattached: false, text: String(sent.final_text).slice(0, 32000) };
          throw makeError('DSH_MISSING_RUN_ID', 'dsh_send did not return a run_id or final_text');
        }
      }
      const DSH_TERMINAL_OK = new Set(['completed', 'done', 'succeeded', 'finished', 'idle', 'ended']);
      const DSH_RUNNING = new Set(['running', 'pending', 'queued', 'in_progress', 'dispatched']);
      const deadline = Date.now() + Math.max(45000, Number(stepMs) || 180000);
      let cursor = null;
      while (Date.now() < deadline) {
        const waited = await callDshBaton('dsh_wait', { run_id: runId, ...(cursor ? { cursor } : {}) }, cfg, 60000);
        if (waited?.cursor) cursor = waited.cursor;
        if (waited?.needs_input) {
          throw makeError('REMOTE_NEEDS_HUMAN', `DSH run ${runId} paused waiting for human input`, { external_id: runId });
        }
        const st = String(waited?.state || waited?.status || '').toLowerCase();
        if (['failed', 'error', 'cancelled', 'canceled'].includes(st)) {
          throw makeError('DSH_RUN_FAILED', `DSH run ${runId} ended with state=${st}: ${String(waited?.error || waited?.final_text || '').slice(0, 200)}`);
        }
        if (Boolean(waited?.timed_out) || DSH_RUNNING.has(st)) continue;
        if (DSH_TERMINAL_OK.has(st) || (!st && Boolean(waited?.final_text || waited?.reply))) {
          return { ok: true, session_id: sid, external_id: runId, reattached: Boolean(externalId), text: String(waited?.final_text || waited?.reply || JSON.stringify(waited)).slice(0, 32000) };
        }
        throw makeError('DSH_UNKNOWN_STATE', `DSH run ${runId} returned unrecognized state="${st}"`);
      }
      throw makeError('REMOTE_WAIT_TIMEOUT', `DSH run ${runId} still running after ${stepMs}ms (re-attach via resume without re-sending)`, { external_id: runId });
    }
    if (agent.driver === 'muse-tailnet') {
      let extId = externalId || null;
      let cur = null;
      if (!extId) {
        cur = await callMuseOperator('POST', '/v1/tasks', { prompt: String(prompt || ''), project_dir: cwd, ...(trackKey ? { idempotency_key: trackKey } : {}) }, cfg);
        extId = cur?.request_id || cur?.task_id || null;
        if (extId) onExternalRef?.({ external_id: extId, session_id: null });
        if (!extId && !(cur?.reply || cur?.result)) throw makeError('MUSE_MISSING_TASK_ID', 'Muse POST /v1/tasks returned neither request_id nor reply');
      }
      const MUSE_TERMINAL_OK = new Set(['completed', 'done', 'succeeded', 'replied']);
      const MUSE_RUNNING = new Set(['pending', 'queued', 'running', 'in_progress', 'dispatched']);
      const deadline = Date.now() + Math.max(30000, Number(stepMs) || 180000);
      while (true) {
        if (!cur && extId) cur = await callMuseOperator('GET', `/v1/tasks/${encodeURIComponent(extId)}`, null, cfg);
        const st = String(cur?.status || cur?.state || '').toLowerCase();
        if (['failed', 'error', 'cancelled', 'canceled'].includes(st)) {
          throw makeError('MUSE_TASK_FAILED', `Muse task ${extId || ''} ended with status=${st}`);
        }
        if (cur?.needs_input || st === 'needs_input') {
          throw makeError('REMOTE_NEEDS_HUMAN', `Muse task ${extId || ''} needs human input`, { external_id: extId });
        }
        if (MUSE_TERMINAL_OK.has(st) || (!st && Boolean(cur?.reply || cur?.result))) {
          return { ok: true, external_id: extId, reattached: Boolean(externalId), text: String(cur?.reply || cur?.result || JSON.stringify(cur)).slice(0, 32000) };
        }
        if (st && !MUSE_RUNNING.has(st)) {
          throw makeError('MUSE_UNKNOWN_STATE', `Muse task ${extId || ''} returned unrecognized status="${st}"`);
        }
        if (Date.now() >= deadline) {
          throw makeError('REMOTE_WAIT_TIMEOUT', `Muse task ${extId} still ${st || 'running'} after ${stepMs}ms (re-attach via resume)`, { external_id: extId });
        }
        cur = null;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
    if (agent.driver === 'magpie-api') {
      const guard = assertMagpieOAuthClean(agent.config?.magpie_config_paths || null);
      if (!guard.ok) throw makeError('MAGPIE_OAUTH_FORBIDDEN', `Refusing Magpie execution: ${guard.violations[0]?.reason}`);
      const baseUrl = String(agent.config?.base_url || process.env.MAGPIE_BASE_URL || 'http://127.0.0.1:8317').replace(/\/+$/, '');
      const u = new URL(baseUrl);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
        throw makeError('MAGPIE_NON_LOOPBACK_FORBIDDEN', 'Magpie gateway URL must be loopback');
      }
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(agent.config?.api_key_env && process.env[agent.config.api_key_env] ? { Authorization: `Bearer ${process.env[agent.config.api_key_env]}` } : {}) },
        body: JSON.stringify({ model: agent.config?.model || 'auto', messages: [{ role: 'user', content: String(prompt || '') }] }),
        signal: AbortSignal.timeout(Math.min(stepMs, 60000)),
      }).catch((e) => { throw makeError('MAGPIE_GATEWAY_UNAVAILABLE', `Magpie local gateway unavailable at ${baseUrl}: ${e.message}`); });
      if (res.status === 429) throw makeError('RATE_LIMITED', 'Magpie gateway returned HTTP 429', { is429: true });
      if (!res.ok) throw makeError('MAGPIE_HTTP_ERROR', `Magpie HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const data = await res.json();
      return { ok: true, text: String(data?.choices?.[0]?.message?.content || '').trim() };
    }
    if (agent.driver === 'generic-cli') {
      const cmd = agent.config?.command;
      if (!cmd) throw makeError('INVALID_AGENT_CONFIG', `generic-cli agent "${agent.id}" missing command`);
      const argv = (agent.config.args || []).map((a) => String(a).replace(/\{\{prompt\}\}/g, String(prompt || '')).replace(/\{\{cwd\}\}/g, String(cwd || '')));
      const res = await runProcess(cmd, argv, { cwd, stdinText: argv.some((a) => a === String(prompt || '')) ? null : String(prompt || ''), trackKey, stepMs, totalMs, onSpawn });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || `exit ${res.code}`).slice(0, 240);
        throw makeError(RATE_LIMIT_RE.test(detail) ? 'RATE_LIMITED' : 'CLI_EXIT_FAILED', detail, { is429: RATE_LIMIT_RE.test(detail) });
      }
      return { ok: true, text: res.stdout.trim() };
    }
    throw makeError('UNKNOWN_DRIVER', `Unsupported driver: ${agent.driver}`);
  } catch (err) {
    if (err?.is429 || err?.code === 'RATE_LIMITED' || RATE_LIMIT_RE.test(String(err?.message || ''))) {
      const cd = setCooldown(db, agent.id, Number(err.retry_after_s) || 300, err.message || 'HTTP 429 rate limited');
      err.is429 = true;
      err.cooldown = cd;
    }
    throw err;
  }
}

export async function steerEngine(db, task, message, cfg = resolveRuntimeConfig()) {
  const agent = listAgents(db).find((a) => a.id === task.member);
  if (!agent) throw makeError('AGENT_NOT_FOUND', `Unknown engine "${task.member}"`);
  if (agent.driver === 'dsh-baton' && task.session_id) {
    const r = await callDshBaton('dsh_send', { session_id: task.session_id, cwd: task.project_dir, prompt: message, mode: 'steer' }, cfg, 30000);
    return { ok: true, transport: 'dsh-baton:steer', result: r };
  }
  if (['codex-cli', 'claude-cli'].includes(agent.driver) && task.session_id) {
    if (task.status === 'running') {
      return { ok: true, transport: 'queued_note', note: 'Active turn running on worktree; steering note persisted in steps for next turn' };
    }
    const r = await runEngineTurn(db, agent, {
      cwd: task.worktree_path || task.project_dir, prompt: message, intent: 'implement',
      sessionId: task.session_id, trackKey: task.id, cfg,
    });
    return { ok: true, transport: `${agent.driver}:resume`, result: r };
  }
  return { ok: true, transport: 'queued_note', note: 'Steering note persisted in steps for next turn' };
}

export async function probeEngines(db, cfg = resolveRuntimeConfig()) {
  const agents = listAgents(db);
  const now = nowIso();
  const upd = db.prepare('UPDATE agents SET status = ?, fail_streak = ?, last_probe_at = ?, last_error = ? WHERE id = ?');
  const results = [];

  for (const a of agents) {
    let ok = false;
    let detail = '';
    if (a.driver === 'codex-cli') { const r = await probeOfficialCli('codex', cfg); ok = r.available; detail = r.version || r.error || ''; }
    else if (a.driver === 'claude-cli') { const r = await probeOfficialCli('claude', cfg); ok = r.available; detail = r.version || r.error || ''; }
    else if (a.driver === 'agy-acp') { const r = await probeOfficialCli('agy', cfg); ok = r.available; detail = r.version || r.error || ''; }
    else if (['gemini-cli', 'codex-cloud', 'jules-cli', 'dots-github'].includes(a.driver)) { const r = await probeCloudDriver(a.driver, cfg); ok = r.available; detail = r.detail; }
    else if (a.driver === 'dsh-baton') { ok = Boolean(cfg.integrations.batonLauncher && fs.existsSync(cfg.integrations.batonLauncher)); detail = ok ? 'baton launcher present' : 'unconfigured'; }
    else if (a.driver === 'muse-tailnet') { ok = Boolean(cfg.integrations.museOperatorClient && cfg.integrations.musePublisherSocket); detail = ok ? 'muse tailnet configured' : 'unconfigured'; }
    else if (a.driver === 'magpie-api') {
      const bin = getToolPath('magpie-cli', cfg);
      const oauth = assertMagpieOAuthClean();
      ok = Boolean(bin) && oauth.ok;
      detail = !oauth.ok ? 'BLOCKED: oauth detected in magpie config' : (bin ? 'magpie-cli ready' : 'missing');
    } else { ok = Boolean(a.enabled); detail = 'configured'; }

    const nextStreak = ok ? 0 : (a.fail_streak || 0) + 1;
    // 3-fail hysteresis prevents transient probe jitter from flapping an online lane offline
    const nextStatus = ok ? 'online' : (nextStreak >= 3 ? 'offline' : (a.status === 'online' ? 'degraded' : 'offline'));
    upd.run(nextStatus, nextStreak, now, ok ? null : detail.slice(0, 200), a.id);
    results.push({ id: a.id, driver: a.driver, status: nextStatus, fail_streak: nextStreak, detail });
  }
  return results;
}
