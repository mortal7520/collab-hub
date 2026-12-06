import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { INTEGRATIONS, TOOLKIT_PATHS, WORKTREE_DIR, resolveProjectDir } from './config.mjs';
import { clampInt } from './kernel/util.mjs';

const execFileAsync = promisify(execFile);

function requireToolFile(filePath, label) {
  if (!fs.existsSync(filePath)) throw new Error(`Toolkit binary "${label}" is not installed at ${filePath}`);
  return filePath;
}

function assertSafeGlobOrArg(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value) || value.trim().startsWith('-')) {
    throw new Error(`Unsafe ${label}: must be non-empty and must not start with '-'`);
  }
  return value.trim();
}

function assertCleanString(value, msg) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) throw new Error(msg);
  return value.trim();
}

const execTool = (exe, args, { cwd, timeout = 30000, maxBuffer = 4 * 1024 * 1024 } = {}) => execFileAsync(exe, args, {
  ...(cwd ? { cwd } : {}), encoding: 'utf8', timeout, windowsHide: true, maxBuffer,
});

const resolveToolDir = (projectDir, workspaceRoot, extraRoots, requireSubdir = true) => resolveProjectDir(projectDir, {
  requireSubdir, workspaceRoot, extraRoots: extraRoots ?? [WORKTREE_DIR],
});

let cachedToolkitStatus = null;
let cachedToolkitAt = 0;

export function getToolkitStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedToolkitStatus && (now - cachedToolkitAt) < 5000) return cachedToolkitStatus;
  let provenance = null;
  try {
    if (fs.existsSync(TOOLKIT_PATHS.provenanceJson)) {
      const st = fs.statSync(TOOLKIT_PATHS.provenanceJson);
      if (st.isFile() && st.size <= 512 * 1024) provenance = JSON.parse(fs.readFileSync(TOOLKIT_PATHS.provenanceJson, 'utf8'));
    }
  } catch { /* optional provenance metadata */ }
  const entry = (p, purpose) => ({ installed: fs.existsSync(p), path: p, purpose });
  cachedToolkitStatus = {
    cass: entry(TOOLKIT_PATHS.cassExe, '跨端历史会话检索 (Codex/Claude/Gemini)'),
    ast_grep: entry(TOOLKIT_PATHS.astGrepExe, 'AST 语法树精准代码检索'),
    beads: entry(TOOLKIT_PATHS.beadsExe, 'Git 仓库级长期任务/史诗依赖图'),
    repomix: entry(TOOLKIT_PATHS.repomixCjs, '安全打包项目上下文 (专治 Muse 无本地文件)'),
    markitdown: entry(TOOLKIT_PATHS.markitdownExe, '本地 PDF/Word/Excel/PPT 转 Markdown'),
    provenance,
  };
  cachedToolkitAt = now;
  return cachedToolkitStatus;
}

export async function searchSessionsCass({ query, limit = 10, agent = null, maxChars = 16000 }) {
  const exe = requireToolFile(TOOLKIT_PATHS.cassExe, 'cass.exe');
  const q = assertCleanString(query, 'query is required');
  fs.mkdirSync(TOOLKIT_PATHS.cassDataDir, { recursive: true });
  const args = ['search', q, '--robot', '--limit', String(clampInt(limit, 1, 30, 10)), '--data-dir', TOOLKIT_PATHS.cassDataDir];
  if (agent) args.push('--agent', assertSafeGlobOrArg(agent, 'agent'));
  try {
    const trimmed = (await execTool(exe, args, { maxBuffer: 6 * 1024 * 1024 })).stdout.trim();
    try { return { ok: true, query: q, result: JSON.parse(trimmed) }; }
    catch { return { ok: true, query: q, raw: trimmed.slice(0, maxChars), truncated: trimmed.length > maxChars }; }
  } catch (err) {
    const out = String(err.stdout || err.stderr || err.message || '').trim();
    if (/index|not initialized|no database/i.test(out)) {
      return { ok: false, needs_index: true, hint: `Run \`cass index --full --data-dir ${TOOLKIT_PATHS.cassDataDir}\` once to build the local read-only session index on D:.`, detail: out.slice(0, 600) };
    }
    throw new Error(`cass search failed: ${out.slice(0, 400)}`);
  }
}

export async function getCassStats({ timeoutMs = 4000 } = {}) {
  const exe = requireToolFile(TOOLKIT_PATHS.cassExe, 'cass.exe');
  if (!fs.existsSync(TOOLKIT_PATHS.cassDataDir)) return { ok: false, initialized: false, data_dir: TOOLKIT_PATHS.cassDataDir };
  try {
    const { stdout } = await execTool(exe, ['stats', '--json', '--data-dir', TOOLKIT_PATHS.cassDataDir], {
      timeout: clampInt(timeoutMs, 500, 10000, 4000), maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, initialized: true, data_dir: TOOLKIT_PATHS.cassDataDir, stats: JSON.parse(stdout.trim()) };
  } catch (err) {
    return { ok: false, initialized: false, data_dir: TOOLKIT_PATHS.cassDataDir, detail: String(err.stderr || err.message || '').slice(0, 300) };
  }
}

export async function reindexSessionsCass({ full = false } = {}) {
  const exe = requireToolFile(TOOLKIT_PATHS.cassExe, 'cass.exe');
  fs.mkdirSync(TOOLKIT_PATHS.cassDataDir, { recursive: true });
  const args = ['index', ...(full ? ['--full'] : []), '--json', '--no-progress-events', '--data-dir', TOOLKIT_PATHS.cassDataDir];
  try {
    const { stdout } = await execTool(exe, args, { timeout: 90000 });
    const stats = await getCassStats().catch(() => null);
    return { ok: true, partial: false, data_dir: TOOLKIT_PATHS.cassDataDir, output: stdout.trim().slice(0, 1200), stats: stats?.stats || null };
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || '').trim();
    if (err.code === 9 || /retained completed work/i.test(detail)) {
      const stats = await getCassStats().catch(() => null);
      return { ok: true, partial: true, data_dir: TOOLKIT_PATHS.cassDataDir, note: 'Incremental index updated (skipped active locked transcript).', stats: stats?.stats || null };
    }
    throw new Error(`cass index failed: ${detail.slice(0, 400)}`);
  }
}

export async function packRepoRepomix({
  projectDir, include = null, ignore = null, style = 'markdown', compress = true, maxChars = 48000, workspaceRoot, extraRoots,
}) {
  const script = requireToolFile(TOOLKIT_PATHS.repomixCjs, 'repomix');
  const resolved = resolveToolDir(projectDir, workspaceRoot, extraRoots);
  const safeStyle = ['markdown', 'xml', 'plain'].includes(style) ? style : 'markdown';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-repomix-'));
  const tmpOut = path.join(tmpDir, 'pack.txt');
  const args = [script, resolved.windows, '--style', safeStyle, '--output', tmpOut, '--no-file-summary'];
  if (compress) args.push('--compress');
  if (include) args.push('--include', assertSafeGlobOrArg(include, 'include'));
  if (ignore) args.push('--ignore', assertSafeGlobOrArg(ignore, 'ignore'));

  try {
    const { stdout } = await execTool(INTEGRATIONS.nodeExe, args, { cwd: resolved.windows, timeout: 60000 });
    if (!fs.existsSync(tmpOut)) throw new Error(`repomix finished without producing output (${stdout.slice(0, 300)})`);
    const maxBytes = Math.min(2 * 1024 * 1024, Math.max(4096, Number(maxChars) || 48000) * 4);
    const stat = fs.statSync(tmpOut);
    const fd = fs.openSync(tmpOut, 'r');
    let rawChunk = '';
    try {
      const buf = Buffer.allocUnsafe(Math.min(stat.size, maxBytes));
      rawChunk = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    } finally { fs.closeSync(fd); }
    const truncated = stat.size > maxBytes || rawChunk.length > maxChars;
    const content = rawChunk.length > maxChars ? rawChunk.slice(0, maxChars) : rawChunk;
    return {
      ok: true, project_dir: resolved.windows, style: safeStyle, compressed: Boolean(compress),
      total_bytes: stat.size, total_chars: content.length, approx_tokens: Math.ceil(stat.size / 4),
      truncated, content: truncated ? `${content}\n\n... [repomix output truncated]` : content,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort tmp cleanup */ }
  }
}

export async function searchAstGrep({ projectDir, pattern, lang = null, maxMatches = 40, workspaceRoot, extraRoots }) {
  const exe = requireToolFile(TOOLKIT_PATHS.astGrepExe, 'sg.exe');
  const pat = assertCleanString(pattern, 'AST pattern is required');
  const resolved = resolveToolDir(projectDir, workspaceRoot, extraRoots);
  const args = ['run', '--pattern', pat, '--json=compact', ...(lang ? ['--lang', assertSafeGlobOrArg(lang, 'lang')] : []), '--', resolved.windows];
  try {
    const { stdout } = await execTool(exe, args, { cwd: resolved.windows, maxBuffer: 8 * 1024 * 1024 });
    const parsed = stdout.trim() ? JSON.parse(stdout.trim()) : [];
    const list = Array.isArray(parsed) ? parsed : [];
    const cap = clampInt(maxMatches, 1, 200, 40);
    return {
      ok: true, project_dir: resolved.windows, pattern: pat, total_matches: list.length, truncated: list.length > cap,
      matches: list.slice(0, cap).map((m) => ({
        file: m.file, line: (m.range?.start?.line ?? 0) + 1,
        column: (m.range?.start?.column ?? 0) + 1, text: String(m.text || '').slice(0, 400),
      })),
    };
  } catch (err) {
    if (err.stdout && String(err.stdout).trim() === '[]') {
      return { ok: true, project_dir: resolved.windows, pattern: pat, total_matches: 0, truncated: false, matches: [] };
    }
    throw new Error(`ast-grep failed: ${String(err.stderr || err.message || '').slice(0, 400)}`);
  }
}

export async function runBeads({
  projectDir, action, title = null, description = null, issueId = null, status = null, priority = null, workspaceRoot, extraRoots,
}) {
  const exe = requireToolFile(TOOLKIT_PATHS.beadsExe, 'bd.exe');
  const resolved = resolveToolDir(projectDir, workspaceRoot, extraRoots);
  const allowedActions = ['init', 'list', 'ready', 'show', 'create', 'close'];
  if (!allowedActions.includes(action)) throw new Error(`Invalid beads action "${action}". Allowed: ${allowedActions.join(', ')}`);

  let args;
  if (action === 'init') args = ['init', '--quiet'];
  else if (action === 'list' || action === 'ready') args = [action, '--json'];
  else if (action === 'show') args = ['show', assertSafeGlobOrArg(issueId, 'issue_id'), '--json'];
  else if (action === 'create') {
    if (!title || !String(title).trim()) throw new Error('title is required for beads create');
    const safeTitle = String(title).trim();
    if (/[\0\r\n]/.test(safeTitle)) throw new Error('title must not contain newlines or null bytes');
    args = ['create', '--json', '--', safeTitle];
    if (description) args.push('-d', String(description).trim().slice(0, 4000));
    if (priority !== null && priority !== undefined) args.push('-p', String(Math.max(0, Math.min(4, Number(priority)))));
  } else {
    args = ['close', assertSafeGlobOrArg(issueId, 'issue_id'), '--json', ...(status ? ['--reason', String(status).slice(0, 300)] : [])];
  }

  let stdout = '';
  try { ({ stdout } = await execTool(exe, args, { cwd: resolved.windows })); }
  catch (err) { throw new Error(`beads ${action} failed: ${String(err.stderr || err.message || 'unknown error').slice(0, 400)}`); }
  const trimmed = stdout.trim();
  try { return { ok: true, project_dir: resolved.windows, action, data: JSON.parse(trimmed) }; }
  catch { return { ok: true, project_dir: resolved.windows, action, output: trimmed.slice(0, 8000) }; }
}

export async function convertDocToMd({ filePath, maxChars = 32000, workspaceRoot, extraRoots }) {
  const exe = requireToolFile(TOOLKIT_PATHS.markitdownExe, 'markitdown.exe');
  const abs = path.resolve(assertCleanString(filePath, 'file_path is required'));
  resolveToolDir(path.dirname(abs), workspaceRoot, extraRoots, false);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`Document file does not exist: ${abs}`);
  const canonical = fs.realpathSync(abs);
  resolveToolDir(path.dirname(canonical), workspaceRoot, extraRoots, false);
  const { stdout } = await execTool(exe, [canonical], { timeout: 60000, maxBuffer: 12 * 1024 * 1024 });
  const truncated = stdout.length > maxChars;
  return {
    ok: true, file_path: canonical, total_chars: stdout.length, truncated,
    markdown: truncated ? `${stdout.slice(0, maxChars)}\n\n... [markdown truncated]` : stdout,
  };
}
