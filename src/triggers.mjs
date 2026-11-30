/**
 * CollabHub v2.2 — Lightweight Local Inspection & Self-Heal Trigger Engine (`automation_triggers`)
 *
 * Security invariant: ONLY strictly allowlisted built-in safe operations can run — never arbitrary shell!
 * Enforces a per-trigger cooldown floor (min 60s on scheduled runs) to prevent event/disk storms.
 */
import { createHash, randomUUID } from 'node:crypto';
import { expireStaleApprovals } from './approval-gates.mjs';
import { pruneExpiredArtifacts } from './artifacts.mjs';
import { WORKSPACE_ROOT, WORKTREE_DIR } from './config.mjs';
import { syncAllOpenConsensusRounds } from './consensus.mjs';
import { clearChannelProjectAuthDenials, getBusStreamKey, logEvent } from './db.mjs';
import { createHotBackup } from './doctor.mjs';
import { expireStaleIntentLeases } from './dual-graph.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { validateMergeQueue } from './merge-queue.mjs';
import { analyzeEvolutionOpportunities, recordImprovementItem } from './self-evolution.mjs';
import { applySelfHeal, diagnoseSystem } from './self-improve.mjs';
import { buildSkillsRulesSnapshot } from './skills-hub.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { reconcileStaleClaimsInAllRooms } from './workspace-room.mjs';

export const ALLOWED_TRIGGER_ACTIONS = new Set([
  'self_check',
  'self_heal_preview',
  'hot_backup',
  'skills_drift_check',
  'prune_artifacts',
  'reconcile_stale_claims',
  'validate_merge_queue',
  'sync_open_consensus',
  'evolve_analyze',
  'expire_stale_approvals',
  'stuck_loop_scan',
]);

const IN_FLIGHT_TRIGGERS = new Set();

function parseTriggerRow(r) {
  if (!r) return null;
  let config = {};
  try { config = JSON.parse(r.config_json || '{}'); } catch { config = {}; }
  return {
    trigger_id: r.trigger_id,
    name: r.name,
    kind: r.kind,
    action: r.action,
    interval_sec: r.interval_sec ?? null,
    event_match: r.event_match || null,
    config,
    enabled: Boolean(r.enabled),
    last_run_at: r.last_run_at || null,
    last_status: r.last_status || null,
    last_summary: r.last_summary || null,
    run_count: Number(r.run_count || 0),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function saveTrigger(db, {
  triggerId = null,
  name,
  kind = 'interval',
  action,
  intervalSec = 900,
  eventMatch = null,
  config = {},
  enabled = true,
} = {}) {
  const safeName = String(name || '').trim().slice(0, 80);
  if (!safeName) throw new Error('Trigger name is required');
  const safeAction = String(action || '').trim();
  if (!ALLOWED_TRIGGER_ACTIONS.has(safeAction)) {
    throw new Error(`Disallowed trigger action "${safeAction}". Allowed: ${[...ALLOWED_TRIGGER_ACTIONS].join(', ')}`);
  }
  const safeKind = kind === 'manual' ? 'manual' : (kind === 'event' ? 'event' : 'interval');
  const cleanMatch = eventMatch ? String(eventMatch).trim().slice(0, 64) : null;
  if (safeKind === 'event' && !cleanMatch) {
    throw new Error('event_match pattern is required for event triggers (e.g. "task.failed" or "worktree.*")');
  }
  const safeInterval = safeKind === 'interval' ? Math.max(60, Math.min(86400, Math.round(Number(intervalSec) || 900))) : null;
  const id = triggerId
    ? String(triggerId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
    : `trg_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO automation_triggers (trigger_id, name, kind, action, interval_sec, event_match, config_json, enabled, run_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(trigger_id) DO UPDATE SET
      name = excluded.name,
      kind = excluded.kind,
      action = excluded.action,
      interval_sec = excluded.interval_sec,
      event_match = excluded.event_match,
      config_json = excluded.config_json,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(id, safeName, safeKind, safeAction, safeInterval, cleanMatch, JSON.stringify(config || {}), enabled ? 1 : 0, now, now);

  logEvent(db, { eventType: 'trigger.saved', actor: 'collab-hub', payload: { trigger_id: id, action: safeAction, kind: safeKind } });
  return parseTriggerRow(db.prepare('SELECT * FROM automation_triggers WHERE trigger_id = ?').get(id));
}

export function listTriggers(db) {
  try {
    return db.prepare('SELECT * FROM automation_triggers ORDER BY updated_at DESC, trigger_id ASC').all().map(parseTriggerRow);
  } catch {
    return [];
  }
}

export function deleteTrigger(db, triggerId) {
  const res = db.prepare('DELETE FROM automation_triggers WHERE trigger_id = ?').run(String(triggerId || ''));
  if (!res.changes) throw new Error(`Trigger not found: ${triggerId}`);
  return { deleted: true, trigger_id: String(triggerId) };
}

function summaryHashOf(status, summary) {
  return createHash('sha256').update(`${status}:${String(summary || '').trim()}`).digest('hex').slice(0, 16);
}

/**
 * Scan member cooldowns that have recently expired and emit clean `cooldown.reset_ready` events
 * when deferred tasks or agents become ready for resumption.
 */
export function checkExpiredCooldowns(db, { nowIso = new Date().toISOString() } = {}) {
  const ready = [];
  if (!db) return ready;
  try {
    const nowMs = Date.parse(nowIso) || Date.now();
    const rows = db.prepare(`
      SELECT member, state, cooldown_until, cooldown_reason
      FROM member_status
      WHERE cooldown_until IS NOT NULL
    `).all();
    for (const r of rows) {
      const untilMs = Date.parse(r.cooldown_until);
      if (!Number.isFinite(untilMs) || untilMs > nowMs) continue;
      const upd = db.prepare(`
        UPDATE member_status
        SET state = CASE WHEN state = 'cooldown' THEN 'unknown' ELSE state END,
            cooldown_until = NULL,
            cooldown_reason = NULL,
            cooldown_channel = NULL,
            detail = 'Cooldown expired; ready for re-probe',
            checked_at = ?
        WHERE member = ? AND cooldown_until = ?
      `).run(nowIso, r.member, r.cooldown_until);
      if (Number(upd?.changes || 0) !== 1) continue;
      try { clearChannelProjectAuthDenials(db, r.member); } catch { /* best-effort */ }
      logEvent(db, {
        eventType: 'member.cooldown_cleared',
        actor: r.member,
        payload: { expired_at: r.cooldown_until },
      });
      logEvent(db, {
        eventType: 'cooldown.reset_ready',
        actor: r.member,
        payload: { member: r.member, previous_reason: r.cooldown_reason || null, ready_at: nowIso },
      });
      ready.push({ member: r.member, ready_at: nowIso });
    }
  } catch { /* best-effort */ }
  return ready;
}

export function runTriggerNow(db, triggerId, deps = {}) {
  const row = db.prepare('SELECT * FROM automation_triggers WHERE trigger_id = ?').get(String(triggerId || ''));
  if (!row) throw new Error(`Trigger not found: ${triggerId}`);
  if (!ALLOWED_TRIGGER_ACTIONS.has(row.action)) {
    throw new Error(`Refused unsafe trigger action: ${row.action}`);
  }
  if (IN_FLIGHT_TRIGGERS.has(row.trigger_id)) {
    return { skipped: true, reason: 'in_flight', trigger: parseTriggerRow(row), status: 'skipped', summary: 'Skipped re-entrant execution' };
  }
  IN_FLIGHT_TRIGGERS.add(row.trigger_id);
  const worktreeDir = deps.worktreeDir || WORKTREE_DIR;
  const workspaceRoot = deps.workspaceRoot || WORKSPACE_ROOT;
  const now = new Date().toISOString();
  let status = 'ok';
  let summary = '';
  let detail = {};
  let configObj = {};
  try { configObj = JSON.parse(row.config_json || '{}') || {}; } catch { configObj = {}; }
  const silentIfUnchanged = configObj.silent_if_unchanged !== undefined
    ? Boolean(configObj.silent_if_unchanged)
    : row.kind === 'interval';
  const prevSummary = row.last_summary || null;
  const prevHash = configObj.last_hash || null;

  try {
    try {
      checkExpiredCooldowns(db, { nowIso: now });
      if (row.action === 'self_check') {
        const res = diagnoseSystem(db, { worktreeDir });
        summary = `Health ${res.health_score}/100 (${res.findings.length} findings)`;
        detail = { health_score: res.health_score, findings: res.findings.length };
      } else if (row.action === 'self_heal_preview') {
        const res = applySelfHeal(db, { apply: false, worktreeDir });
        summary = res.summary;
        detail = { before_score: res.before_score, actions: res.actions_taken.length };
      } else if (row.action === 'hot_backup') {
        const res = createHotBackup(db, deps.backupDir ? { backupDir: deps.backupDir } : {});
        summary = `Backup OK (${res.size_bytes} bytes)`;
        detail = { backup_path: res.backup_path, size_bytes: res.size_bytes };
      } else if (row.action === 'skills_drift_check') {
        const snap = buildSkillsRulesSnapshot({ projectDir: workspaceRoot, workspaceRoot });
        summary = `${snap.summary.skills_total} skills | ${snap.summary.skill_drift_count} skill drift | ${snap.summary.rules_drifted} rule drift`;
        detail = snap.summary;
      } else if (row.action === 'prune_artifacts') {
        const res = pruneExpiredArtifacts(db);
        summary = `Pruned ${res.pruned} expired artifact(s)`;
        detail = res;
      } else if (row.action === 'reconcile_stale_claims') {
        const res = reconcileStaleClaimsInAllRooms(db);
        summary = `Expired ${res.expired} stale room claim(s) across ${res.rooms_updated} room(s)`;
        detail = res;
      } else if (row.action === 'validate_merge_queue') {
        const res = validateMergeQueue(db);
        const ready = res.results.filter((r) => r.status === 'ready').length;
        const conflict = res.results.filter((r) => r.status === 'conflict').length;
        summary = `Validated ${res.results.length} queued worktree(s): ${ready} ready, ${conflict} conflict`;
        detail = { total: res.results.length, ready, conflict };
      } else if (row.action === 'sync_open_consensus') {
        const res = syncAllOpenConsensusRounds(db);
        summary = `Checked ${res.checked} open consensus round(s), ingested ${res.ingested_votes} vote(s)`;
        detail = res;
      } else if (row.action === 'evolve_analyze') {
        const res = { note: 'Queued evolution analysis', ts: now };
        Promise.resolve().then(() => analyzeEvolutionOpportunities(db, { projectDir: workspaceRoot })).catch(() => {});
        summary = 'Triggered evolution telemetry analysis';
        detail = res;
      } else if (row.action === 'expire_stale_approvals') {
        const expApr = expireStaleApprovals(db, now);
        const expInt = expireStaleIntentLeases(db, now);
        summary = `Expired ${expApr.expired_count} approval(s) and ${expInt.expired_count} stale intent lease(s)`;
        detail = { approvals_expired: expApr.expired_count, intent_leases_expired: expInt.expired_count };
      } else if (row.action === 'stuck_loop_scan') {
        const stuck = detectStuckPatterns(db);
        let recorded = 0;
        for (const p of stuck.patterns) {
          if (!['critical', 'high'].includes(p.severity)) continue;
          try {
            recordImprovementItem(db, {
              source: 'stuck_detector',
              category: 'reliability',
              severity: p.severity,
              project: p.project_dir ? p.project_dir.split(/[\\/]/).pop() || '*' : '*',
              component: p.member || p.type,
              title: p.summary,
              evidenceSummary: JSON.stringify({ type: p.type, count: p.count, task_ids: p.task_ids || [] }),
              proposedFix: `Apply stuck_brake or execute recommended action: ${p.recommended_action}`,
            });
            recorded += 1;
          } catch { /* best-effort */ }
        }
        if (stuck.count > 0) {
          logEvent(db, { eventType: 'system.stuck_detected', actor: 'collab-hub', payload: { count: stuck.count, recorded, types: stuck.patterns.map((p) => p.type) } });
        }
        summary = `Stuck scan: ${stuck.count} pattern(s) (${recorded} logged to evolution backlog)`;
        detail = { count: stuck.count, critical_count: stuck.critical_count, high_count: stuck.high_count, recorded };
      }
    } catch (err) {
      status = 'error';
      summary = String(err.message || err).slice(0, 200);
    }

    const nextHash = summaryHashOf(status, summary);
    const unchanged = silentIfUnchanged && status === 'ok' && Boolean(prevHash) && nextHash === prevHash;
    const nextConfigJson = JSON.stringify({
      ...configObj,
      last_hash: nextHash,
      last_prev_summary: prevSummary || null,
    });

    db.prepare(`
      UPDATE automation_triggers
      SET last_run_at = ?, last_status = ?, last_summary = ?, config_json = ?, run_count = run_count + 1, updated_at = ?
      WHERE trigger_id = ?
    `).run(now, unchanged ? 'unchanged' : status, summary, nextConfigJson, now, row.trigger_id);

    if (!unchanged) {
      logEvent(db, {
        eventType: 'trigger.executed',
        actor: 'collab-hub',
        payload: { trigger_id: row.trigger_id, action: row.action, status, summary, prev_summary: prevSummary },
      });
    }
    return {
      trigger: parseTriggerRow(db.prepare('SELECT * FROM automation_triggers WHERE trigger_id = ?').get(row.trigger_id)),
      status: unchanged ? 'unchanged' : status,
      skipped_unchanged: unchanged,
      prev_summary: prevSummary,
      summary,
      detail,
    };
  } finally {
    IN_FLIGHT_TRIGGERS.delete(row.trigger_id);
  }
}

function eventMatchesTrigger(pattern, evType) {
  if (!pattern || !evType) return false;
  if (pattern === '*') return true;
  return pattern.endsWith('*') ? evType.startsWith(pattern.slice(0, -1)) : evType === pattern;
}

export function fireEventTriggers(db, event, deps = {}) {
  if (!event) return [];
  const evtStreamKey = event?.[DB_STREAM_KEY_SYM] || null;
  const dbStreamKey = getBusStreamKey(db);
  if (evtStreamKey && dbStreamKey && evtStreamKey !== dbStreamKey) {
    return [];
  }
  const evType = String(event.event_type || event.type || '');
  if (!evType || evType.startsWith('trigger.') || evType.startsWith('webhook.') || evType.startsWith('system.') || evType.startsWith('evolve.')) {
    return [];
  }
  const nowMs = Date.now();
  const minCooldownMs = Math.max(1000, Number(deps.eventCooldownMs ?? 60000));
  const fired = [];
  for (const trg of listTriggers(db)) {
    if (!trg.enabled || trg.kind !== 'event' || !trg.event_match) continue;
    if (!eventMatchesTrigger(trg.event_match, evType)) continue;
    if (IN_FLIGHT_TRIGGERS.has(trg.trigger_id)) continue;
    const claimIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - minCooldownMs).toISOString();
    const claimRes = db.prepare(`
      UPDATE automation_triggers
      SET last_run_at = ?, updated_at = ?
      WHERE trigger_id = ? AND enabled = 1 AND kind = 'event'
        AND (last_run_at IS NULL OR last_run_at <= ?)
    `).run(claimIso, claimIso, trg.trigger_id, cutoffIso);
    if (!claimRes.changes) continue;
    try {
      fired.push(runTriggerNow(db, trg.trigger_id, deps));
    } catch { /* best-effort */ }
  }
  return fired;
}

export function startTriggerScheduler(db, deps = {}) {
  const tickMs = Math.max(15000, Number(deps.tickMs) || 30000);
  const timer = setInterval(() => {
    const nowMs = Date.now();
    for (const trg of listTriggers(db)) {
      if (!trg.enabled || trg.kind !== 'interval' || !trg.interval_sec) continue;
      const lastMs = trg.last_run_at ? Date.parse(trg.last_run_at) : 0;
      const cooldownMs = Math.max(60000, trg.interval_sec * 1000);
      if (nowMs - lastMs >= cooldownMs) {
        try { runTriggerNow(db, trg.trigger_id, deps); } catch {}
      }
    }
  }, tickMs);
  timer.unref();
  const dbStreamKey = getBusStreamKey(db);
  const onHubEvent = (evt) => {
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    if (evtStreamKey && dbStreamKey && evtStreamKey !== dbStreamKey) return;
    try { fireEventTriggers(db, evt, deps); } catch {}
  };
  hubBus.on('hub-event', onHubEvent);
  return {
    stop() {
      clearInterval(timer);
      hubBus.off('hub-event', onHubEvent);
    },
  };
}
