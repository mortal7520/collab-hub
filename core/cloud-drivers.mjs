import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertSafeGitRev, findOnPath, makeError, resolveRuntimeConfig, safeJsonParse } from './config.mjs';
import { RATE_LIMIT_RE } from './cli-drivers.mjs';
import { requireApproval } from './gates.mjs';
import { runProcess } from './proc.mjs';

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_EXT_ID_RE = /^[A-Za-z0-9._:-]{2,120}$/;

function wrapCmd(exe, args) {
  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe);
  return isWinCmd
    ? { exe: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', exe, ...args] }
    : { exe, args };
}

function resolveGitRepoSlug(cwd) {
  try {
    const raw = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd, encoding: 'utf8', timeout: 4000, windowsHide: true }).trim();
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
  const w = wrapCmd(exe, args);
  return runProcess(w.exe, w.args, opts);
}

function checkCliExit(res, label) {
  if (res.code === 0) return;
  const detail = String(res.stderr || res.stdout || `${label} exit ${res.code}`).trim().slice(0, 240);
  const is429 = RATE_LIMIT_RE.test(detail);
  throw makeError(is429 ? 'RATE_LIMITED' : 'CLI_EXIT_FAILED', detail, { is429 });
}

export async function runGeminiCliTurn({
  cwd, prompt, intent = 'review', sessionId = null, cfg = resolveRuntimeConfig(),
  trackKey = null, onSpawn = null, stepMs = 180000, totalMs = 300000, execRunner = null,
} = {}) {
  const runner = execRunner || defaultExec;
  const exe = execRunner ? 'gemini' : findOnPath(['gemini'], process.env);
  if (!exe) throw makeError('CLI_NOT_FOUND', 'Official gemini CLI executable not found');
  const mode = intent === 'implement' ? 'auto_edit' : 'plan';
  const args = ['-p', String(prompt || ''), '--approval-mode', mode, '-o', 'json'];
  if (sessionId) args.push('--session-file', String(sessionId));
  const res = await runner(exe, args, { cwd, trackKey, onSpawn, stepMs, totalMs });
  checkCliExit(res, 'gemini');
  const parsed = safeJsonParse(String(res.stdout || '').trim(), null);
  const text = String(parsed?.response ?? parsed?.text ?? parsed?.result ?? res.stdout ?? '').trim();
  return { ok: true, session_id: parsed?.session_id || sessionId || null, text: text.slice(0, 32000) };
}

export async function runCodexCloudTurn({
  cwd, prompt, externalId = null, cfg = resolveRuntimeConfig(), trackKey = null,
  onSpawn = null, onExternalRef = null, stepMs = 120000, totalMs = 180000,
  envId = null, branch = null, execRunner = null,
} = {}) {
  const runner = execRunner || defaultExec;
  const exe = execRunner ? 'codex' : findOnPath(['codex'], process.env);
  if (!exe) throw makeError('CLI_NOT_FOUND', 'Official codex CLI executable not found');

  if (externalId) {
    if (!SAFE_EXT_ID_RE.test(String(externalId))) throw makeError('INVALID_EXTERNAL_ID', `Unsafe Codex Cloud task id: "${externalId}"`);
    const st = await runner(exe, ['cloud', 'status', String(externalId)], { cwd, trackKey, onSpawn, stepMs, totalMs });
    checkCliExit(st, 'codex cloud status');
    const diff = await runner(exe, ['cloud', 'diff', String(externalId)], { cwd, stepMs: 45000, totalMs: 60000 }).catch(() => ({ code: 1, stdout: '' }));
    const out = [st.stdout.trim(), diff.code === 0 && diff.stdout.trim() ? `\n--- DIFF ---\n${diff.stdout.trim().slice(0, 16000)}` : ''].join('\n').trim();
    return { ok: true, external_id: String(externalId), reattached: true, diff_available: diff.code === 0 && Boolean(diff.stdout.trim()), text: out.slice(0, 32000) };
  }

  const targetEnv = String(envId ?? cfg?.integrations?.codexCloudEnvId ?? process.env.COLLAB_HUB_CODEX_CLOUD_ENV ?? '').trim();
  if (!targetEnv) throw makeError('CODEX_CLOUD_ENV_REQUIRED', 'Set COLLAB_HUB_CODEX_CLOUD_ENV or integrations.codexCloudEnvId (run `codex cloud` to list environments)');
  const args = ['cloud', 'exec', '--env', targetEnv];
  if (branch) { assertSafeGitRev(branch); args.push('--branch', branch); }
  args.push(String(prompt || ''));
  const res = await runner(exe, args, { cwd, trackKey, onSpawn, stepMs, totalMs });
  checkCliExit(res, 'codex cloud exec');
  const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const idMatch = /\b(task_[A-Za-z0-9_-]{3,80}|ccld_[A-Za-z0-9_-]{3,80})\b/i.exec(raw) || /task[_\s-]*id[:=\s]+([A-Za-z0-9._-]{4,80})/i.exec(raw);
  const taskId = idMatch ? idMatch[1] : null;
  if (taskId) onExternalRef?.({ external_id: taskId, session_id: null });
  return { ok: true, external_id: taskId, reattached: false, diff_available: false, text: raw.slice(0, 32000) };
}

export async function runJulesCliTurn({
  cwd, prompt, externalId = null, trackKey = null, onSpawn = null,
  onExternalRef = null, stepMs = 120000, totalMs = 180000, repoName = null, execRunner = null,
} = {}) {
  const runner = execRunner || defaultExec;
  const exe = execRunner ? 'jules' : findOnPath(['jules'], process.env);
  if (!exe) throw makeError('CLI_NOT_FOUND', 'Google Jules CLI (`@google/jules`) not found on PATH; install with `npm install -g @google/jules` or invoke `/jules` inside Gemini CLI');

  if (externalId) {
    if (!SAFE_EXT_ID_RE.test(String(externalId))) throw makeError('INVALID_EXTERNAL_ID', `Unsafe Jules session id: "${externalId}"`);
    const res = await runner(exe, ['remote', 'list', '--session'], { cwd, trackKey, stepMs: 45000, totalMs: 60000 });
    checkCliExit(res, 'jules remote list');
    return { ok: true, external_id: String(externalId), reattached: true, text: String(res.stdout || '').trim().slice(0, 32000) };
  }

  const slug = assertRepoSlug(repoName || resolveGitRepoSlug(cwd));
  const res = await runner(exe, ['remote', 'new', '--repo', slug, '--session', String(prompt || '')], { cwd, trackKey, onSpawn, stepMs, totalMs });
  checkCliExit(res, 'jules remote new');
  const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const idMatch = /\/session\/([A-Za-z0-9._-]{3,80})/i.exec(raw) || /session[_\s-]*id[:=\s]+([A-Za-z0-9._-]{3,80})/i.exec(raw);
  const extId = idMatch ? idMatch[1] : null;
  if (extId) onExternalRef?.({ external_id: extId, session_id: null });
  return { ok: true, external_id: extId, reattached: false, text: raw.slice(0, 32000) };
}

export async function runDotsGithubTurn(db, {
  cwd, prompt, externalId = null, approvalId = null, dryRun = false,
  repoName = null, onExternalRef = null, stepMs = 45000, execRunner = null,
} = {}) {
  const slug = assertRepoSlug(repoName || resolveGitRepoSlug(cwd));
  const runner = execRunner || defaultExec;

  if (externalId) {
    if (!/^\d{1,10}$/.test(String(externalId))) throw makeError('INVALID_EXTERNAL_ID', `Expected numeric GitHub issue number for Dots re-attach (got "${externalId}")`);
    const exe = execRunner ? 'gh' : findOnPath(['gh'], process.env);
    if (!exe) throw makeError('CLI_NOT_FOUND', 'GitHub CLI (`gh`) not found on PATH');
    const res = await runner(exe, ['issue', 'view', String(externalId), '--repo', slug, '--json', 'number,state,title,url,comments'], { cwd, stepMs, totalMs: stepMs });
    checkCliExit(res, 'gh issue view');
    return { ok: true, external_id: String(externalId), reattached: true, dry_run: false, text: String(res.stdout || '').trim().slice(0, 32000) };
  }

  const title = `[CollabHub -> Dots] ${String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 72)}`;
  const body = `## Delegated Cloud Task (OpenAI Dots via GitHub Bus)\n\n${String(prompt || '').trim()}\n\n_Created by CollabHub v10.1 (Tier-2 external_send gated). Reply on this issue or open a PR referencing it._`;
  if (dryRun) {
    return { ok: true, external_id: null, reattached: false, dry_run: true, text: JSON.stringify({ repo: slug, title, body, note: 'Dry-run handoff packet; pass Tier-2 external_send approval to publish via gh issue create' }, null, 2) };
  }

  // Law #1: Outbound GitHub issue publication MUST pass Tier-2 human approval!
  requireApproval(db, 'external_send', { targetId: `github:${slug}`, summary: title, payload: { repo: slug, title, body }, approvalId, actor: 'engine:dots', surface: 'runtime' });
  const exe = execRunner ? 'gh' : findOnPath(['gh'], process.env);
  if (!exe) throw makeError('CLI_NOT_FOUND', 'GitHub CLI (`gh`) not found on PATH');
  const res = await runner(exe, ['issue', 'create', '--repo', slug, '--title', title, '--body', body], { cwd, stepMs, totalMs: stepMs });
  checkCliExit(res, 'gh issue create');
  const url = String(res.stdout || '').trim();
  const num = /\/issues\/(\d+)\b/.exec(url)?.[1] || null;
  if (num) onExternalRef?.({ external_id: num, session_id: null });
  return { ok: true, external_id: num, reattached: false, dry_run: false, text: url.slice(0, 4000) };
}

export async function probeCloudDriver(driver, cfg = resolveRuntimeConfig()) {
  if (driver === 'gemini-cli') {
    const exe = findOnPath(['gemini'], process.env);
    return exe ? { available: true, detail: `gemini ready (${path.basename(exe)})` } : { available: false, detail: 'gemini CLI missing' };
  }
  if (driver === 'codex-cloud') {
    const exe = findOnPath(['codex'], process.env);
    const hasEnv = Boolean(cfg?.integrations?.codexCloudEnvId || process.env.COLLAB_HUB_CODEX_CLOUD_ENV);
    return exe ? { available: true, detail: hasEnv ? 'codex cloud ready (env configured)' : 'codex cloud CLI ready (set COLLAB_HUB_CODEX_CLOUD_ENV for exec)' } : { available: false, detail: 'codex CLI missing' };
  }
  if (driver === 'jules-cli') {
    const exe = findOnPath(['jules'], process.env);
    const ext = fs.existsSync(path.join(os.homedir(), '.gemini', 'extensions', 'gemini-cli-jules', 'gemini-extension.json'));
    return exe ? { available: true, detail: 'jules CLI ready' } : (ext ? { available: true, detail: 'gemini-cli-jules extension ready (install @google/jules for direct CLI)' } : { available: false, detail: 'jules missing' });
  }
  if (driver === 'dots-github') {
    const exe = findOnPath(['gh'], process.env);
    return exe ? { available: true, detail: 'gh CLI ready (GitHub async bus for OpenAI Dots, Tier-2 gated)' } : { available: false, detail: 'gh CLI missing' };
  }
  return { available: false, detail: `unknown cloud driver: ${driver}` };
}
