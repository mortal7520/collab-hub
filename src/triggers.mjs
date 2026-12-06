import { randomUUID } from 'node:crypto';
import { WORKSPACE_ROOT, WORKTREE_DIR } from './config.mjs';
import { getBusStreamKey, logEvent } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { clampInt, nowIso, safeJsonParse, sha256Hex } from './kernel/util.mjs';
import { analysisActions } from './trigger-analysis-actions.mjs';
import { maintenanceActions } from './trigger-maintenance-actions.mjs';

export const ALLOWED_TRIGGER_ACTIONS = new Set([
  'self_check', 'self_heal_preview', 'hot_backup', 'skills_drift_check', 'prune_artifacts',
  'reconcile_stale_claims', 'validate_merge_queue', 'sync_open_consensus',
  'evolve_analyze', 'expire_stale_approvals', 'stuck_loop_scan',
]);

const IN_FLIGHT_TRIGGERS = new Set();
const triggerActions = { __proto__: null, ...maintenanceActions, ...analysisActions };

const parseTriggerRow = (r) => (r ? {
  trigger_id: r.trigger_id, name: r.name, kind: r.kind, action: r.action,
  interval_sec: r.interval_sec ?? null, event_match: r.event_match || null,
  config: safeJsonParse(r.config_json, {}), enabled: Boolean(r.enabled),
  last_run_at: r.last_run_at || null, last_status: r.last_status || null,
  last_summary: r.last_summary || null, run_count: Number(r.run_count || 0),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

export function saveTrigger(db, {
  triggerId = null, name, kind = 'interval', action, intervalSec = 900, eventMatch = null, config = {}, enabled = true,
} = {}) {
  const safeName = String(name || '').trim().slice(0, 80);
  if (!safeName) throw new Error('Trigger name is required');
  const safeAction = String(action || '').trim();
  if (!ALLOWED_TRIGGER_ACTIONS.has(safeAction)) throw new Error(`Disallowed trigger action "${safeAction}". Allowed: ${[...ALLOWED_TRIGGER_ACTIONS].join(', ')}`);
  const safeKind = kind === 'manual' ? 'manual' : (kind === 'event' ? 'event' : 'interval');
  const cleanMatch = eventMatch ? String(eventMatch).trim().slice(0, 64) : null;
  if (safeKind === 'event' && !cleanMatch) throw new Error('event_match pattern is required for event triggers (e.g. "task.failed" or "worktree.*")');
  const safeInterval = safeKind === 'interval' ? clampInt(intervalSec, 60, 86400, 900) : null;
  const id = triggerId ? String(triggerId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) : `trg_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const now = nowIso();

  db.prepare(`
    INSERT INTO automation_triggers (trigger_id, name, kind, action, interval_sec, event_match, config_json, enabled, run_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(trigger_id) DO UPDATE SET name=excluded.name, kind=excluded.kind, action=excluded.action,
      interval_sec=excluded.interval_sec, event_match=excluded.event_match, config_json=excluded.config_json,
      enabled=excluded.enabled, updated_at=excluded.updated_at
  `).run(id, safeName, safeKind, safeAction, safeInterval, cleanMatch, JSON.stringify(config || {}), enabled ? 1 : 0, now, now);

  logEvent(db, { eventType: 'trigger.saved', actor: 'collab-hub', payload: { trigger_id: id, action: safeAction, kind: safeKind } });
  return parseTriggerRow(db.prepare('SELECT * FROM automation_triggers WHERE trigger_id = ?').get(id));
}

export function listTriggers(db) {
  try { return db.prepare('SELECT * FROM automation_triggers ORDER BY updated_at DESC, trigger_id ASC').all().map(parseTriggerRow); }
  catch { return []; }
}

export function deleteTrigger(db, triggerId) {
  const res = db.prepare('DELETE FROM automation_triggers WHERE trigger_id = ?').run(String(triggerId || ''));
  if (!res.changes) throw new Error(`Trigger not found: ${triggerId}`);
  return { deleted: true, trigger_id: String(triggerId) };
}

export function checkExpiredCooldowns(db, { nowIso: nowStr = nowIso() } = {}) {
  const ready = [];
  if (!db) return ready;
  try {
    const nowMs = Date.parse(nowStr) || Date.now();
    for (const r of db.prepare('SELECT member, state, cooldown_until, cooldown_reason FROM member_status WHERE cooldown_until IS NOT NULL').all()) {
      const untilMs = Date.parse(r.cooldown_until);
      if (!Number.isFinite(untilMs) || untilMs > nowMs) continue;
      const upd = db.prepare(`
        UPDATE member_status SET state = CASE WHEN state = 'cooldown' THEN 'unknown' ELSE state END,
          cooldown_until = NULL, cooldown_reason = NULL, cooldown_channel = NULL,
          detail = 'Cooldown expired; ready for re-probe', checked_at = ?
        WHERE member = ? AND cooldown_until = ?
      `).run(nowStr, r.member, r.cooldown_until);
      if (Number(upd?.changes || 0) !== 1) continue;
      logEvent(db, { eventType: 'member.cooldown_cleared', actor: r.member, payload: { expired_at: r.cooldown_until } });
      logEvent(db, { eventType: 'cooldown.reset_ready', actor: r.member, payload: { member: r.member, previous_reason: r.cooldown_reason || null, ready_at: nowStr } });
      ready.push({ member: r.member, ready_at: nowStr });
    }
  } catch { /* best-effort */ }
  return ready;
}

export function runTriggerNow(db, triggerId, deps = {}) {
  const row = db.prepare('SELECT * FROM automation_triggers WHERE trigger_id = ?').get(String(triggerId || ''));
  if (!row) throw new Error(`Trigger not found: ${triggerId}`);
  if (!ALLOWED_TRIGGER_ACTIONS.has(row.action)) throw new Error(`Refused unsafe trigger action: ${row.action}`);
  if (IN_FLIGHT_TRIGGERS.has(row.trigger_id)) {
    return { skipped: true, reason: 'in_flight', trigger: parseTriggerRow(row), status: 'skipped', summary: 'Skipped re-entrant execution' };
  }
  IN_FLIGHT_TRIGGERS.add(row.trigger_id);
  const worktreeDir = deps.worktreeDir || WORKTREE_DIR;
  const workspaceRoot = deps.workspaceRoot || WORKSPACE_ROOT;
  const now = nowIso();
  const configObj = safeJsonParse(row.config_json, {});
  const silentIfUnchanged = configObj.silent_if_unchanged !== undefined ? Boolean(configObj.silent_if_unchanged) : row.kind === 'interval';
  const prevSummary = row.last_summary || null;
  let status = 'ok';
  let summary = '';
  let detail = {};

  try {
    try {
      checkExpiredCooldowns(db, { nowIso: now });
      const action = triggerActions[row.action];
      if (action) ({ summary, detail } = action(db, { worktreeDir, workspaceRoot, deps, now }));
    } catch (err) {
      status = 'error';
      summary = String(err.message || err).slice(0, 200);
    }

    const nextHash = sha256Hex(`${status}:${String(summary || '').trim()}`).slice(0, 16);
    const unchanged = silentIfUnchanged && status === 'ok' && Boolean(configObj.last_hash) && nextHash === configObj.last_hash;
    const nextConfigJson = JSON.stringify({ ...configObj, last_hash: nextHash, last_prev_summary: prevSummary });
    db.prepare(`
      UPDATE automation_triggers SET last_run_at = ?, last_status = ?, last_summary = ?, config_json = ?, run_count = run_count + 1, updated_at = ?
      WHERE trigger_id = ?
    `).run(now, unchanged ? 'unchanged' : status, summary, nextConfigJson, now, row.trigger_id);

    if (!unchanged) {
      logEvent(db, { eventType: 'trigger.executed', actor: 'collab-hub', payload: { trigger_id: row.trigger_id, action: row.action, status, summary, prev_summary: prevSummary } });
    }
    return {
      trigger: parseTriggerRow(db.prepare('SELECT * FROM automation_triggers WHERE trigger_id = ?').get(row.trigger_id)),
      status: unchanged ? 'unchanged' : status, skipped_unchanged: unchanged, prev_summary: prevSummary, summary, detail,
    };
  } finally { IN_FLIGHT_TRIGGERS.delete(row.trigger_id); }
}

const eventMatchesTrigger = (pat, evType) => Boolean(pat && evType && (pat === '*' || (pat.endsWith('*') ? evType.startsWith(pat.slice(0, -1)) : evType === pat)));

export function fireEventTriggers(db, event, deps = {}) {
  if (!event) return [];
  const evtStreamKey = event?.[DB_STREAM_KEY_SYM] || null;
  const dbStreamKey = getBusStreamKey(db);
  if (evtStreamKey && dbStreamKey && evtStreamKey !== dbStreamKey) return [];
  const evType = String(event.event_type || event.type || '');
  if (!evType || /^(trigger|webhook|system|evolve)\./.test(evType)) return [];
  const nowMs = Date.now();
  const minCooldownMs = Math.max(1000, Number(deps.eventCooldownMs ?? 60000));
  const fired = [];
  for (const trg of listTriggers(db)) {
    if (!trg.enabled || trg.kind !== 'event' || !eventMatchesTrigger(trg.event_match, evType) || IN_FLIGHT_TRIGGERS.has(trg.trigger_id)) continue;
    const claimIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - minCooldownMs).toISOString();
    const claim = db.prepare(`
      UPDATE automation_triggers SET last_run_at = ?, updated_at = ?
      WHERE trigger_id = ? AND enabled = 1 AND kind = 'event' AND (last_run_at IS NULL OR last_run_at <= ?)
    `).run(claimIso, claimIso, trg.trigger_id, cutoffIso);
    if (!claim.changes) continue;
    try { fired.push(runTriggerNow(db, trg.trigger_id, deps)); } catch { /* best-effort */ }
  }
  return fired;
}

export function startTriggerScheduler(db, deps = {}) {
  const timer = setInterval(() => {
    const nowMs = Date.now();
    for (const trg of listTriggers(db)) {
      if (!trg.enabled || trg.kind !== 'interval' || !trg.interval_sec) continue;
      if (nowMs - (trg.last_run_at ? Date.parse(trg.last_run_at) : 0) >= Math.max(60000, trg.interval_sec * 1000)) {
        try { runTriggerNow(db, trg.trigger_id, deps); } catch { /* best-effort scheduled tick */ }
      }
    }
  }, Math.max(15000, Number(deps.tickMs) || 30000));
  timer.unref();
  const dbStreamKey = getBusStreamKey(db);
  const onHubEvent = (evt) => {
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    if (evtStreamKey && dbStreamKey && evtStreamKey !== dbStreamKey) return;
    try { fireEventTriggers(db, evt, deps); } catch { /* best-effort event trigger */ }
  };
  hubBus.on('hub-event', onHubEvent);
  return { stop() { clearInterval(timer); hubBus.off('hub-event', onHubEvent); } };
}
