import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { evaluateBudget } from './budget.mjs';
import { INTEGRATIONS, MAIL_BASE_URL, MAIL_PORT, VALID_ROLES, isOptionalIntegrationConfigured, normalizeRole } from './config.mjs';
import { getMemberStatuses, isChannelProjectAuthDenied, logEvent, upsertMemberStatus } from './db.mjs';
import { clampNum, isPlainObject, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { listAgents, probeCustomAgent } from './registry.mjs';
import { getAgentCapabilityProfile, resolveTaskLane, scoreAgentForTask } from './router.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';

const execFileAsync = promisify(execFile);
const MAIL_CACHE_TTL_MS = 15000;
const ACTIVE_SESSION_STATES = new Set(['idle', 'ready', 'online', 'running', 'active']);
const BG_AUTO_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'claude-dual', 'generic-cli', 'openai-http']);
const INACTIVE_STATES = new Set(['offline', 'dormant', 'unconfigured', 'unknown', 'stale']);
const isActiveSession = (s) => ACTIVE_SESSION_STATES.has(String(s?.status || '').toLowerCase());

let cachedMailHealth = null;
let cachedMailAt = 0;

async function runQuiet(file, args, timeout = 10000) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return { ok: false, code: err.code, stdout: String(err.stdout || '').trim(), stderr: String(err.stderr || err.message || '').trim() };
  }
}

export async function probeDsh(runner = runQuiet, opts = {}) {
  const configured = opts.isConfigured !== undefined ? Boolean(opts.isConfigured) : isOptionalIntegrationConfigured('dsh');
  if (!configured) return { member: 'dsh', channel: 'dsh-baton', state: 'unconfigured', detail: 'Optional WSL DSH bridge not configured (integrations.json / env)' };
  if (process.platform !== 'win32' || !INTEGRATIONS.wslDistro || !INTEGRATIONS.wslUser || !INTEGRATIONS.dshSocket) {
    return { member: 'dsh', channel: 'dsh-baton', state: 'unconfigured', detail: 'Optional WSL DSH adapter not configured' };
  }
  const py = [
    'import json, os, stat, subprocess, sys',
    'r = subprocess.run(["systemctl", "is-active", sys.argv[1]], capture_output=True, text=True)',
    'p = sys.argv[2]; sock = os.path.exists(p) and stat.S_ISSOCK(os.stat(p).st_mode)',
    'print(json.dumps({"service": (r.stdout or "").strip() or "unknown", "sock": sock}))',
  ].join('; ');
  const res = await runner('wsl.exe', ['-d', INTEGRATIONS.wslDistro, '-u', INTEGRATIONS.wslUser, '--exec', 'python3', '-c', py, INTEGRATIONS.dshService, INTEGRATIONS.dshSocket], 10000);
  if (!res.ok) return { member: 'dsh', channel: 'dsh-baton', state: 'offline', detail: `WSL probe failed: ${res.stderr || res.code}` };
  const info = safeJsonParse(res.stdout.split(/\r?\n/).pop() || '{}', null);
  if (!info) return { member: 'dsh', channel: 'dsh-baton', state: 'offline', detail: `Invalid WSL probe output: ${res.stdout}` };
  return info.service === 'active' && info.sock === true
    ? { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'WSL dsh-web.service active & host.sock ready' }
    : { member: 'dsh', channel: 'dsh-baton', state: 'offline', detail: `service=${info.service}, host.sock=${info.sock ? 'ok' : 'missing'}` };
}

export async function probeMuse(runner = runQuiet, opts = {}) {
  const configured = opts.isConfigured !== undefined ? Boolean(opts.isConfigured) : isOptionalIntegrationConfigured('muse');
  if (!configured) return { member: 'muse', channel: 'muse-tailnet', state: 'unconfigured', detail: 'Optional Cloud Muse bridge not configured (integrations.json / env)' };
  const [opRes, tsRes] = await Promise.all([
    runner('wsl.exe', ['-d', INTEGRATIONS.wslDistro, '-u', INTEGRATIONS.wslUser, '--exec', 'python3', INTEGRATIONS.museOperatorClient, '--socket', INTEGRATIONS.musePublisherSocket, 'GET', '/whoami'], 12000),
    runner(INTEGRATIONS.tailscaleExe, ['status'], 8000),
  ]);
  let relayOk = false, relayDetail = 'publisher.sock unreachable';
  if (opRes.ok && opRes.stdout) {
    const parsed = safeJsonParse(opRes.stdout, null);
    if (parsed) { relayOk = parsed.ok === true; relayDetail = relayOk ? 'Tailnet relay online' : `relay status=${parsed.http_status}`; }
    else relayDetail = 'invalid operator response';
  }
  const peerLine = tsRes.ok && tsRes.stdout ? tsRes.stdout.split(/\r?\n/).find((l) => l.includes(INTEGRATIONS.musePeerIp)) : null;
  if (relayOk && peerLine && !/\boffline\b/i.test(peerLine)) return { member: 'muse', channel: 'muse-tailnet', state: 'online', detail: 'Tailnet relay & Muse peer online' };
  if (relayOk) return { member: 'muse', channel: 'muse-tailnet', state: 'dormant', detail: `${relayDetail}; Muse peer offline or unconfirmed` };
  return { member: 'muse', channel: 'muse-tailnet', state: 'offline', detail: relayDetail };
}

export async function probeClaudeCliProcess(runner = runQuiet) {
  if (process.platform !== 'win32' || !INTEGRATIONS.claudeWorkerClient) return { running: false, detail: 'Claude background relay not configured' };
  const psCmd = "if (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'claude-worker-runtime\\\\src\\\\background-relay-service\\.mjs' }) { 'RUNNING' } else { 'STOPPED' }";
  const ps = await runner('powershell.exe', ['-NoProfile', '-Command', psCmd], 8000);
  const running = ps.ok && /\bRUNNING\b/.test(ps.stdout);
  return { running, detail: running ? 'Background Claude CLI relay running' : 'Claude background relay stopped' };
}

export async function probeMailHub({ force = false } = {}) {
  if (MAIL_PORT === 0) return { ok: false, error: 'disabled' };
  const now = Date.now();
  if (!force && cachedMailHealth && (now - cachedMailAt) < MAIL_CACHE_TTL_MS) return cachedMailHealth;
  try {
    const res = await fetch(`${MAIL_BASE_URL}/mcp/`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'probe', method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-probe', version: '1.0.0' } } }),
      signal: AbortSignal.timeout(2500),
    });
    const info = safeJsonParse(await res.text(), null)?.result?.serverInfo;
    const server = info?.name || null, version = info?.version || null;
    cachedMailHealth = { ok: res.ok && server === 'mcp-agent-mail', status: res.status, server, version, url: `${MAIL_BASE_URL}/mail` };
  } catch (err) {
    cachedMailHealth = { ok: false, status: 0, server: null, version: null, url: `${MAIL_BASE_URL}/mail`, error: err.message };
  }
  cachedMailAt = now;
  return cachedMailHealth;
}

export async function probeAllMembers(db, { desktopObservations = null, runner = runQuiet, signal = null } = {}) {
  signal?.throwIfAborted?.();
  const [dshRes, museRes, claudeCli, mailHealth] = await Promise.all([probeDsh(runner), probeMuse(runner), probeClaudeCliProcess(runner), probeMailHub()]);
  signal?.throwIfAborted?.();
  upsertMemberStatus(db, dshRes);
  upsertMemberStatus(db, museRes);

  const allAgents = listAgents(db);
  if (isPlainObject(desktopObservations)) {
    for (const a of allAgents.filter((x) => x.driver === 'desktop-native' || x.driver === 'claude-dual')) {
      const obs = desktopObservations[a.id];
      if (!obs) continue;
      const sessions = Array.isArray(obs.sessions) ? obs.sessions : [], activeCount = sessions.filter(isActiveSession).length;
      if (a.id === 'claude') {
        upsertMemberStatus(db, activeCount > 0
          ? { member: 'claude', channel: 'desktop-native', state: 'online', sessions, detail: `Desktop priority: ${activeCount} active Claude Desktop session(s)` }
          : {
            member: 'claude', channel: claudeCli.running ? 'claude-cli' : 'desktop-native', state: claudeCli.running ? 'idle' : 'dormant', sessions,
            detail: `Desktop dormant (${sessions.length} session(s)); background CLI ${claudeCli.running ? 'fallback ready' : 'stopped'}`,
          });
      } else {
        const state = obs.state || (activeCount > 0 ? 'online' : (sessions.length > 0 ? 'dormant' : 'unknown'));
        upsertMemberStatus(db, { member: a.id, channel: 'desktop-native', state, sessions, detail: obs.detail || `${activeCount} active / ${sessions.length} total Desktop session(s)` });
      }
    }
  }

  const curClaude = getMemberStatuses(db).find((m) => m.member === 'claude');
  const claudeFresh = curClaude?.channel === 'desktop-native' && curClaude?.state === 'online' && !curClaude?.is_stale && (curClaude.sessions || []).some(isActiveSession);
  if (!claudeFresh) {
    upsertMemberStatus(db, curClaude?.cli_in_cooldown
      ? { member: 'claude', channel: 'claude-cli', state: 'cooldown', detail: `Desktop dormant; CLI in 429 cooldown (${curClaude.cooldown_remaining_s}s left). ${claudeCli.detail}` }
      : claudeCli.running
        ? { member: 'claude', channel: 'claude-cli', state: 'idle', detail: `Desktop dormant; CLI fallback ready (${claudeCli.detail})` }
        : { member: 'claude', channel: 'desktop-native', state: 'dormant', detail: 'Desktop dormant & CLI background relay stopped' });
  }

  const customAgents = allAgents.filter((a) => a.driver === 'generic-cli' || a.driver === 'openai-http');
  if (customAgents.length) {
    const customResults = [];
    for (let i = 0; i < customAgents.length; i += 4) {
      for (const r of await Promise.allSettled(customAgents.slice(i, i + 4).map((a) => probeCustomAgent(a)))) {
        if (r.status === 'fulfilled' && r.value) customResults.push(r.value);
      }
    }
    if (customResults.length) {
      try { runInTx(db, () => { for (const r of customResults) { try { upsertMemberStatus(db, r); } catch { /* ignore */ } } }); }
      catch { /* ignore batch status tx failure */ }
    }
  }

  logEvent(db, { eventType: 'roster.probed', actor: 'collab-hub', payload: { dsh: dshRes.state, muse: museRes.state, custom: customAgents.length, mail: mailHealth.ok } });
  return { checked_at: nowIso(), members: getMemberStatuses(db), mail_hub: mailHealth };
}

export function planDispatch(db, {
  role, prefer = [], exclude = [], requireLocalFiles = false, requireLinux = false, requireBackgroundAuto = false,
  desktopTtlMs, prompt = '', title = '', taskCategory = null, complexity = null, strategy = 'balanced', projectDir = null,
}) {
  const canonicalRole = normalizeRole(role);
  if (!VALID_ROLES.has(canonicalRole)) throw new Error(`Invalid role: ${role}`);
  const statuses = getMemberStatuses(db, desktopTtlMs !== undefined ? { desktopTtlMs } : {});
  const channelTelemetry = computeAgentTelemetry(db, { days: 30 }).channels || {};
  const excludeSet = new Set(exclude || []), preferList = Array.isArray(prefer) ? prefer : [];
  const useCap = Boolean((typeof prompt === 'string' && prompt.trim()) || (typeof title === 'string' && title.trim()) || taskCategory || complexity || (strategy && strategy !== 'balanced'));
  const laneInfo = useCap ? resolveTaskLane({ prompt, title, role: canonicalRole, taskCategory, complexity }) : null;
  const classification = laneInfo?.classification || null;

  const calibrationMap = new Map(), activeCounts = new Map();
  if (classification) {
    try { for (const r of db.prepare('SELECT member, delta FROM agent_skill_calibration WHERE category = ? AND attempts >= 2').all(classification.category)) calibrationMap.set(r.member, clampNum(r.delta, -12, 12, 0)); }
    catch { /* optional */ }
  }
  try { for (const r of db.prepare("SELECT member, COUNT(*) AS cnt FROM tasks WHERE state IN ('dispatching', 'running') GROUP BY member").all()) activeCounts.set(r.member, Number(r.cnt || 0)); }
  catch { /* optional */ }

  const eligible = [], skipped = [];
  const skip = (member, reason, extra = null) => skipped.push({ member, reason, ...(extra || {}) });

  for (const m of statuses) {
    if (excludeSet.has(m.member)) { skip(m.member, 'excluded_by_caller'); continue; }
    if (!(m.roles || []).includes(canonicalRole)) { skip(m.member, `role_${canonicalRole}_unsupported`); continue; }
    if (requireLocalFiles && (m.driver === 'muse-tailnet' || m.driver === 'openai-http')) { skip(m.member, `${m.driver}_has_no_direct_local_fs_write`); continue; }
    if (requireLinux && m.driver !== 'dsh-baton') { skip(m.member, 'requires_wsl_linux'); continue; }
    if (requireBackgroundAuto && !BG_AUTO_DRIVERS.has(m.driver)) { skip(m.member, 'desktop_requires_native_bridge_handoff'); continue; }
    if (requireBackgroundAuto && m.member === 'claude' && (m.channel !== 'claude-cli' || m.cli_in_cooldown)) { skip(m.member, m.cli_in_cooldown ? `claude_cli_in_cooldown_${m.cooldown_remaining_s}s` : 'claude_not_in_cli_mode'); continue; }
    if (m.in_cooldown || m.state === 'cooldown') { skip(m.member, `in_cooldown_${m.cooldown_remaining_s}s`, { detail: m.cooldown_reason }); continue; }
    if (INACTIVE_STATES.has(m.state)) { skip(m.member, `state_${m.state}`, { detail: m.detail }); continue; }
    if (projectDir && isChannelProjectAuthDenied(db, { member: m.member, channel: m.channel, projectDir })) {
      skip(m.member, 'channel_project_not_authorized', { channel: m.channel, detail: `Channel ${m.channel} was previously denied project authorization for ${projectDir}` });
      continue;
    }

    const budgetCheck = evaluateBudget(db, { member: m.member, ...(projectDir ? { projectDir } : {}) });
    if (budgetCheck.action === 'block') { skip(m.member, 'budget_exceeded_blocked', { detail: budgetCheck.matched_policies }); continue; }

    const prefIdx = preferList.indexOf(m.member);
    const tStats = channelTelemetry[`${m.member}::${m.channel || 'default'}`] || null;
    const capInfo = classification
      ? scoreAgentForTask(m, { category: classification.category, complexity: classification.complexity, strategy, calibrationDelta: calibrationMap.get(m.member) || 0 })
      : getAgentCapabilityProfile(m);
    const activeCount = activeCounts.get(m.member) || 0, loadPenalty = Math.min(18, activeCount * 6);

    let score = (prefIdx >= 0 ? 100 - prefIdx * 10 : 0)
      + (m.state === 'online' ? 40 : (m.state === 'idle' ? 30 : 0))
      + (!classification && m.member === 'claude' && m.channel === 'desktop-native' && m.state === 'online' ? 15 : 0)
      + (tStats?.reliability_delta || 0) - (tStats?.circuit_state === 'open' ? 8 : 0)
      - (budgetCheck.action === 'downgrade' ? 25 : 0)
      + (classification && Number.isFinite(capInfo.delta) ? capInfo.delta : 0) - loadPenalty;

    const reasons = [...(capInfo.reasons || [])];
    if (laneInfo && strategy !== 'cost' && laneInfo.preferred_members.includes(m.member)) { score += 8; reasons.push(`lane_affinity=${laneInfo.lane}(+8)`); }
    if (loadPenalty > 0) reasons.push(`active_load=${activeCount}(-${loadPenalty})`);

    eligible.push({
      member: m.member, name: m.name, driver: m.driver, channel: m.channel,
      execution_mode: m.channel === 'desktop-native' ? 'desktop_native_bridge' : 'background_auto',
      state: m.state, score, active_task_count: activeCount, capability_score: capInfo.capability_score ?? null,
      model_family: capInfo.model_family, model_tier: capInfo.tier, cost_tier: capInfo.cost_tier, routing_reasons: reasons,
      success_rate: tStats?.success_rate ?? null, circuit_state: tStats?.circuit_state ?? 'closed', avg_latency_ms: tStats?.avg_latency_ms ?? null, detail: m.detail,
    });
  }

  eligible.sort((a, b) => b.score - a.score);
  return {
    role: canonicalRole, ...(role && canonicalRole !== role ? { requested_role: role } : {}),
    ...(classification ? { task_classification: classification, task_lane: { lane: laneInfo.lane, sub_lane: laneInfo.sub_lane, sub_lane_owner: laneInfo.sub_lane_owner }, strategy } : {}),
    recommended: eligible[0] || null, candidates: eligible, skipped,
    degraded: skipped.some((s) => s.reason.startsWith('in_cooldown') || s.reason.startsWith('state_') || s.reason.includes('cooldown')),
  };
}
