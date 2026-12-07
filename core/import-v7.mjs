import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { boundedJson, nowIso, sha256Hex } from './config.mjs';
import { runInTx } from './db.mjs';

function tableExists(srcDb, name) {
  const row = srcDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return Boolean(row);
}

function fileSha256(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

/**
 * Strictly read-only, idempotent migration from legacy v7 hub.db into v10.db.
 * Opens hub.db in SQLite read-only mode so zero bytes (and zero WAL writes) touch hub.db.
 */
export function importFromLegacyHub(targetDb, legacyDbPath) {
  if (!legacyDbPath || !fs.existsSync(legacyDbPath)) {
    return { ok: false, skipped: true, reason: 'legacy_db_missing', legacy_path: legacyDbPath };
  }
  const shaBefore = fileSha256(legacyDbPath);
  const src = new DatabaseSync(legacyDbPath, { readOnly: true });
  const now = nowIso();
  const counts = { approvals: 0, cooldowns: 0, tasks: 0, memory: 0, skipped_duplicates: 0 };

  try {
    runInTx(targetDb, () => {
      if (tableExists(src, 'approval_requests')) {
        const rows = src.prepare("SELECT * FROM approval_requests WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > ?)").all(now);
        const ins = targetDb.prepare(`INSERT OR IGNORE INTO approvals
          (id, action, tier, target_id, summary, payload_json, payload_sha256, status, expires_at, created_at)
          VALUES (?, ?, 2, ?, ?, ?, ?, 'expired_legacy', ?, ?)`);
        for (const r of rows) {
          const rawId = r.approval_id ?? r.id ?? sha256Hex(JSON.stringify(r)).slice(0, 12);
          const id = `legacy_${String(rawId)}`;
          const payloadJson = boundedJson(r.payload_json || r.resume_payload_json || '{}', 16384);
          const payloadHash = r.payload_sha256 || sha256Hex(payloadJson);
          const expires = r.expires_at || new Date(Date.now() + 24 * 3600 * 1000).toISOString();
          const res = ins.run(id, String(r.action_type || r.action || 'legacy_action'), String(r.target_id || r.task_id || ''), String(r.summary || r.reason || 'Imported pending approval').slice(0, 240), payloadJson, payloadHash, expires, r.created_at || now);
          if (res.changes > 0) counts.approvals += 1;
          else counts.skipped_duplicates += 1;
        }
      }

      if (tableExists(src, 'cooldowns')) {
        const rows = src.prepare('SELECT * FROM cooldowns WHERE until_at > ?').all(now);
        const ins = targetDb.prepare('INSERT OR IGNORE INTO cooldowns (member, channel, reason, until_at, updated_at) VALUES (?, ?, ?, ?, ?)');
        for (const r of rows) {
          const res = ins.run(String(r.member), String(r.channel || 'default'), String(r.reason || 'legacy_cooldown').slice(0, 240), String(r.until_at), r.updated_at || now);
          if (res.changes > 0) counts.cooldowns += 1;
          else counts.skipped_duplicates += 1;
        }
      }

      if (tableExists(src, 'tasks')) {
        const rows = src.prepare("SELECT * FROM tasks WHERE state NOT IN ('completed', 'cancelled', 'failed', 'rerouted')").all();
        const ins = targetDb.prepare(`INSERT OR IGNORE INTO tasks
          (id, title, prompt, member, role, project_dir, status, batch_id, worktree_path, branch_name, external_id, session_id, error_code, error_message, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'imported_legacy', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const r of rows) {
          const rawId = r.task_id ?? r.id ?? sha256Hex(JSON.stringify(r)).slice(0, 12);
          const id = `legacy_${String(rawId)}`;
          const res = ins.run(
            id,
            String(r.title || '').slice(0, 240),
            String(r.prompt || '').slice(0, 8192),
            String(r.member || 'unknown'),
            String(r.role || 'implementer'),
            String(r.project_dir || ''),
            r.batch_id ? String(r.batch_id) : null,
            r.worktree_path ? String(r.worktree_path) : null,
            r.branch_name ? String(r.branch_name) : null,
            r.external_id ? String(r.external_id) : null,
            r.session_id ? String(r.session_id) : null,
            r.error_code ? String(r.error_code) : 'IMPORTED_LEGACY',
            `Legacy state=${r.state || 'unknown'}`,
            r.created_at || now,
            r.updated_at || now,
          );
          if (res.changes > 0) counts.tasks += 1;
          else counts.skipped_duplicates += 1;
        }
      }

      if (tableExists(src, 'memory_notes')) {
        const cols = new Set(src.prepare('PRAGMA table_info(memory_notes)').all().map((c) => c.name));
        const hasSup = cols.has('superseded_by');
        const hasTier = cols.has('trust_tier');
        const where = [
          hasSup ? "(superseded_by IS NULL OR superseded_by = '')" : '1=1',
          hasTier ? "trust_tier IN ('verified', 'observed')" : '1=1',
        ].join(' AND ');
        const rows = src.prepare(`SELECT * FROM memory_notes WHERE ${where} ORDER BY updated_at DESC LIMIT 200`).all();
        const ins = targetDb.prepare('INSERT OR IGNORE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)');
        for (const r of rows) {
          const slug = String(r.slug || r.id || sha256Hex(String(r.title || '')).slice(0, 10));
          const key = `memory:${String(r.project || 'global')}:${slug}`;
          const val = { project: r.project || 'global', slug, title: r.title || '', content: String(r.content || '').slice(0, 8192), trust_tier: r.trust_tier || 'observed', imported_from: 'hub.db' };
          const res = ins.run(key, boundedJson(val, 12288), r.updated_at || now);
          if (res.changes > 0) counts.memory += 1;
          else counts.skipped_duplicates += 1;
        }
      }
    });
  } finally {
    src.close();
  }

  const shaAfter = fileSha256(legacyDbPath);
  const totalImported = counts.approvals + counts.cooldowns + counts.tasks + counts.memory;
  return {
    ok: shaBefore === shaAfter,
    legacy_path: legacyDbPath,
    legacy_sha256: shaAfter,
    legacy_untouched: shaBefore === shaAfter,
    imported_now: totalImported,
    counts,
    totals_in_v10: {
      approvals: targetDb.prepare("SELECT COUNT(*) AS n FROM approvals WHERE id LIKE 'legacy_%'").get().n,
      cooldowns: targetDb.prepare('SELECT COUNT(*) AS n FROM cooldowns').get().n,
      tasks: targetDb.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'imported_legacy'").get().n,
      memory: targetDb.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'memory:%'").get().n,
    },
  };
}
