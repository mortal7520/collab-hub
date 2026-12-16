import { ACTIVE_TASK_SQL as ONGOING } from '../core/receipt-summary.mjs';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIso, PKG_VERSION, resolveRuntimeConfig, safeJsonParse, sha256Hex } from '../core/config.mjs';

const HOOK_BUDGET_MS = 1100;
const CODE_FILE_RE = /\.(?:m?js|cjs|tsx?|jsx|py|go|rs|java|kt|cs|cpp|cc|c|h|hpp|rb|php|sh|ps1|sql|html|css|scss|vue|svelte|json|toml|ya?ml)$/i;
const REVIEW_RE = /\b(?:code\s*review|adversarial[\s-]*review|blind[\s-]*review|audit\s+this|security\s+review|find\s+bugs?)\b|审查|盲审|挑刺|找\s*bug|代码审计|\breview\b.*(?:代码|改动|diff|pr|分支|修改)|(?:代码|改动|diff|pr|分支|修改).*\breview\b/i;
const DEBATE_RE = /\b(?:consensus|ask-all|deliberation|second\s+opinion)\b|多模型(?:讨论|辩论|合议|评审)|架构(?:辩论|合议|评审)/i;
const PARALLEL_RE = /并行(?:修改|处理|开发|跑|执行)|同时(?:修改|处理|跑)|disjoint\s+file[_\s-]*sets|split\s+across\s+agents/i;

const DELEGATE_VERB = '(?:交给|委派给?|让|派给?|丢给|发给|转给|delegate\\s+to|send\\s+to|assign\\s+to|hand\\s*off\\s+to|offload\\s+to|run\\s+(?:on|in|with))';
const MEMBER_PATTERNS = [
  ['codex-cloud', new RegExp(`${DELEGATE_VERB}\\s*codex[\\s-]*cloud\\b`, 'i')],
  ['jules', new RegExp(`${DELEGATE_VERB}\\s*(?:google\\s+)?jules\\b`, 'i')],
  ['muse', new RegExp(`${DELEGATE_VERB}\\s*(?:meta\\s+)?muse\\b`, 'i')],
  ['dots', new RegExp(`${DELEGATE_VERB}\\s*(?:openai\\s+)?dots\\b`, 'i')],
  ['codync', new RegExp(`${DELEGATE_VERB}\\s*codync\\b`, 'i')],
  ['dsh', new RegExp(`${DELEGATE_VERB}\\s*(?:wsl\\s+)?(?:dsh|deepseek\\s+harness)\\b`, 'i')],
  ['agy', new RegExp(`${DELEGATE_VERB}\\s*(?:agy|antigravity)\\b`, 'i')],
  ['magpie', new RegExp(`${DELEGATE_VERB}\\s*magpie\\b`, 'i')],
  ['gemini', new RegExp(`${DELEGATE_VERB}\\s*gemini\\b`, 'i')],
  ['claude', new RegExp(`${DELEGATE_VERB}\\s*claude\\b`, 'i')],
  ['codex', new RegExp(`${DELEGATE_VERB}\\s*codex\\b`, 'i')],
];

// Check only candidate routes. A veto applies to the whole prompt, including other members.
const NEGATED_RE = /\b(?:no|not|never|avoid|without|cannot)\b|n['’]t\b|禁止|无需|暂缓|勿|先不|暂不|不(?:要|用|必|许|能|可|该|应)|(?:不|别)\s*(?:把|再|去|让|派|交|委|发|转|丢|并行|同时|审|做|跑|动工)/i;
const MENTION_RE = /\b(?:why|whether|examples?|e\.g|suppose|hypothetically|explain how)\b|只(?:是)?问|为什么|是否|例如|比如|示例|举例|案例|假设|[“「『‘]|(?:^|[:：]\s*)["'`]|[?？]$/i;
const DELEGATE_GUIDANCE = 'One owner per task. Only when checking ongoing collab_poll receipts, prefer wait_ms + since where supported to avoid repeated full reads.';

function noRoute() {
  return { matched: false, kind: null, directive: '', target_member: null };
}

function advisory(text, kind, guidance, target_member = null) {
  if (NEGATED_RE.test(text) || MENTION_RE.test(text)) return noRoute();
  return {
    matched: true, kind, target_member,
    directive: `[CollabHub Auto-Route] Advisory only. This hint grants no authorization. Respect the user's scope and choices. ${guidance}`,
  };
}

export function classifyPromptIntent(promptText, client = 'claude') {
  const text = String(promptText || '').trim();
  if (text.length < 4) return noRoute();

  if (DEBATE_RE.test(text)) {
    return advisory(text, 'deliberation',
      'For an authorized read-only panel, deliberation supports /consensus or /ask-all.');
  }
  for (const [member, re] of MEMBER_PATTERNS) {
    if (re.test(text)) {
      const gateNote = member === 'dots' ? ' Live GitHub issue publication requires Tier-2 external_send approval. The dry_run option is preview only.' : '';
      return advisory(text, 'delegate',
        `For authorized delegation, collab_run(member="${member}") keeps the member pinned and records durable checkpoints.${gateNote} ${DELEGATE_GUIDANCE}`, member);
    }
  }
  if (PARALLEL_RE.test(text)) {
    return advisory(text, 'delegate',
      `For authorized parallel work, collab_run supports strictly disjoint file_sets with isolated git worktrees and mcp-agent-mail leases. ${DELEGATE_GUIDANCE}`, 'auto');
  }
  if (REVIEW_RE.test(text)) {
    const option = client === 'claude'
      ? '/codex:adversarial-review is available for Claude↔Codex checks.'
      : 'The working tree CLI option is collab-hub review --working.';
    return advisory(text, 'review',
      `Review intent detected. For authorized read-only checks, collab_review supports cross-family blind review, required for critical changes. ${option}`);
  }
  return noRoute();
}

function runUltraBurnBrief(cfg, timeoutMs = 600) {
  const advisor = path.join(cfg.appRoot, 'local', 'ultra-burn-advisor.mjs');
  if (!fs.existsSync(advisor)) return Promise.resolve('');
  return new Promise((resolve) => {
    let done = false;
    const finish = (txt) => { if (!done) { done = true; resolve(txt); } };
    const timer = setTimeout(() => finish(''), timeoutMs);
    execFile(process.execPath, [advisor, '--probe', '--no-live'], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      clearTimeout(timer);
      if (err || !stdout) return finish('');
      const parsed = safeJsonParse(String(stdout).trim(), null);
      finish(parsed?.detail ? `[Ultra Burn] ${String(parsed.detail).slice(0, 260)}` : String(stdout).trim().slice(0, 260));
    });
  });
}

function sessionProject(stdinText, cwd) {
  const input = stdinText.trim() ? safeJsonParse(stdinText, null) : { cwd };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const roots = input.workspacePaths ?? input.workspaceRoots;
  const dir = Object.hasOwn(input.common ?? {}, 'cwd') ? input.common.cwd :
    Object.hasOwn(input, 'cwd') ? input.cwd : Array.isArray(roots) && roots.length === 1 ? roots[0] : null;
  return typeof dir === 'string' && path.isAbsolute(dir) && !dir.includes('\0') ? path.resolve(dir) : null;
}

function projectReceipts(db, project) {
  const members = MEMBER_PATTERNS.map(([name]) => name);
  const collation = process.platform === 'win32' ? 'NOCASE' : 'BINARY';
  return db.prepare(`SELECT id, status, member FROM tasks
    WHERE project_dir = ? COLLATE ${collation} AND ${ONGOING}
      AND length(CAST(id AS BLOB)) = 12 AND id GLOB 't_${'[0-9a-f]'.repeat(10)}'
      AND member IN (${members.map(() => '?').join(',')})
    ORDER BY updated_at DESC, id DESC LIMIT 3`).all(project, ...members);
}

function readDbSummaryReadOnly(cfg, project) {
  const empty = { agents_online: 0, agents_total: 0, active_tasks: 0, unresolved: 0, pending_approvals: 0, cooldowns: 0 };
  if (!cfg.dbPath || !fs.existsSync(cfg.dbPath)) return empty;
  let db = null;
  try {
    db = new DatabaseSync(cfg.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 100;');
    const agents = db.prepare('SELECT status FROM agents WHERE enabled = 1').all();
    const counts = db.prepare(`SELECT COUNT(*) FILTER (WHERE ${ONGOING}) AS active_tasks,
      COUNT(*) FILTER (WHERE remote_active = 1 AND NOT (${ONGOING})) AS unresolved FROM tasks`).get();
    const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ?").get(nowIso()).n;
    const cooldowns = db.prepare('SELECT COUNT(*) AS n FROM cooldowns WHERE until_at > ?').get(nowIso()).n;
    return {
      agents_online: agents.filter((a) => a.status === 'online').length,
      agents_total: agents.length, ...counts, pending_approvals: pending, cooldowns,
      ...(project && { receipts: projectReceipts(db, project) }),
    };
  } catch { return empty; }
  finally { try { db?.close(); } catch { /* ignore */ } }
}

function formatContextPayload(client, hookEventName, text) {
  if (!text) return client === 'antigravity' ? '{}' : '';
  if (client === 'antigravity') {
    return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
  }
  if (client === 'claude' || client === 'gemini') {
    return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } });
  }
  return JSON.stringify({ additionalContext: text });
}

function inspectDirtyCodeRepo(cwd) {
  try {
    const status = execFileSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=normal'], { cwd, encoding: 'utf8', timeout: 350, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const files = status.split(/\r?\n/).map((l) => l.slice(3).trim()).filter((f) => f && CODE_FILE_RE.test(f));
    if (!files.length) return null;
    let diffBody = '';
    try {
      diffBody = execFileSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', 'HEAD'], { cwd, encoding: 'utf8', timeout: 350, windowsHide: true, maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).slice(0, 32768);
    } catch { /* unborn HEAD */ }
    const untrackedDigest = status.split(/\r?\n/)
      .filter((l) => l.startsWith('?? '))
      .map((l) => l.slice(3).trim())
      .filter((f) => f && CODE_FILE_RE.test(f))
      .slice(0, 8)
      .map((f) => {
        try { return `${f}:${fs.readFileSync(path.join(cwd, f), 'utf8').slice(0, 4096)}`; }
        catch { return f; }
      }).join('\n');
    return { files, diffHash: sha256Hex(`${status}\n${diffBody}\n${untrackedDigest}`) };
  } catch { return null; }
}

function handleStopHook({ client, stdinText, cwd, env }) {
  const noop = client === 'antigravity' ? JSON.stringify({ decision: 'allow' }) : '';
  const mode = String(env.COLLAB_HUB_STOP_GATE || 'remind').trim().toLowerCase();
  if (mode === 'off' || mode === '0' || mode === 'false') return noop;
  if (client === 'antigravity' && mode !== 'block') return noop;
  const rawIn = String(stdinText || '').trim();
  const payload = safeJsonParse(rawIn, {});
  if (payload?.stop_hook_active === true || /"stop_hook_active"\s*:\s*true/i.test(rawIn)) return noop;
  if (payload?.continuationActive === true || /"continuationActive"\s*:\s*true/i.test(rawIn)) return noop;
  if (client === 'antigravity' && payload?.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return noop;
  const workDir = String(payload?.common?.cwd || payload?.cwd || payload?.workspacePaths?.[0] || payload?.workspaceRoots?.[0] || cwd || process.cwd());
  const dirty = inspectDirtyCodeRepo(workDir);
  if (!dirty) return noop;

  const markerKey = `${client}:${mode}:${path.resolve(workDir)}`;
  const markerFile = path.join(os.tmpdir(), `collab-hub-stop-${sha256Hex(markerKey).slice(0, 12)}.txt`);
  try {
    if (fs.existsSync(markerFile) && fs.readFileSync(markerFile, 'utf8').trim() === dirty.diffHash) return noop;
    fs.writeFileSync(markerFile, dirty.diffHash, 'utf8');
  } catch { /* ignore temp marker failures */ }

  const cmd = client === 'claude' ? '/codex:review or `collab-hub review --working`' : '`collab-hub review --working`';
  const msg = `[CollabHub] ${dirty.files.length} changed files. Critical changes require cross-family blind review. Preview: ${cmd} (COLLAB_HUB_STOP_GATE=remind|block|off).`;
  if (client === 'antigravity') return JSON.stringify({ decision: 'continue', reason: msg });
  if (mode === 'block') return JSON.stringify({ decision: client === 'gemini' ? 'deny' : 'block', reason: msg });
  return client === 'claude' || client === 'gemini' ? JSON.stringify({ systemMessage: msg }) : JSON.stringify({ additionalContext: msg });
}

export async function runHostHook(event, { client = 'claude', stdinText = '', cwd = process.cwd(), env = process.env, cfg = resolveRuntimeConfig() } = {}) {
  const guard = setTimeout(() => { process.exitCode = 0; }, HOOK_BUDGET_MS);
  guard.unref();
  const emptyOut = client === 'antigravity' ? '{}' : '';
  try {
    const ev = String(event || 'session-start').trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (ev === 'posttool' || ev === 'posttooluse') return { ok: true, output: emptyOut };
    if (ev === 'promptroute' || ev === 'userpromptsubmit' || ev === 'beforeagent' || ev === 'preinvocation') {
      if (String(env.COLLAB_HUB_AUTO_ROUTE ?? '1') === '0') return { ok: true, output: emptyOut };
      const rawIn = String(stdinText || '').trim();
      const parsed = safeJsonParse(rawIn, null);
      // Antigravity PreInvocation invocationNum is 0-indexed (0 = first call of turn, >=1 = post-tool continuation)
      if (client === 'antigravity') {
        const rawInv = parsed?.invocationNum ?? parsed?.invocation_num;
        if (rawInv !== undefined && rawInv !== null && Number(rawInv) >= 1) return { ok: true, output: '{}' };
        if (!parsed && /"invocation_?[Nn]um"\s*:\s*[1-9]\d*/.test(rawIn)) return { ok: true, output: '{}' };
      }
      let prompt = '';
      if (parsed && typeof parsed === 'object') {
        prompt = parsed.lastUserInput ?? parsed.last_user_input ?? parsed.common?.lastUserInput ?? parsed.prompt ?? parsed.user_prompt ?? parsed.message ?? '';
      } else if (rawIn.startsWith('{')) {
        // Recover prompt prefix if oversized JSON stdin was truncated (never silently drop auto-route)
        const m = /"(?:lastUserInput|last_user_input|prompt|user_prompt|message)"\s*:\s*"((?:[^"\\]|\\.){1,4000})/i.exec(rawIn);
        if (!m) return { ok: true, output: emptyOut };
        prompt = safeJsonParse(`"${m[1]}"`, m[1]);
      } else {
        prompt = rawIn;
      }
      const hit = classifyPromptIntent(prompt, client);
      if (!hit.matched) return { ok: true, output: emptyOut };
      const eventName = client === 'gemini' ? 'BeforeAgent' : (client === 'antigravity' ? 'PreInvocation' : 'UserPromptSubmit');
      return { ok: true, output: formatContextPayload(client, eventName, hit.directive) };
    }
    if (ev === 'stop' || ev === 'afteragent') {
      return { ok: true, output: handleStopHook({ client, stdinText, cwd, env }) };
    }
    const summary = readDbSummaryReadOnly(cfg, sessionProject(stdinText, cwd));
    const ultra = await runUltraBurnBrief(cfg, 650);
    const lines = [
      `[CollabHub v${PKG_VERSION} | engines=${summary.agents_online}/${summary.agents_total} | active=${summary.active_tasks} | unresolved=${summary.unresolved} | approvals=${summary.pending_approvals} | cooldowns=${summary.cooldowns}]`,
      'On continuation, honor the user’s latest decisions and rejections. Never revive work from references alone.',
    ];
    if (summary.receipts?.length) {
      const refs = summary.receipts.map(({ id, status, member }) => `${id} ${status} ${member}`);
      lines.push(`Project receipts for inspection only (collab_poll): ${refs.join(', ')}. Never automatically resend or resume.`);
    }
    if (ultra) lines.push(ultra);
    return { ok: true, output: formatContextPayload(client, 'SessionStart', lines.join('\n')) };
  } catch {
    return { ok: true, output: emptyOut };
  } finally {
    clearTimeout(guard);
  }
}

export function runStatuslineHud({ format = 'statusline', cfg = resolveRuntimeConfig() } = {}) {
  try {
    const s = readDbSummaryReadOnly(cfg);
    if (format === 'json') return JSON.stringify({ version: PKG_VERSION, ...s });
    return `CollabHub v${PKG_VERSION} | engines ${s.agents_online}/${s.agents_total} | active ${s.active_tasks} | approvals ${s.pending_approvals}${s.cooldowns ? ` | cd ${s.cooldowns}` : ''}`;
  } catch {
    return `CollabHub v${PKG_VERSION} | offline`;
  }
}
