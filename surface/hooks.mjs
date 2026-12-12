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

export function classifyPromptIntent(promptText, client = 'claude') {
  const text = String(promptText || '').trim();
  if (!text || text.length < 4) return { matched: false, kind: null, directive: '', target_member: null };

  if (DEBATE_RE.test(text)) {
    return {
      matched: true, kind: 'deliberation', target_member: null,
      directive: '[CollabHub Auto-Route] Multi-model debate detected: use `deliberation` (`/consensus` or `/ask-all`) for read-only architectural panel; reserve `collab_run` for code execution/worktrees.',
    };
  }
  for (const [member, re] of MEMBER_PATTERNS) {
    if (re.test(text)) {
      const gateNote = member === 'dots' ? ' (note: live GitHub issue publish requires Tier-2 external_send approval or dry_run)' : '';
      return {
        matched: true, kind: 'delegate', target_member: member,
        directive: `[CollabHub Auto-Route] Target engine "${member}" detected: delegate via \`collab_run(member="${member}", execute=true)\` for durable checkpoints & pinned-family execution${gateNote}.`,
      };
    }
  }
  if (PARALLEL_RE.test(text)) {
    return {
      matched: true, kind: 'delegate', target_member: 'auto',
      directive: '[CollabHub Auto-Route] Parallel multi-file task detected: call `collab_run` with strictly disjoint `file_sets` so CollabHub spawns parallel git worktrees + `mcp-agent-mail` file leases.',
    };
  }
  if (REVIEW_RE.test(text)) {
    const toolHint = client === 'claude'
      ? 'use `/codex:adversarial-review` for fast Claude↔Codex checks or `collab_review(working_tree=true, execute=true)` for cross-family blind review'
      : 'run `collab_review(working_tree=true, execute=true)` (or `collab-hub review --working --execute`) for cross-family blind review';
    return {
      matched: true, kind: 'review', target_member: null,
      directive: `[CollabHub Auto-Route] Review intent detected: ${toolHint}.`,
    };
  }
  return { matched: false, kind: null, directive: '', target_member: null };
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

function readDbSummaryReadOnly(cfg) {
  const empty = { agents_online: 0, agents_total: 0, active_tasks: 0, pending_approvals: 0, cooldowns: 0 };
  if (!cfg.dbPath || !fs.existsSync(cfg.dbPath)) return empty;
  let db = null;
  try {
    db = new DatabaseSync(cfg.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 100;');
    const agents = db.prepare('SELECT status FROM agents WHERE enabled = 1').all();
    const active = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('running', 'dispatched', 'finalizing')").get().n;
    const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
    const cooldowns = db.prepare('SELECT COUNT(*) AS n FROM cooldowns WHERE until_at > ?').get(nowIso()).n;
    return {
      agents_online: agents.filter((a) => a.status === 'online').length,
      agents_total: agents.length, active_tasks: active, pending_approvals: pending, cooldowns,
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

  const cmd = client === 'claude' ? '/codex:review or `collab-hub review --working --execute`' : '`collab-hub review --working --execute`';
  const msg = `[CollabHub] ${dirty.files.length} modified code file(s) detected (${dirty.files.slice(0, 3).join(', ')}). Consider running cross-family blind review via ${cmd} (toggle via COLLAB_HUB_STOP_GATE=remind|block|off).`;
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
    const summary = readDbSummaryReadOnly(cfg);
    const ultra = await runUltraBurnBrief(cfg, 650);
    const lines = [
      `[CollabHub v${PKG_VERSION} | client=${client} | engines=${summary.agents_online}/${summary.agents_total} | active=${summary.active_tasks} | approvals=${summary.pending_approvals} | cooldowns=${summary.cooldowns}]`,
      'Tools (6): collab_status, collab_run (worktree+lease+CI), collab_poll, collab_steer, collab_approve, collab_review (--working supported). Auto-route active (COLLAB_HUB_AUTO_ROUTE=0 to disable).',
    ];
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
