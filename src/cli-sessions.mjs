import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates, finalizeApprovalExecutionTx, releaseClaimedApprovalTx } from './approval-gates.mjs';
import { evaluateApprovalPolicy } from './approval-policy.mjs';
import { redactArtifactSecrets } from './artifacts.mjs';
import { evaluateBudget } from './budget.mjs';
import { cliRegistry, isSessionId, probeCliProvider, runProviderTurn } from './cli-session-drivers.mjs';
import { INTEGRATIONS, MAX_PROMPT_BYTES, loadPolicy, resolveProjectDir } from './config.mjs';
import { isProcessAlive, logEvent } from './db.mjs';
import { assertFleetNotPaused } from './executors.mjs';
import { makeError, nowIso, runInTx, sha256Hex } from './kernel/util.mjs';
import { frameTurnContext, readTurnContext } from './session-context.mjs';
import { bindSessionReturn, cliRequestTaskId } from './session-return-store.mjs';

const digest = (data) => sha256Hex(JSON.stringify(data));
const CHANNEL_PREFIX = 'cli-session/';
const SESSION_WHERE = 'project_dir = ? AND channel = ? AND member = ? AND session_id = ?';
const PRE_SEND_ERRORS = new Set([
  'CLI_NOT_FOUND', 'CLI_SPAWN_FAILED', 'CLI_SCRATCH_UNAVAILABLE', 'RUNTIME_UNAVAILABLE', 'INVALID_CLI_REGISTRY',
  'INVALID_CLI_PROFILE', 'CLI_PROFILE_UNSUPPORTED', 'INVALID_EPHEMERAL_SESSION', 'EPHEMERAL_UNSUPPORTED', 'WORKTREE_IDENTITY_CHANGED',
]);

function driverIdentity(config, runtime) {
  if (runtime === 'wsl') return digest([config, [INTEGRATIONS.wslDistro, INTEGRATIONS.wslUser]]);
  const e = process.env;
  const profile = config.protocol === 'codex' ? [e.CODEX_HOME] : config.protocol === 'claude' ? [e.CLAUDE_CONFIG_DIR] : [e.GEMINI_HOME, e.ANTIGRAVITY_HOME, e.AGY_HOME];
  return digest([config, [e.HOME, e.USERPROFILE, e.APPDATA, e.LOCALAPPDATA, e.XDG_CONFIG_HOME, e.XDG_DATA_HOME], profile]);
}

function projectForProvider(input, protocol, settings = {}) {
  if (protocol === 'claude' && !settings.extraRoots) {
    const roots = loadPolicy().claudeCliAllowedRoots;
    if (!Array.isArray(roots) || !roots.length) throw makeError('SCOPE_DENIED', 'Claude CLI has no configured project roots');
    settings = { ...settings, workspaceRoot: roots[0], extraRoots: roots.slice(1) };
  }
  return resolveProjectDir(input, settings);
}

const latestSession = (db, project, channel, provider, sessionId) => db.prepare(
  `SELECT *, MIN(created_at) OVER() AS session_created_at FROM tasks WHERE ${SESSION_WHERE} ORDER BY COALESCE(attempted_at, created_at) DESC, rowid DESC LIMIT 1`,
).get(project, channel, provider, sessionId);

export function resolveCliSessionOrigin(db, input, deps = {}) {
  const { provider, runtime = 'native', project_dir, session_id } = input ?? {};
  if (!provider || !['native', 'wsl'].includes(runtime) || !isSessionId(session_id)) throw makeError('INVALID_RETURN_ORIGIN', 'Supply the exact CLI provider, project, runtime and original session ID');
  const config = (deps.registry ?? cliRegistry()).get(provider);
  if (!config) throw makeError('UNKNOWN_CLI_PROVIDER', 'Unregistered CLI provider');
  const dir = projectForProvider(project_dir, config.protocol, deps.projectRoots);
  const row = latestSession(db, dir.path, CHANNEL_PREFIX + runtime, provider, session_id);
  if (!row) throw makeError('UNKNOWN_SESSION', 'Session does not belong to this project and runtime');
  const meta = JSON.parse(row.meta_json);
  if (meta.ephemeral) throw makeError('EPHEMERAL_SESSION', 'One-shot reviews cannot receive persistent results');
  return { provider, runtime, project_dir: dir.path, session_id, task_id: row.task_id, intent: meta.intent ?? 'review' };
}

export function assertReturnWorkerProject(row, deps = {}) {
  let protocol = null;
  if (row.channel?.startsWith(CHANNEL_PREFIX)) {
    const config = (deps.registry ?? cliRegistry()).get(row.member);
    if (!config) throw makeError('UNKNOWN_CLI_PROVIDER', 'Unregistered CLI worker');
    protocol = config.protocol;
  }
  projectForProvider(row.project_dir, protocol, deps.projectRoots);
}

function matchesLegacyDriver(meta, config, runtime) {
  if (meta.owner_host || config.protocol === 'acp') return false;
  const e = process.env;
  return meta.driver_sha256 === digest([config, runtime === 'wsl' ? [INTEGRATIONS.wslDistro, INTEGRATIONS.wslUser] : [e.HOME, e.USERPROFILE, e.CODEX_HOME, e.CLAUDE_CONFIG_DIR, e.APPDATA]]);
}

function linkedWorktree(dir) {
  const real = (f) => fs.realpathSync.native(f);
  const gitfile = path.join(dir, '.git');
  try {
    if (!fs.lstatSync(gitfile).isFile()) return null;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 }).trim();
    const [top, admin, common] = [real(git('rev-parse', '--show-toplevel')), real(git('rev-parse', '--absolute-git-dir')), real(git('rev-parse', '--path-format=absolute', '--git-common-dir'))];
    if (top !== real(dir) || path.dirname(admin) !== real(path.join(common, 'worktrees')) || real(fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim()) !== real(gitfile)) return null;
    const st = fs.statSync(dir, { bigint: true });
    return digest([top, admin, common, String(st.dev), String(st.ino)]);
  } catch { return null; }
}

function receipt(row) {
  const { request_id, intent, ephemeral = false, retryable_before_send, turn_context, error_summary_safe } = JSON.parse(row.meta_json);
  return {
    task_id: row.task_id, request_id, intent: intent ?? 'review', role: row.role, ephemeral,
    resumable: !ephemeral && Boolean(row.session_id) && !['running', 'uncertain'].includes(row.state),
    provider: row.member, runtime: row.channel.slice(CHANNEL_PREFIX.length), project_dir: row.project_dir,
    session_id: row.session_id, state: row.state, created_at: row.session_created_at ?? row.created_at, updated_at: row.updated_at,
    ...(turn_context ? { turn_context } : {}),
    ...(row.error_code ? {
      error_code: row.error_code, retryable_before_send: Boolean(retryable_before_send),
      ...(error_summary_safe === 1 && row.error_message ? { error_message: redactArtifactSecrets(row.error_message).text.slice(0, 300) } : {}),
    } : {}),
  };
}

const respond = (action, row) => ({
  ok: row.state === 'completed', action, request_id: JSON.parse(row.meta_json).request_id, session: receipt(row),
  ...(row.result_text !== null ? { result: row.result_text } : {}),
});

export const matchCliCooldown = (cd, provider, channel, nowMs = Date.now()) => (
  Date.parse(cd?.cooldown_until) > nowMs && (!cd.cooldown_channel || cd.cooldown_channel === `${provider}-cli` || cd.cooldown_channel === channel) ? cd : null
);
export const readCliCooldown = (db, provider, channel) => matchCliCooldown(db.prepare('SELECT cooldown_until, cooldown_channel FROM member_status WHERE member = ?').get(provider), provider, channel);

function reconcileRequest(db, row, input) {
  if (input.outcome !== 'abandon' || input.provider_stopped !== true || typeof input.note !== 'string' || !input.note.trim() || input.note.length > 500) {
    throw makeError('RECONCILE_CONFIRMATION_REQUIRED', 'Confirm the provider stopped and supply an abandonment note of 1-500 characters');
  }
  if (!row) throw makeError('UNKNOWN_SESSION_REQUEST', 'No matching request in this project and runtime');
  if (row.error_code === 'SESSION_ABANDONED') return { ...respond('reconcile', row), ok: true };
  if (!['running', 'uncertain'].includes(row.state)) throw makeError('SESSION_NOT_RECONCILABLE', 'Only interrupted or uncertain requests need reconciliation');
  const meta = JSON.parse(row.meta_json);
  if ((meta.owner_host && meta.owner_host !== os.hostname()) || (meta.owner_platform && meta.owner_platform !== process.platform)) throw makeError('SESSION_HOST_MISMATCH', 'Reconcile on the recorded execution host and platform');
  if ((row.state === 'running' && isProcessAlive(meta.coordinator_pid)) || isProcessAlive(meta.provider_pid)) throw makeError('SESSION_PROCESS_ACTIVE', 'The original coordinator or provider process is still alive');
  if (meta.claimed_approval_id) finalizeApprovalExecutionTx(db, { approvalId: meta.claimed_approval_id });
  const now = nowIso();
  const note = redactArtifactSecrets(input.note.trim()).text;
  db.prepare("UPDATE tasks SET state = 'failed', error_code = 'SESSION_ABANDONED', error_message = ?, meta_json = json_set(meta_json, '$.error_summary_safe', 1), updated_at = ?, completed_at = ? WHERE task_id = ?").run(note, now, now, row.task_id);
  logEvent(db, { eventType: 'cli_session.abandoned', actor: 'operator', payload: { task_id: row.task_id, request_id: meta.request_id, note } });
  return { ...respond('reconcile', db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(row.task_id)), ok: true };
}

function checkActor(db, provider, dir, approvalId, gateInput, needsApproval, forceApprovalRecord = false) {
  assertFleetNotPaused(db);
  const cooldown = readCliCooldown(db, provider, gateInput.extra.channel);
  if (cooldown) throw makeError('PROVIDER_COOLDOWN', 'CLI provider is in cooldown', { retry_at: cooldown.cooldown_until, channel: gateInput.extra.channel });
  const gate = evaluateExecutionGates(db, { ...gateInput, approvalId, allowPolicyAutoApprove: !forceApprovalRecord });
  if (gate.decision === 'deny') throw makeError(gate.code || 'EXECUTION_BRAKE_DENIED', gate.reason);
  let effectiveNeeds = needsApproval;
  if (!approvalId) {
    const policy = evaluateApprovalPolicy(db, { actionType: 'cli_session', member: provider, role: gateInput.role, surface: 'cli', prompt: gateInput.prompt, title: gateInput.title, projectDir: dir.path, payloadSha256: gate.payload_sha256 });
    if (policy.decision === 'deny') throw makeError(policy.code || 'CLOSED_REDLINE_DENIED', policy.reason);
    if (policy.mode === 'strict_manual') effectiveNeeds = true;
    if (effectiveNeeds && !forceApprovalRecord && gate.decision !== 'require_approval' && policy.decision === 'auto_approve') {
      if (gate.code !== 'POLICY_AUTO_APPROVED') {
        logEvent(db, { eventType: 'approval.policy_auto_approved', actor: policy.decided_by || `policy:${policy.mode}`, payload: { action_type: 'cli_session', member: provider, role: gateInput.role, surface: 'cli', project_dir: dir.path, mode: policy.mode, decided_by: policy.decided_by, payload_sha256: gate.payload_sha256, request_id: gateInput.extra?.request_id || null } });
      }
      effectiveNeeds = false;
    }
  }
  if (gate.decision === 'require_approval' || (effectiveNeeds && !gate.consume_approval)) {
    const ex = gateInput.extra;
    const approval = createApprovalRequest(db, {
      actionType: 'task_dispatch', riskLevel: gate.matched_brake?.risk_level || 'high', member: provider, projectDir: dir.path,
      summary: gateInput.title, payloadSha256: gate.payload_sha256, payloadPreview: { provider, project_dir: dir.path, ...ex }, matchedBrakeId: gate.matched_brake?.brake_id,
      resumePayload: (ex.ephemeral || ex.turn_context) ? null : {
        cliSession: {
          action: ex.action, provider, runtime: ex.runtime, intent: ex.intent, project_dir: dir.path, request_id: ex.request_id, prompt: gateInput.prompt,
          ...(ex.ephemeral ? { ephemeral: true } : {}), ...(ex.role ? { role: ex.role } : {}), ...(ex.session_id ? { session_id: ex.session_id } : {}),
          ...(ex.return_to ? { return_to: ex.return_to } : {}), ...(ex.return_source_task_id ? { return_source_task_id: ex.return_source_task_id } : {}),
        },
      },
    });
    return { pending: makeError('APPROVAL_REQUIRED', 'Operator approval required for this exact CLI turn', { approval, request_id: ex.request_id }), claimedApprovalId: null };
  }
  if (evaluateBudget(db, { member: provider, projectDir: dir.path }).action === 'block') throw makeError('BUDGET_EXCEEDED', 'CLI dispatch budget exceeded');
  if (gate.consume_approval) {
    claimApprovalForExecutionTx(db, { approvalId, expectedActionType: 'task_dispatch', expectedPayloadSha256: gate.payload_sha256 });
    return { pending: null, claimedApprovalId: approvalId };
  }
  return { pending: null, claimedApprovalId: null };
}

export async function runCliSession(db, input = {}, deps = {}) {
  const { action, provider, runtime = 'native', intent = 'review', ephemeral = false, role = intent === 'review' ? 'reviewer' : 'implementer', session_id: sessionId, approval_id: approvalId } = input;
  if (!['providers', 'create', 'resume', 'list', 'get', 'reconcile'].includes(action)) throw makeError('INVALID_SESSION_ACTION', 'Unknown session action');
  if ((input.retry_before_send || action === 'reconcile') && deps.operator !== true) throw makeError('OPERATOR_AUTHORITY_REQUIRED', 'A local operator must authorize session recovery');
  if ((input.retry_before_send || action === 'reconcile') && !input.request_id) throw makeError('INVALID_REQUEST_ID', 'Recovery requires the exact original request_id');
  if (!['native', 'wsl'].includes(runtime)) throw makeError('INVALID_SESSION_RUNTIME', 'Expected native or wsl');
  if (!['review', 'implement'].includes(intent)) throw makeError('INVALID_SESSION_INTENT', 'Expected review or implement');
  if (typeof ephemeral !== 'boolean' || (ephemeral && (action !== 'create' || intent !== 'review' || role !== 'reviewer' || ['session_id', 'resume_cursor', 'resumeCursor', 'cursor'].some((k) => input[k] !== undefined)))) {
    throw makeError('INVALID_EPHEMERAL_SESSION', 'One-shot review requires a fresh review session without a cursor');
  }
  if (role !== (intent === 'review' ? 'reviewer' : 'implementer')) throw makeError('INVALID_SESSION_ROLE', 'Expected a role compatible with the session intent');
  const context = readTurnContext(input.turn_context, action, ephemeral);
  const registry = deps.registry ?? cliRegistry();
  if ((provider !== undefined || !['list', 'providers'].includes(action)) && !registry.has(provider)) throw makeError('UNKNOWN_CLI_PROVIDER', 'Unregistered CLI provider');
  if (action === 'providers') {
    const entries = provider ? [[provider, registry.get(provider)]] : [...registry];
    return { ok: true, action, providers: await Promise.all(entries.map(([id, cfg]) => (deps.probe ?? probeCliProvider)(id, cfg, runtime, { checkLogin: input.check_login === true }))) };
  }
  const config = registry.get(provider);
  const dir = projectForProvider(input.project_dir, config?.protocol, deps.projectRoots);
  if (!fs.statSync(dir.path).isDirectory()) throw makeError('INVALID_SESSION_PROJECT', 'Expected an existing directory');
  const channel = CHANNEL_PREFIX + runtime;
  if (action === 'list') {
    const rows = db.prepare(`SELECT * FROM (SELECT task_id, member, role, channel, project_dir, session_id, state, meta_json, error_code, error_message, created_at, updated_at,
      MIN(created_at) OVER(PARTITION BY member, session_id) AS session_created_at,
      ROW_NUMBER() OVER(PARTITION BY member, session_id ORDER BY COALESCE(attempted_at, created_at) DESC, rowid DESC) AS n
      FROM tasks WHERE project_dir = ? AND channel = ? AND (? IS NULL OR member = ?) AND session_id IS NOT NULL) WHERE n = 1 ORDER BY updated_at DESC LIMIT 200`).all(dir.path, channel, provider ?? null, provider ?? null);
    let visible = rows;
    if (!provider && rows.some((r) => registry.get(r.member)?.protocol === 'claude')) {
      try { projectForProvider(input.project_dir, 'claude', deps.projectRoots); } catch { visible = rows.filter((r) => registry.get(r.member)?.protocol !== 'claude'); }
    }
    return { ok: true, action, sessions: visible.map(receipt) };
  }

  const requestId = input.request_id ?? randomUUID();
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(requestId)) throw makeError('INVALID_REQUEST_ID', 'Invalid request_id');
  const taskId = cliRequestTaskId(dir.path, provider, runtime, requestId);
  const byRequest = () => db.prepare('SELECT * FROM tasks WHERE task_id = ? AND project_dir = ? AND channel = ? AND member = ?').get(taskId, dir.path, channel, provider);
  if (action === 'reconcile') return runInTx(db, () => reconcileRequest(db, byRequest(), input));
  const bySession = () => latestSession(db, dir.path, channel, provider, sessionId);
  if (action === 'get' && input.request_id && sessionId === undefined) {
    const row = byRequest();
    if (!row) throw makeError('UNKNOWN_SESSION_REQUEST', 'No matching request in this project and runtime');
    return respond(action, row);
  }
  if (action !== 'create' && !isSessionId(sessionId)) throw makeError('INVALID_SESSION_ID', 'Expected a provider session ID');
  if (action === 'create' && sessionId !== undefined) throw makeError('INVALID_SESSION_ID', 'A new session obtains its ID from the provider');
  if (action === 'get') {
    const row = bySession();
    if (!row) throw makeError('UNKNOWN_SESSION', 'Session does not belong to this project and runtime');
    return respond(action, row);
  }

  const prompt = input.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw makeError('INVALID_SESSION_PROMPT', 'Expected a nonempty prompt within the configured limit');
  if (ephemeral && !['codex', 'claude'].includes(config.protocol)) throw makeError('EPHEMERAL_UNSUPPORTED', 'Provider has no supported no-history mode');
  if (intent === 'implement' && !['codex', 'claude'].includes(config.protocol)) throw makeError('IMPLEMENT_UNSUPPORTED', 'Provider has no verified bounded write mode');
  const worktreeKey = intent === 'implement' ? linkedWorktree(dir.path) : null;
  if (intent === 'implement' && !worktreeKey) throw makeError('LINKED_WORKTREE_REQUIRED', 'Implementation requires a verified linked Git worktree root');

  const extra = { channel, runtime, action, intent, worktree_key: worktreeKey, session_id: sessionId ?? null, request_id: requestId, driver_sha256: driverIdentity(config, runtime) };
  let origin;
  if (input.return_to !== undefined) {
    if (action !== 'create' || ephemeral || input.return_source_task_id !== undefined) throw makeError('INVALID_RETURN_ORIGIN', 'Only a persistent new worker can bind a return target');
    origin = resolveCliSessionOrigin(db, input.return_to, { ...deps, registry });
    extra.return_to = { provider: origin.provider, runtime: origin.runtime, project_dir: origin.project_dir, session_id: origin.session_id };
  }
  if (input.return_source_task_id !== undefined) {
    const link = db.prepare('SELECT task_id FROM session_returns WHERE delivery_task_id = ? AND origin_project = ? AND origin_provider = ? AND origin_channel = ? AND origin_session = ?').get(taskId, dir.path, provider, channel, sessionId ?? '');
    if (action !== 'resume' || !link || link.task_id !== input.return_source_task_id) throw makeError('SESSION_RETURN_CONFLICT', 'Return receipt does not belong to this source and original conversation');
    extra.return_source_task_id = link.task_id;
  } else if (requestId.startsWith('handoff-return-')) throw makeError('INVALID_REQUEST_ID', 'Use receive-return for reserved result delivery IDs');
  if (role !== 'implementer') extra.role = role;
  if (ephemeral) extra.ephemeral = true;
  if (context) extra.turn_context = context.identity;

  const fingerprint = digest([extra, prompt]);
  const title = `${provider} CLI session ${action}`;
  let pending;
  let claimedApprovalId = null;
  let frame;
  const earlyReturn = runInTx(db, () => {
    const existing = byRequest();
    if (existing) {
      const previous = JSON.parse(existing.meta_json);
      if (existing.payload_sha256 !== fingerprint) {
        const old = { ...extra, driver_sha256: previous.driver_sha256 };
        if (existing.role === 'implementer') delete old.role;
        if (previous.owner_host || input.retry_before_send || existing.payload_sha256 !== digest([old, prompt])) throw makeError('SESSION_REQUEST_CONFLICT', 'Request ID already identifies different input');
      }
      if (!input.retry_before_send) return respond(action, existing);
      if (existing.state !== 'failed' || !previous.retryable_before_send || (previous.claimed_approval_id ?? null) !== (approvalId ?? null)) throw makeError('SESSION_NOT_RETRYABLE', 'Only a confirmed pre-send failure can retry with the original approval');
    } else if (input.retry_before_send) throw makeError('UNKNOWN_SESSION_REQUEST', 'No pre-send receipt for this request');

    let previousContext;
    let anchorId;
    let priorAttemptMs;
    if (action === 'resume') {
      const prior = bySession();
      if (!prior) throw makeError('UNKNOWN_SESSION', 'Session does not belong to this project and runtime');
      priorAttemptMs = Date.parse(prior.attempted_at ?? prior.created_at);
      if (input.retry_before_send && prior.task_id !== taskId && !(extra.return_source_task_id && prior.state === 'completed')) throw makeError('SESSION_NOT_RETRYABLE', 'A later incomplete turn already exists for this session');
      const previous = JSON.parse(prior.meta_json);
      if (context) {
        const anchor = (prior.state === 'failed' && previous.retryable_before_send)
          ? db.prepare(`SELECT task_id, state, meta_json FROM tasks WHERE ${SESSION_WHERE} AND NOT(state = 'failed' AND COALESCE(json_extract(meta_json, '$.retryable_before_send'), 0) = 1) ORDER BY COALESCE(attempted_at, created_at) DESC, rowid DESC LIMIT 1`).get(dir.path, channel, provider, sessionId)
          : prior;
        anchorId = anchor?.task_id;
        if (anchor?.state === 'completed') previousContext = JSON.parse(anchor.meta_json).turn_context;
      }
      if (previous.ephemeral) throw makeError('EPHEMERAL_SESSION', 'One-shot reviews cannot be resumed');
      const legacy = matchesLegacyDriver(previous, config, runtime);
      if (previous.driver_sha256 !== extra.driver_sha256 && !legacy) throw makeError('SESSION_PROVIDER_CHANGED', 'Cannot verify the original provider profile; inspect the original request or start a fresh conversation');
      if (prior.role !== role && !(legacy && prior.role === 'implementer' && role === 'reviewer' && previous.intent === 'review')) throw makeError('SESSION_SCOPE_CHANGED', 'Session role changed');
      if ((previous.intent ?? 'review') !== intent || (previous.worktree_key ?? null) !== worktreeKey) throw makeError('SESSION_SCOPE_CHANGED', 'Session intent or worktree ownership changed');
      if (['running', 'uncertain'].includes(prior.state) || db.prepare(`SELECT 1 FROM tasks WHERE ${SESSION_WHERE} AND state IN ('running', 'uncertain') LIMIT 1`).get(dir.path, channel, provider, sessionId)) {
        throw makeError('SESSION_BUSY', 'Inspect the original request before continuing this session');
      }
    }

    if (context) frame = frameTurnContext(context, prompt, previousContext);
    const gateInput = { actionType: 'task_dispatch', member: provider, role, projectDir: dir.path, title, prompt: frame?.full ?? prompt, extra: frame ? { ...extra, context_predecessor: anchorId ?? null, wire_sha256: digest(frame.wire) } : extra };
    ({ pending, claimedApprovalId } = checkActor(db, provider, dir, approvalId, gateInput, intent === 'implement' || deps.requireApproval === true, deps.forceApprovalRecord === true));
    if (!pending) {
      const now = new Date(Math.max(Date.now(), (priorAttemptMs || 0) + 1)).toISOString();
      db.prepare(`INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, session_id, payload_sha256, meta_json, attempted_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET state = 'running', meta_json = excluded.meta_json, attempted_at = excluded.attempted_at, updated_at = excluded.updated_at, completed_at = NULL, error_code = NULL, error_message = NULL`).run(
        taskId, dir.path, provider, role, channel, title, ephemeral ? '' : redactArtifactSecrets(prompt).text, sessionId ?? null, fingerprint,
        JSON.stringify({ request_id: requestId, driver_sha256: extra.driver_sha256, intent, worktree_key: worktreeKey, ephemeral, ...(extra.return_source_task_id ? { return_source_task_id: extra.return_source_task_id } : {}), owner_host: os.hostname(), owner_platform: process.platform, coordinator_pid: process.pid, claimed_approval_id: claimedApprovalId ?? null }),
        now, now, now,
      );
      if (origin) bindSessionReturn(db, taskId, origin, { autoReceive: deps.operator === true && origin.intent === 'review' });
      if (extra.return_source_task_id) db.prepare('UPDATE session_returns SET auto_receive = 0, auto_error_code = NULL WHERE delivery_task_id = ?').run(taskId);
    }
    return null;
  }, 'IMMEDIATE', { disallowNested: true });
  if (earlyReturn) return earlyReturn;
  if (pending) throw pending;

  let nativeId = sessionId;
  let started = false;
  try {
    if (worktreeKey && linkedWorktree(dir.path) !== worktreeKey) throw makeError('WORKTREE_IDENTITY_CHANGED', 'Approved worktree no longer has the same identity');
    const onId = (id) => {
      started = true;
      if (!isSessionId(id) || (nativeId && id !== nativeId)) throw makeError('SESSION_ID_MISMATCH', 'Provider session identity changed');
      const guard = action === 'create' ? ' AND NOT EXISTS (SELECT 1 FROM tasks WHERE member = ? AND channel = ? AND session_id = ? AND task_id <> ?)' : '';
      if (!db.prepare(`UPDATE tasks SET session_id = ?, updated_at = ? WHERE state = 'running' AND task_id = ?${guard}`).run(id, nowIso(), taskId, ...(action === 'create' ? [provider, channel, id, taskId] : [])).changes) throw makeError('SESSION_ID_COLLISION', 'Provider returned an already tracked session ID');
      nativeId = id;
    };
    const onSpawn = ({ pid }) => {
      started = true;
      if (!Number.isSafeInteger(pid) || pid < 1) throw makeError('INVALID_PROVIDER_PID', 'Missing spawned provider PID');
      if (!db.prepare("UPDATE tasks SET meta_json = json_set(meta_json, '$.provider_pid', ?) WHERE task_id = ? AND state = 'running'").run(pid, taskId).changes) throw makeError('SESSION_NOT_RUNNING', 'Original request is no longer active');
    };
    const result = await (deps.turn ?? runProviderTurn)(config, { runtime, dir, sessionId, prompt: frame?.wire ?? prompt, onId, onSpawn, intent, role, ephemeral });
    if (!nativeId || nativeId !== result.session_id) throw makeError('INCOMPLETE_CLI_TURN', 'Missing provider session receipt');
    const now = nowIso();
    const output = redactArtifactSecrets(String(result.text ?? '')).text;
    runInTx(db, () => {
      if (!db.prepare("UPDATE tasks SET state = 'completed', result_text = ?, updated_at = ?, completed_at = ? WHERE task_id = ? AND state = 'running'").run(ephemeral ? null : output, now, now, taskId).changes) throw makeError('SESSION_NOT_RUNNING', 'Original request is no longer active');
      if (frame) db.prepare("UPDATE tasks SET meta_json = json_set(meta_json, '$.turn_context', json(?)) WHERE task_id = ?").run(JSON.stringify(frame.receipt), taskId);
      if (claimedApprovalId) finalizeApprovalExecutionTx(db, { approvalId: claimedApprovalId });
      if (!ephemeral) logEvent(db, { taskId, eventType: 'task.completed', actor: provider, payload: extra.return_source_task_id ? { source_task_id: extra.return_source_task_id } : null });
    });
    return { ...respond(action, byRequest()), result: output };
  } catch (error) {
    const beforeSend = !started && PRE_SEND_ERRORS.has(error.code);
    const now = nowIso();
    runInTx(db, () => {
      const updated = db.prepare("UPDATE tasks SET state = ?, error_code = ?, error_message = ?, meta_json = json_set(meta_json, '$.retryable_before_send', ?, '$.error_summary_safe', 1), updated_at = ?, completed_at = ? WHERE task_id = ? AND state = 'running'")
        .run(beforeSend ? 'failed' : 'uncertain', error.code ?? 'CLI_TURN_FAILED', ephemeral ? 'Provider turn failed' : redactArtifactSecrets(String(error.message)).text.slice(0, 300), beforeSend ? 1 : 0, now, now, taskId);
      if (updated.changes && beforeSend && claimedApprovalId && !releaseClaimedApprovalTx(db, { approvalId: claimedApprovalId }).released) throw makeError('APPROVAL_NOT_EXECUTING', 'Could not release the original approval claim');
    });
    throw Object.assign(error, { request_id: requestId, session: receipt(byRequest()) });
  }
}
