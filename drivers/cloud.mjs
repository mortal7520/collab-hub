import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeGitRev, findOnPath, makeError, parseRetryAfterSeconds, resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
import { DEFAULT_CODYNC_ROLE_BOTS } from '../core/db.mjs';
import { requireApproval } from '../core/gates.mjs';
import { runProcess } from '../core/proc.mjs';
import { assertMagpieOAuthClean, getToolPath, hasGeminiExtension, isToolEnabled } from '../core/tools.mjs';
import { extractCliErrorTail, RATE_LIMIT_RE, resolveOfficialCliBin, unwrapWinNpmShim } from './cli.mjs';

const execFileAsync = promisify(execFile);
const JULES_AUTH_CACHE = { ts: 0, res: null };
const CODYNC_ROLE_BOTS = DEFAULT_CODYNC_ROLE_BOTS;

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_EXT_ID_RE = /^[A-Za-z0-9._:-]{2,120}$/;
const REMOTE_DONE_RE = /^(?:completed|succeeded|finished|ready|done|merged|closed)$/i;
const REMOTE_FAIL_RE = /^(?:failed|errored|cancelled|canceled)$/i;

function extractRemoteStatusToken(text, { singleLine = false } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const explicit = /(?:^|\r?\n)\s*(?:status|state)\s*[:=]\s*([A-Za-z_-]+)/i.exec(raw);
  if (explicit) return explicit[1].toLowerCase();
  if (singleLine) {
    const cols = raw.split(/\t+|\s{2,}/).map((c) => c.trim()).filter(Boolean);
    const hit = [...cols].reverse().find((c) => REMOTE_DONE_RE.test(c) || REMOTE_FAIL_RE.test(c) || /^(?:running|pending|queued|in_progress)$/i.test(c));
    if (hit) return hit.toLowerCase();
    const lastWord = raw.split(/\s+/).at(-1) || '';
    if (REMOTE_DONE_RE.test(lastWord) || REMOTE_FAIL_RE.test(lastWord)) return lastWord.toLowerCase();
    return '';
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    if (REMOTE_DONE_RE.test(l) || REMOTE_FAIL_RE.test(l)) return l.toLowerCase();
    const m = /^\[([A-Za-z_-]+)\]/.exec(l);
    if (m && (REMOTE_DONE_RE.test(m[1]) || REMOTE_FAIL_RE.test(m[1]))) return m[1].toLowerCase();
  }
  return '';
}

function resolveGitRepoSlug(cwd) {
  try {
    const raw = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd, encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(raw);
    return m ? m[1] : null;
  } catch { return null; }
}

function assertRepoSlug(slug) {
  const s = String(slug || '').trim();
  if (!REPO_SLUG_RE.test(s)) throw makeError('INVALID_REPO_SLUG', `Valid GitHub owner/repo required (got "${s}")`);
  return s;
}

function defaultExec(exe, args, opts = {}) {
  const w = unwrapWinNpmShim(exe, args);
  return runProcess(w.exe, w.args, opts);
}

function checkCliExit(res, label) {
  if (res.code === 0) return;
  const detail = extractCliErrorTail(res, label);
  const is429 = RATE_LIMIT_RE.test(detail);
  const retryAfter = is429 ? parseRetryAfterSeconds(detail) : null;
  throw makeError(is429 ? 'RATE_LIMITED' : 'CLI_EXIT_FAILED', detail, { is429, ...(retryAfter ? { retry_after_s: retryAfter } : {}) });
}

export async function runCodexCloudTurn({
  cwd, prompt, externalId = null, cfg = resolveRuntimeConfig(), trackKey = null,
  onSpawn = null, onExternalRef = null, stepMs = 120000, totalMs = 180000,
  envId = null, branch = null, pollOnly = false, execRunner = null,
} = {}) {
  const runner = execRunner || defaultExec;
  const exe = execRunner ? 'codex' : (resolveOfficialCliBin('codex', cfg) || findOnPath(['codex'], process.env));
  if (!exe) throw makeError('CLI_NOT_FOUND', 'Official codex CLI executable not found');

  if (externalId) {
    if (!SAFE_EXT_ID_RE.test(String(externalId))) throw makeError('INVALID_EXTERNAL_ID', `Unsafe Codex Cloud task id: "${externalId}"`);
    const st = await runner(exe, ['cloud', 'status', String(externalId)], { cwd, trackKey, onSpawn, stepMs: pollOnly ? 15000 : stepMs, totalMs: pollOnly ? 20000 : totalMs });
    checkCliExit(st, 'codex cloud status');
    const stTxt = String(st.stdout || '').trim();
    const stToken = extractRemoteStatusToken(stTxt);
    if (REMOTE_FAIL_RE.test(stToken)) throw makeError('CODEX_CLOUD_FAILED', `Codex Cloud task ${externalId} failed: ${stTxt.slice(0, 200)}`);
    const diff = pollOnly ? { code: 1, stdout: '' } : await runner(exe, ['cloud', 'diff', String(externalId)], { cwd, stepMs: 45000, totalMs: 60000 }).catch(() => ({ code: 1, stdout: '' }));
    const hasDiff = diff.code === 0 && Boolean(String(diff.stdout || '').trim());
    const done = hasDiff || REMOTE_DONE_RE.test(stToken);
    const out = [stTxt, hasDiff ? `\n--- DIFF ---\n${String(diff.stdout).trim().slice(0, 16000)}` : ''].join('\n').trim();
    return { ok: true, external_id: String(externalId), reattached: true, pending_remote: !done, diff_available: hasDiff, workspace_shared: false, changes_applied_locally: false, text: out.slice(0, 32000) };
  }
  if (pollOnly) throw makeError('MISSING_EXTERNAL_ID', 'Cannot poll codex-cloud without external_id');

  const targetEnv = String(envId ?? cfg?.integrations?.codexCloudEnvId ?? process.env.COLLAB_HUB_CODEX_CLOUD_ENV ?? '').trim();
  if (!targetEnv) throw makeError('CODEX_CLOUD_ENV_REQUIRED', 'Set COLLAB_HUB_CODEX_CLOUD_ENV or integrations.codexCloudEnvId (run `codex cloud` to list environments)');
  if (!execRunner && unwrapWinNpmShim(exe, []).isShellShim) {
    throw makeError('UNSAFE_SHIM_EXEC', 'Refusing to pass untrusted prompt through cmd.exe .cmd shim; install native codex binary');
  }
  const args = ['cloud', 'exec', '--env', targetEnv];
  if (branch) { assertSafeGitRev(branch); args.push('--branch', branch); }
  args.push('--', String(prompt || ''));
  const res = await runner(exe, args, { cwd, trackKey, onSpawn, stepMs, totalMs });
  checkCliExit(res, 'codex cloud exec');
  const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const idMatch = /\b(task_[A-Za-z0-9_-]{3,80}|ccld_[A-Za-z0-9_-]{3,80})\b/i.exec(raw) || /task[_\s-]*id[:=\s]+([A-Za-z0-9._-]{4,80})/i.exec(raw);
  const taskId = idMatch ? idMatch[1] : null;
  if (taskId) onExternalRef?.({ external_id: taskId, session_id: null });
  return { ok: true, external_id: taskId, reattached: false, pending_remote: Boolean(taskId), diff_available: false, text: raw.slice(0, 32000) };
}

export async function runJulesCliTurn({
  cwd, prompt, externalId = null, trackKey = null, onSpawn = null,
  onExternalRef = null, stepMs = 120000, totalMs = 180000, repoName = null, pollOnly = false, execRunner = null,
} = {}) {
  const runner = execRunner || defaultExec;
  const exe = execRunner ? 'jules' : findOnPath(['jules'], process.env);
  if (!exe) throw makeError('CLI_NOT_FOUND', 'Google Jules CLI (`@google/jules`) not found on PATH; install with `npm install -g @google/jules` or invoke `/jules` inside Gemini CLI');

  if (externalId) {
    if (!SAFE_EXT_ID_RE.test(String(externalId))) throw makeError('INVALID_EXTERNAL_ID', `Unsafe Jules session id: "${externalId}"`);
    const res = await runner(exe, ['remote', 'list', '--session'], { cwd, trackKey, stepMs: pollOnly ? 15000 : 45000, totalMs: pollOnly ? 20000 : 60000 });
    checkCliExit(res, 'jules remote list');
    const out = String(res.stdout || '').trim();
    const line = out.split(/\r?\n/).find((l) => l.includes(String(externalId)));
    if (!line) return { ok: true, external_id: String(externalId), reattached: true, pending_remote: true, text: `Jules session ${externalId} not yet listed` };
    const lineStatus = extractRemoteStatusToken(line, { singleLine: true });
    if (REMOTE_FAIL_RE.test(lineStatus)) throw makeError('JULES_FAILED', `Jules session ${externalId} failed: ${line.slice(0, 200)}`);
    return { ok: true, external_id: String(externalId), reattached: true, pending_remote: !REMOTE_DONE_RE.test(lineStatus), workspace_shared: false, changes_applied_locally: false, text: line.slice(0, 32000) };
  }
  if (pollOnly) throw makeError('MISSING_EXTERNAL_ID', 'Cannot poll jules without external_id');
  if (!execRunner && unwrapWinNpmShim(exe, []).isShellShim) {
    throw makeError('UNSAFE_SHIM_EXEC', 'Refusing to pass untrusted prompt through cmd.exe .cmd shim for jules');
  }
  const slug = assertRepoSlug(repoName || resolveGitRepoSlug(cwd));
  const res = await runner(exe, ['remote', 'new', '--repo', slug, '--session', String(prompt || '')], { cwd, trackKey, onSpawn, stepMs, totalMs });
  checkCliExit(res, 'jules remote new');
  const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const idMatch = /\/session\/([A-Za-z0-9._-]{3,80})/i.exec(raw) || /session[_\s-]*id[:=\s]+([A-Za-z0-9._-]{3,80})/i.exec(raw);
  const extId = idMatch ? idMatch[1] : null;
  if (extId) onExternalRef?.({ external_id: extId, session_id: null });
  return { ok: true, external_id: extId, reattached: false, pending_remote: Boolean(extId), text: raw.slice(0, 32000) };
}

export async function runDotsGithubTurn(db, {
  cwd, prompt, externalId = null, approvalId = null, dryRun = false,
  repoName = null, onExternalRef = null, stepMs = 45000, pollOnly = false, execRunner = null,
} = {}) {
  const slug = assertRepoSlug(repoName || resolveGitRepoSlug(cwd));
  const runner = execRunner || defaultExec;

  if (externalId) {
    if (!/^\d{1,10}$/.test(String(externalId))) throw makeError('INVALID_EXTERNAL_ID', `Expected numeric GitHub issue number for Dots re-attach (got "${externalId}")`);
    const exe = execRunner ? 'gh' : findOnPath(['gh'], process.env);
    if (!exe) throw makeError('CLI_NOT_FOUND', 'GitHub CLI (`gh`) not found on PATH');
    const res = await runner(exe, ['issue', 'view', String(externalId), '--repo', slug, '--json', 'number,state,title,url,comments'], { cwd, stepMs: pollOnly ? 15000 : stepMs, totalMs: pollOnly ? 20000 : stepMs });
    checkCliExit(res, 'gh issue view');
    const parsed = safeJsonParse(String(res.stdout || '').trim(), null);
    const done = String(parsed?.state || '').toUpperCase() === 'CLOSED' || (Array.isArray(parsed?.comments) && parsed.comments.length > 0);
    return { ok: true, external_id: String(externalId), reattached: true, pending_remote: !done, dry_run: false, workspace_shared: false, changes_applied_locally: false, text: String(res.stdout || '').trim().slice(0, 32000) };
  }
  if (pollOnly) throw makeError('MISSING_EXTERNAL_ID', 'Cannot poll dots without issue number');

  const title = `[CollabHub -> Dots] ${String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 72)}`;
  const body = `## Delegated Cloud Task (OpenAI Dots via GitHub Bus)\n\n${String(prompt || '').trim()}\n\n_Created by CollabHub v11 (Tier-2 external_send gated). Reply on this issue or open a PR referencing it._`;
  if (dryRun) {
    return { ok: true, external_id: null, reattached: false, pending_remote: false, dry_run: true, text: JSON.stringify({ repo: slug, title, body, note: 'Dry-run handoff packet; pass Tier-2 external_send approval to publish via gh issue create' }, null, 2) };
  }

  const exe = execRunner ? 'gh' : findOnPath(['gh'], process.env);
  if (approvalId && !exe) throw makeError('CLI_NOT_FOUND', 'GitHub CLI (`gh`) not found on PATH (approval preserved)');
  requireApproval(db, 'external_send', { targetId: `github:${slug}`, summary: title, payload: { repo: slug, title, body }, approvalId, actor: 'engine:dots', surface: 'runtime' });
  if (!exe) throw makeError('CLI_NOT_FOUND', 'GitHub CLI (`gh`) not found on PATH');
  const res = await runner(exe, ['issue', 'create', '--repo', slug, '--title', title, '--body', body], { cwd, stepMs, totalMs: stepMs });
  checkCliExit(res, 'gh issue create');
  const url = String(res.stdout || '').trim();
  const num = /\/issues\/(\d+)\b/.exec(url)?.[1] || null;
  if (num) onExternalRef?.({ external_id: num, session_id: null });
  return { ok: true, external_id: num, reattached: false, pending_remote: Boolean(num), dry_run: false, text: url.slice(0, 4000) };
}

function assertLoopbackMagpieUrl(rawUrl) {
  const baseUrl = String(rawUrl || 'http://127.0.0.1:8317').replace(/\/+$/, '');
  const u = new URL(baseUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
    throw makeError('MAGPIE_NON_LOOPBACK_FORBIDDEN', 'Magpie gateway URL must be loopback');
  }
  return baseUrl;
}

function resolveMagpieApiKey(agentConfig = {}, env = process.env) {
  const configuredEnv = agentConfig?.api_key_env;
  return String((configuredEnv && env[configuredEnv]) || env.MAGPIE_API_KEY || '').trim();
}

function parseHttpRetryAfterHeader(headerVal, nowMs = Date.now()) {
  const raw = String(headerVal || '').trim();
  if (!raw) return null;
  const clamp = (sec) => Math.max(60, Math.min(7 * 86400, Math.round(sec)));
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? clamp(n) : null;
  }
  const targetMs = Date.parse(raw);
  if (Number.isFinite(targetMs) && targetMs > nowMs) return clamp((targetMs - nowMs) / 1000);
  return parseRetryAfterSeconds(raw, nowMs);
}

export async function runMagpieTurn(agent, { prompt, stepMs = 60000, env = process.env } = {}) {
  const guard = assertMagpieOAuthClean(agent.config?.magpie_config_paths || null);
  if (!guard.ok) throw makeError('MAGPIE_OAUTH_FORBIDDEN', `Refusing Magpie execution: ${guard.violations[0]?.reason}`);
  const baseUrl = assertLoopbackMagpieUrl(agent.config?.base_url || env.MAGPIE_BASE_URL || 'http://127.0.0.1:8317');
  const apiKey = resolveMagpieApiKey(agent.config, env);
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({ model: agent.config?.model || 'auto', messages: [{ role: 'user', content: String(prompt || '') }] }),
    signal: AbortSignal.timeout(Math.min(stepMs, 60000)),
  }).catch((e) => { throw makeError('MAGPIE_GATEWAY_UNAVAILABLE', `Magpie local gateway unavailable at ${baseUrl}: ${e.message}`); });
  if (res.status === 429) {
    const ra = parseHttpRetryAfterHeader(res.headers.get('retry-after') || '');
    throw makeError('RATE_LIMITED', 'Magpie gateway returned HTTP 429', { is429: true, ...(ra ? { retry_after_s: ra } : {}) });
  }
  if (!res.ok) throw makeError('MAGPIE_HTTP_ERROR', `Magpie HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return { ok: true, text: String(data?.choices?.[0]?.message?.content || '').trim() };
}

export async function runCodyncTurn({
  cwd, prompt, role = 'implementer', botName = null, defaultBot = null, roleBots = null, externalId = null,
  trackKey = null, onSpawn = null, cfg = resolveRuntimeConfig(), stepMs = 180000, totalMs = 300000, execRunner = null,
} = {}) {
  if (externalId) {
    throw makeError('CODYNC_REATTACH_UNSUPPORTED', `Codync reply ${externalId} already recorded; inspect Codync chat instead of resending`);
  }
  if (!execRunner && !isToolEnabled('codync', cfg)) {
    throw makeError('TOOL_DISABLED', 'Codync tool slot is disabled in tools-overlay');
  }
  const bin = execRunner ? 'codync-host' : (getToolPath('codync', cfg) || findOnPath(['codync-host', 'codync'], process.env));
  if (!bin) throw makeError('CODYNC_NOT_INSTALLED', 'Codync host binary not installed (install leepokai/Codync for isolated persistent bots)');
  const runner = execRunner || defaultExec;
  const rawExplicit = String(botName || '').trim();
  const rawDefault = String(defaultBot || process.env.COLLAB_HUB_CODYNC_BOT || '').trim();
  const autoRequested = rawExplicit.toLowerCase() === 'auto' || (!rawExplicit && rawDefault.toLowerCase() === 'auto');
  let targetBot = '';
  if (rawExplicit && rawExplicit.toLowerCase() !== 'auto') targetBot = rawExplicit;
  else if (roleBots && roleBots[role]) targetBot = String(roleBots[role]).trim();
  else if (autoRequested) targetBot = CODYNC_ROLE_BOTS[role] || 'Coder';
  else if (rawDefault) targetBot = rawDefault;
  if (!targetBot) {
    const st = await runner(bin, ['status'], { cwd, stepMs: 10000, totalMs: 15000 });
    throw makeError('CODYNC_BOT_REQUIRED', `Specify Codync bot name via agent.config.bot or COLLAB_HUB_CODYNC_BOT (host status: ${String(st.stdout || st.stderr || '').trim().slice(0, 120)})`);
  }
  const timeoutSec = Math.max(30, Math.min(1800, Math.round(stepMs / 1000)));
  const args = ['send', '--bot', targetBot, '--file', '-', '--wait', '--timeout', String(timeoutSec), '--json'];
  const res = await runner(bin, args, { cwd, stdinText: String(prompt || ''), trackKey, onSpawn, stepMs, totalMs, heartbeatMs: stepMs });
  if (res.code !== 0) throw makeError(res.code === 3 ? 'CODYNC_HOST_OFFLINE' : 'CODYNC_TURN_FAILED', extractCliErrorTail(res, 'codync-host'));
  const parsed = safeJsonParse(String(res.stdout || '').trim(), null);
  const text = String(parsed?.reply ?? parsed?.text ?? parsed?.message ?? res.stdout ?? '').trim();
  // Synchronous --wait turn returns a completed reply_id (NOT an in-flight async external_id, so Round-2 CI resume works cleanly)
  return { ok: true, bot: targetBot, reply_id: parsed?.replyId || parsed?.entryId || null, external_id: null, text: text.slice(0, 32000) };
}

async function isLoopbackListening(urlStr) {
  try {
    const res = await fetch(urlStr, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    return res.status > 0;
  } catch { return false; }
}

export async function probeMagpieGateway(baseUrl, apiKeyEnv = null, env = process.env) {
  let cleanUrl;
  try {
    cleanUrl = assertLoopbackMagpieUrl(baseUrl);
  } catch (err) {
    return { status: 'offline', available: false, detail: err.message };
  }
  const key = resolveMagpieApiKey({ api_key_env: apiKeyEnv }, env);
  try {
    const res = await fetch(`${cleanUrl}/v1/models`, {
      redirect: 'error',
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(2500),
    });
    if (res.status === 401 || res.status === 403) {
      return { status: 'needs_auth', available: false, detail: `magpie gateway at ${cleanUrl} requires API key (HTTP ${res.status}); set ${apiKeyEnv || 'MAGPIE_API_KEY'}` };
    }
    if (res.ok) return { status: 'online', available: true, detail: `magpie gateway authenticated (${cleanUrl})` };
    return { status: 'offline', available: false, detail: `magpie gateway HTTP ${res.status}` };
  } catch {
    return { status: 'offline', available: false, detail: 'magpie-cli installed (local :8317 gateway stopped)' };
  }
}

async function probeJulesAuth(exe) {
  const authFile = path.join(os.homedir(), '.jules', 'cache', 'oauth_creds.json');
  const cfgAuth = path.join(os.homedir(), '.config', 'jules');
  let hasCfgDir = false;
  try { hasCfgDir = fs.existsSync(cfgAuth) && fs.statSync(cfgAuth).isDirectory() && fs.readdirSync(cfgAuth).length > 0; } catch { /* ignore */ }
  if (fs.existsSync(authFile) || hasCfgDir) {
    return { status: 'online', available: true, detail: 'jules CLI authenticated' };
  }
  const cacheTtl = JULES_AUTH_CACHE.res?.status === 'online' ? 10 * 60 * 1000 : 30 * 1000;
  if (JULES_AUTH_CACHE.res && (Date.now() - JULES_AUTH_CACHE.ts) < cacheTtl) return JULES_AUTH_CACHE.res;
  try {
    const w = unwrapWinNpmShim(exe, ['remote', 'list', '--repo']);
    const { stdout, stderr } = await execFileAsync(w.exe, w.args, { timeout: 15000, windowsHide: true, encoding: 'utf8' });
    const out = `${stdout || ''}\n${stderr || ''}`;
    const unauth = /did you forget to login|not authenticated|run\s+[`'"]?jules login|please sign in|unauthorized|authentication required/i.test(out);
    const hasRepoOrEmpty = /(?:^|\s)[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\s|$)/m.test(out) || /no repositories found/i.test(out);
    const res = !unauth && hasRepoOrEmpty
      ? { status: 'online', available: true, detail: 'jules CLI authenticated (credential store)' }
      : { status: 'needs_auth', available: false, detail: 'run `jules login` to authenticate Google Jules CLI' };
    JULES_AUTH_CACHE.ts = Date.now();
    JULES_AUTH_CACHE.res = res;
    return res;
  } catch {
    const res = { status: 'needs_auth', available: false, detail: 'run `jules login` to authenticate Google Jules CLI' };
    JULES_AUTH_CACHE.ts = Date.now();
    JULES_AUTH_CACHE.res = res;
    return res;
  }
}

/**
 * Honest 3-state probe (P1-1): `online` | `needs_auth` | `offline` — NEVER fake-green!
 */
export async function probeCloudDriver(driver, cfg = resolveRuntimeConfig(), agentConfig = {}) {
  if (driver === 'codex-cloud') {
    const exe = resolveOfficialCliBin('codex', cfg) || findOnPath(['codex'], process.env);
    if (!exe) return { status: 'offline', available: false, detail: 'codex CLI missing' };
    const hasEnv = Boolean(agentConfig?.env_id || cfg?.integrations?.codexCloudEnvId || process.env.COLLAB_HUB_CODEX_CLOUD_ENV);
    return hasEnv
      ? { status: 'online', available: true, detail: 'codex cloud ready (env configured)' }
      : { status: 'needs_auth', available: false, detail: 'set COLLAB_HUB_CODEX_CLOUD_ENV or integrations.codexCloudEnvId' };
  }
  if (driver === 'jules-cli') {
    const exe = findOnPath(['jules'], process.env);
    const ext = hasGeminiExtension(os.homedir(), 'gemini-cli-jules');
    if (!exe) return ext ? { status: 'needs_auth', available: false, detail: 'gemini-cli-jules extension only (install & login @google/jules)' } : { status: 'offline', available: false, detail: 'jules CLI missing' };
    return probeJulesAuth(exe);
  }
  if (driver === 'dots-github') {
    const exe = findOnPath(['gh'], process.env);
    if (!exe) return { status: 'offline', available: false, detail: 'gh CLI missing' };
    const ghHosts = path.join(os.homedir(), 'AppData', 'Roaming', 'GitHub CLI', 'hosts.yml');
    const ghUnix = path.join(os.homedir(), '.config', 'gh', 'hosts.yml');
    const authed = Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || fs.existsSync(ghHosts) || fs.existsSync(ghUnix));
    return authed
      ? { status: 'online', available: true, detail: 'gh CLI ready (GitHub bus for Dots, Tier-2 gated)' }
      : { status: 'needs_auth', available: false, detail: 'run `gh auth login` for Dots GitHub bus' };
  }
  if (driver === 'codync-acp') {
    if (!isToolEnabled('codync', cfg)) {
      return { status: 'offline', available: false, detail: 'Codync detached (disabled in tools overlay/env)' };
    }
    const bin = getToolPath('codync', cfg) || findOnPath(['codync-host', 'codync'], process.env);
    const live = await isLoopbackListening(cfg?.integrations?.codyncHostUrl || 'http://127.0.0.1:19222');
    if (live) return { status: 'online', available: true, detail: 'Codync host live' };
    return bin
      ? { status: 'needs_auth', available: false, detail: 'Codync installed (start Codync app/host to activate)' }
      : { status: 'offline', available: false, detail: 'Codync not installed' };
  }
  if (driver === 'magpie-api') {
    if (!isToolEnabled('magpie-cli', cfg)) {
      return { status: 'offline', available: false, detail: 'Magpie detached (disabled in tools overlay/env)' };
    }
    const oauth = assertMagpieOAuthClean(agentConfig?.magpie_config_paths || null);
    if (!oauth.ok) return { status: 'offline', available: false, detail: 'BLOCKED: oauth detected in magpie config' };
    const bin = getToolPath('magpie-cli', cfg);
    if (!bin) return { status: 'offline', available: false, detail: 'magpie-cli missing' };
    return probeMagpieGateway(agentConfig?.base_url || process.env.MAGPIE_BASE_URL || 'http://127.0.0.1:8317', agentConfig?.api_key_env || null);
  }
  return { status: 'offline', available: false, detail: `unknown driver: ${driver}` };
}
