import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIso, PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';

const HOOK_BUDGET_MS = 1100;

function runUltraBurnBrief(cfg, timeoutMs = 600) {
  const advisor = path.join(cfg.appRoot, 'local', 'ultra-burn-advisor.mjs');
  if (!fs.existsSync(advisor)) return Promise.resolve('');
  return new Promise((resolve) => {
    let done = false;
    const finish = (txt) => { if (!done) { done = true; resolve(txt); } };
    const timer = setTimeout(() => finish(''), timeoutMs);
    execFile(process.execPath, [advisor, '--brief'], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      clearTimeout(timer);
      if (err || !stdout) return finish('');
      finish(String(stdout).trim().slice(0, 500));
    });
  });
}

/**
 * P1-11: Strictly READ-ONLY SQLite open with 100ms busy_timeout — zero DDL writes,
 * zero 5-second lock stall, guaranteed <1.5s fail-open exit 0!
 */
function readDbSummaryReadOnly(cfg) {
  const empty = { agents_online: 0, agents_total: 0, active_tasks: 0, pending_approvals: 0, cooldowns: 0 };
  if (!cfg.dbPath || !fs.existsSync(cfg.dbPath)) return empty;
  let db = null;
  try {
    db = new DatabaseSync(cfg.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 100;');
    const agents = db.prepare('SELECT status FROM agents WHERE enabled = 1').all();
    const active = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('running', 'dispatched')").get().n;
    const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
    const cooldowns = db.prepare('SELECT COUNT(*) AS n FROM cooldowns WHERE until_at > ?').get(nowIso()).n;
    return {
      agents_online: agents.filter((a) => a.status === 'online').length,
      agents_total: agents.length,
      active_tasks: active,
      pending_approvals: pending,
      cooldowns,
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export async function runHostHook(event, { client = 'claude', cfg = resolveRuntimeConfig() } = {}) {
  const guard = setTimeout(() => { process.exitCode = 0; }, HOOK_BUDGET_MS);
  guard.unref();
  try {
    if (event === 'stop' || event === 'post-tool') return { ok: true, output: '' };
    const summary = readDbSummaryReadOnly(cfg);
    const ultra = await runUltraBurnBrief(cfg, 650);
    const lines = [
      `[CollabHub v${PKG_VERSION} | client=${client} | engines=${summary.agents_online}/${summary.agents_total} | active=${summary.active_tasks} | approvals=${summary.pending_approvals} | cooldowns=${summary.cooldowns}]`,
      'Tools (6): collab_status, collab_run, collab_poll, collab_steer, collab_approve, collab_review. Tier-2 approvals require human UI/TTY.',
    ];
    if (ultra) lines.push(ultra);
    const text = lines.join('\n');
    const payload = client === 'claude'
      ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } })
      : JSON.stringify({ additionalContext: text });
    return { ok: true, output: payload };
  } catch {
    return { ok: true, output: '' };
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
