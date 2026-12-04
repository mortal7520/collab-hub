import { VALID_CATEGORIES, VALID_STATUSES, listImprovementItems, parseImprovementRow, parseJsonSafe } from './evolution-read-model.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { WORKSPACE_ROOT } from './config.mjs';
import { logEvent } from './db.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';
import { normalizeTelemetryTitle } from './kernel/telemetry-title.mjs';
import { writeMemoryNote } from './memory.mjs';
import { classifyTaskIntent } from './router.mjs';
import { sanitizeLessonText, saveIncidentLesson } from './self-improve.mjs';
import { runBeads } from './toolkit.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';

/**
 * CollabHub v3.2.0 — Autonomous Self-Evolution & Upgrade Engine (`src/self-evolution.mjs`)
 *
 * Inspired by verbal reinforcement & verified patch loops (noahshinn/reflexion + SWE-agent):
 * 1. Multi-source shortcoming & error capture (`improvement_items` with SHA-256 fingerprint dedupe
 *    and strict secret redaction).
 * 2. Empirical outcome-driven router calibration (`agent_skill_calibration`) feeding real
 *    completed vs failed/stalled task outcomes back into `scoreAgentForTask` / `planDispatch`.
 * 3. Deep telemetry analyzer + automatic guardrail extraction (`incident_lessons`).
 * 4. Isolated worktree self-upgrade dispatch (`dispatch_upgrade`) -> verified test + merge-queue
 *    preflight (`verify_upgrade`) -> automatic `applied` transition on confirmed merge.
 */
export { listImprovementItems, getSkillCalibrationMap, getEvolutionSummary } from './evolution-read-model.mjs';

const VALID_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);

function legacyItemFingerprint({ source, category, component, title }) {
  const key = [
    String(source || 'manual').trim().toLowerCase(),
    String(category || 'reliability').trim().toLowerCase(),
    String(component || '*').trim().toLowerCase().slice(0, 64),
    String(title || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 140),
  ].join('|');
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function itemFingerprint({ source, category, component, title }) {
  ensureKernelPacksBooted();
  const catKey = `${String(source || 'manual').trim().toLowerCase()}:${String(category || 'reliability').trim().toLowerCase()}`;
  const compKey = String(component || '*').trim().toLowerCase().slice(0, 64);
  const norm = callCapabilitySync(
    'temporal-memory:normalize-fingerprint',
    { category: catKey, project: '*', component: compKey, title: String(title || '') },
    {
      fallback: () => ({
        fingerprint: createHash('sha256')
          .update(`${catKey}|*|${compKey}|${normalizeTelemetryTitle(title).slice(0, 140)}`, 'utf8')
          .digest('hex')
          .slice(0, 24),
      }),
    },
  );
  return norm.fingerprint;
}

/**
 * Record or increment a deduplicated shortcoming, friction point, or error in `improvement_items`.
 */
export function recordImprovementItem(db, {
  source = 'manual',
  category = 'reliability',
  severity = 'medium',
  project = '*',
  component = '*',
  title,
  evidenceSummary = '',
  rootCause = '',
  proposedFix = '',
} = {}) {
  const cleanTitle = sanitizeLessonText(title, 180);
  if (!cleanTitle) throw new Error('Improvement item title is required');
  const cleanSource = sanitizeLessonText(source || 'manual', 40).toLowerCase() || 'manual';
  const cleanCat = VALID_CATEGORIES.has(String(category || '').toLowerCase())
    ? String(category).toLowerCase()
    : 'reliability';
  const cleanSev = VALID_SEVERITIES.has(String(severity || '').toLowerCase())
    ? String(severity).toLowerCase()
    : 'medium';
  const cleanProj = sanitizeLessonText(project || '*', 64) || '*';
  const cleanComp = sanitizeLessonText(component || '*', 64) || '*';
  const cleanEv = sanitizeLessonText(evidenceSummary || '', 500);
  const cleanRoot = sanitizeLessonText(rootCause || '', 320);
  const cleanFix = sanitizeLessonText(proposedFix || '', 400);
  const fp = itemFingerprint({ source: cleanSource, category: cleanCat, component: cleanComp, title: cleanTitle });
  const legacyFp = legacyItemFingerprint({ source: cleanSource, category: cleanCat, component: cleanComp, title: cleanTitle });
  const now = new Date().toISOString();

  const inOuterTx = Boolean(db.isTransaction);
  const spName = `sp_evo_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  if (inOuterTx) db.exec(`SAVEPOINT ${spName};`);
  else db.exec('BEGIN IMMEDIATE;');

  let finalRow = null;
  let insertedItemId = null;
  try {
    const canonExisting = db.prepare('SELECT * FROM improvement_items WHERE fingerprint = ?').get(fp);
    const legExisting = !canonExisting && legacyFp !== fp
      ? db.prepare('SELECT * FROM improvement_items WHERE fingerprint = ?').get(legacyFp)
      : null;
    let existing = canonExisting || legExisting;
    if (!existing || existing.status === 'applied') {
      const normTargetComp = cleanComp.trim().toLowerCase();
      const candidates = db.prepare(
        "SELECT * FROM improvement_items WHERE LOWER(source) = LOWER(?) AND LOWER(category) = LOWER(?) AND status NOT IN ('applied', 'dismissed') ORDER BY created_at ASC",
      ).all(cleanSource, cleanCat).filter((r) => String(r.component || '*').trim().toLowerCase() === normTargetComp);
      const adopted = candidates.find((row) => {
        const rawT = String(row.title || '').replace(/^\[Regression\]\s*/i, '');
        return itemFingerprint({ source: cleanSource, category: cleanCat, component: cleanComp, title: rawT }) === fp;
      });
      if (adopted) {
        if (existing?.status === 'applied' && existing.fingerprint === fp) {
          const archivedFp = `${existing.fingerprint}_hist_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`;
          db.prepare('UPDATE improvement_items SET fingerprint = ?, updated_at = ? WHERE item_id = ?').run(archivedFp, now, existing.item_id);
        }
        existing = adopted;
      }
    }

    if (existing && existing.status !== 'applied') {
      const nextStatus = existing.status === 'dismissed' && cleanSource === 'manual' ? 'open' : existing.status;
      const nextFp = existing.fingerprint !== fp ? fp : existing.fingerprint;
      db.prepare(`
        UPDATE improvement_items
        SET fingerprint = ?,
            occurrences = occurrences + 1,
            severity = CASE WHEN ? IN ('critical','high') AND severity IN ('medium','low') THEN ? ELSE severity END,
            evidence_summary = CASE WHEN ? != '' THEN ? ELSE evidence_summary END,
            root_cause = CASE WHEN ? != '' THEN ? ELSE root_cause END,
            proposed_fix = CASE WHEN ? != '' THEN ? ELSE proposed_fix END,
            status = ?,
            updated_at = ?
        WHERE item_id = ?
      `).run(nextFp, cleanSev, cleanSev, cleanEv, cleanEv, cleanRoot, cleanRoot, cleanFix, cleanFix, nextStatus, now, existing.item_id);
      finalRow = parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(existing.item_id));
    } else {
      if (existing?.status === 'applied') {
        const archivedFp = `${existing.fingerprint}_hist_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`;
        db.prepare('UPDATE improvement_items SET fingerprint = ?, updated_at = ? WHERE item_id = ?').run(archivedFp, now, existing.item_id);
      }
      const itemId = `imp_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
      db.prepare(`
        INSERT INTO improvement_items (
          item_id, fingerprint, source, category, severity, project, component,
          title, evidence_summary, root_cause, proposed_fix, occurrences, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', ?, ?)
      `).run(
        itemId, fp, cleanSource, cleanCat, cleanSev, cleanProj, cleanComp,
        existing?.status === 'applied' ? `[Regression] ${cleanTitle}`.slice(0, 180) : cleanTitle,
        cleanEv, cleanRoot, cleanFix, now, now,
      );
      insertedItemId = itemId;
      finalRow = parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(itemId));
    }

    if (inOuterTx) db.exec(`RELEASE SAVEPOINT ${spName};`);
    else db.exec('COMMIT;');
  } catch (err) {
    try {
      if (inOuterTx) db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
      else db.exec('ROLLBACK;');
    } catch (rbErr) { void rbErr; }
    throw err;
  }

  if (insertedItemId) {
    logEvent(db, {
      eventType: 'evolve.recorded',
      actor: 'collab-hub',
      payload: { item_id: insertedItemId, source: cleanSource, category: cleanCat, severity: cleanSev, component: cleanComp },
    });
  }
  return finalRow;
}

export function resolveImprovementItem(db, { itemId, status = 'applied', note = '' } = {}) {
  const id = String(itemId || '').trim();
  if (!id) throw new Error('item_id is required');
  const safeStatus = VALID_STATUSES.has(String(status || '')) ? String(status) : 'applied';
  const existing = db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(id);
  if (!existing) throw new Error(`Improvement item not found: ${id}`);
  const now = new Date().toISOString();
  const cleanNote = sanitizeLessonText(note || '', 300);
  const nextEv = cleanNote
    ? `${existing.evidence_summary ? `${existing.evidence_summary} | ` : ''}Resolution: ${cleanNote}`.slice(0, 500)
    : existing.evidence_summary;
  db.prepare(`
    UPDATE improvement_items
    SET status = ?, evidence_summary = ?, updated_at = ?
    WHERE item_id = ?
  `).run(safeStatus, nextEv, now, id);
  logEvent(db, {
    eventType: 'evolve.resolved',
    actor: 'collab-hub',
    payload: { item_id: id, status: safeStatus },
  });
  return parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(id));
}

/**
 * Compute empirical outcome-driven routing calibration across (member, task_category)
 * using Bayesian smoothing over real terminal tasks (`completed`, `failed`, `stalled`).
 */
export function computeAndSaveSkillCalibration(db, { days = 30 } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, Math.min(365, Number(days) || 30)) * 86400 * 1000).toISOString();
  const rows = db.prepare(`
    SELECT member, role, title, prompt, state
    FROM tasks
    WHERE created_at >= ? AND state IN ('completed', 'failed', 'stalled')
  `).all(cutoff);

  const buckets = new Map();
  for (const r of rows) {
    const cls = classifyTaskIntent({ prompt: r.prompt || '', title: r.title || '', role: r.role || 'researcher' });
    const key = `${r.member}::${cls.category}`;
    let b = buckets.get(key);
    if (!b) {
      b = { member: r.member, category: cls.category, attempts: 0, completed: 0, failed: 0 };
      buckets.set(key, b);
    }
    b.attempts += 1;
    if (r.state === 'completed') b.completed += 1;
    else b.failed += 1;
  }

  const now = new Date().toISOString();
  const saved = [];
  const upsert = db.prepare(`
    INSERT INTO agent_skill_calibration (member, category, attempts, completed, failed, delta, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(member, category) DO UPDATE SET
      attempts = excluded.attempts,
      completed = excluded.completed,
      failed = excluded.failed,
      delta = excluded.delta,
      updated_at = excluded.updated_at
  `);

  for (const b of buckets.values()) {
    const sr = (b.completed + 1) / (b.attempts + 2);
    const delta = b.attempts >= 2
      ? Math.max(-12, Math.min(12, Math.round((sr - 0.72) * 30)))
      : 0;
    upsert.run(b.member, b.category, b.attempts, b.completed, b.failed, delta, now);
    saved.push({ ...b, smoothed_rate: Math.round(sr * 1000) / 1000, delta });
  }
  saved.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || b.attempts - a.attempts);
  return saved;
}

/**
 * Mine runtime telemetry, MCP error counters, unverified worktrees, un-synced consensus
 * rounds, and unattached multi-task projects to discover concrete improvement opportunities.
 */
export async function analyzeEvolutionOpportunities(db, { syncBeads = false, projectDir = WORKSPACE_ROOT } = {}) {
  const discovered = [];

  // 1. Recurring task failures (14d window)
  const since14d = new Date(Date.now() - 14 * 86400 * 1000).toISOString();
  const failRows = db.prepare(`
    SELECT member, channel, COALESCE(error_code, state) AS code, COUNT(*) AS cnt, MAX(error_message) AS sample_err
    FROM tasks
    WHERE created_at >= ? AND state IN ('failed', 'stalled') AND state != 'cancelled'
    GROUP BY member, channel, COALESCE(error_code, state)
    HAVING COUNT(*) >= 2
    ORDER BY cnt DESC
    LIMIT 10
  `).all(since14d);
  for (const f of failRows) {
    discovered.push(recordImprovementItem(db, {
      source: 'telemetry_analyzer',
      category: 'reliability',
      severity: f.cnt >= 4 ? 'high' : 'medium',
      component: `${f.member}/${f.channel}`,
      title: `Recurring ${f.code} on ${f.member} [${f.channel}] (${f.cnt}x)`,
      evidenceSummary: f.sample_err || `${f.cnt} failed/stalled runs in last 14 days`,
      rootCause: `Channel ${f.channel} encountered repeated ${f.code} failures`,
      proposedFix: `Calibrate routing penalty for ${f.member} and add a preventive guardrail or fallback.`,
    }));
  }

  // 2. MCP clients with recorded tool errors
  const mcpErrs = db.prepare(`
    SELECT client_id, client_name, mcp_errors, mcp_calls, last_tool
    FROM client_usage_telemetry
    WHERE mcp_errors > 0
    ORDER BY mcp_errors DESC
    LIMIT 6
  `).all();
  for (const c of mcpErrs) {
    discovered.push(recordImprovementItem(db, {
      source: 'telemetry_analyzer',
      category: 'tool_ux',
      severity: c.mcp_errors >= 3 ? 'high' : 'low',
      component: c.last_tool || c.client_id,
      title: `MCP client ${c.client_name} hit ${c.mcp_errors} tool error(s)`,
      evidenceSummary: `mcp_errors=${c.mcp_errors}/${c.mcp_calls}, last_tool=${c.last_tool || 'unknown'}`,
      rootCause: `Tool validation or runtime prerequisites failed during ${c.last_tool || 'MCP call'}`,
      proposedFix: 'Tighten schema hints or preflight validation on the failing MCP tool.',
    }));
  }

  // 3. Active worktrees never verified by collab_worktree_verify
  const unverifiedWts = db.prepare(`
    SELECT task_id, member, branch_name
    FROM worktrees
    WHERE state = 'active' AND (verify_status IS NULL OR verify_status = '')
    LIMIT 8
  `).all();
  if (unverifiedWts.length > 0) {
    discovered.push(recordImprovementItem(db, {
      source: 'telemetry_analyzer',
      category: 'testing',
      severity: 'medium',
      component: 'worktree',
      title: `${unverifiedWts.length} active worktree(s) lack automated test verification`,
      evidenceSummary: unverifiedWts.map((w) => `${w.task_id}(${w.branch_name})`).join(', '),
      rootCause: 'Worktrees created without closing the verify_worktree -> merge_queue gate',
      proposedFix: 'Run collab_worktree_verify and enqueue ready branches into collab_merge_queue.',
    }));
  }

  // 4. Open consensus rounds with completed batch tasks not yet synced
  const openRounds = db.prepare("SELECT round_id, topic, synced_task_ids_json FROM consensus_rounds WHERE status = 'open'").all();
  for (const r of openRounds) {
    const synced = new Set(parseJsonSafe(r.synced_task_ids_json, []));
    const completed = db.prepare("SELECT task_id FROM tasks WHERE batch_id = ? AND state = 'completed'").all(r.round_id);
    const unsynced = completed.filter((t) => !synced.has(t.task_id));
    if (unsynced.length > 0) {
      discovered.push(recordImprovementItem(db, {
        source: 'telemetry_analyzer',
        category: 'workflow_gap',
        severity: 'medium',
        component: 'consensus',
        title: `Consensus round ${r.round_id} has ${unsynced.length} un-synced task reply(s)`,
        evidenceSummary: `Topic: ${r.topic}`,
        rootCause: 'Completed consensus tasks were not ingested into consensus_rounds',
        proposedFix: `Run collab_consensus action=sync round_id=${r.round_id}`,
      }));
    }
  }

  // 5. Projects with >= 3 tasks but no Shared Room
  const projCounts = db.prepare(`
    SELECT project_dir, COUNT(*) AS cnt
    FROM tasks
    GROUP BY project_dir
    HAVING COUNT(*) >= 3
    ORDER BY cnt DESC
    LIMIT 6
  `).all();
  const roomDirs = new Set(db.prepare('SELECT LOWER(room_dir) AS d FROM collab_rooms').all().map((r) => r.d.replaceAll('\\', '/')));
  for (const p of projCounts) {
    const norm = String(p.project_dir || '').toLowerCase().replaceAll('\\', '/');
    if (norm && !roomDirs.has(norm)) {
      discovered.push(recordImprovementItem(db, {
        source: 'telemetry_analyzer',
        category: 'workflow_gap',
        severity: 'low',
        project: p.project_dir.split(/[\\/]/).filter(Boolean).pop() || '*',
        component: 'workspace-room',
        title: `Active project (${p.cnt} tasks) has no Living Shared Room attached`,
        evidenceSummary: `project_dir=${p.project_dir}`,
        rootCause: 'Multi-agent tasks ran without shared CLAIMS.md / ROOM-LOG.md coordination',
        proposedFix: 'Attach a Shared Room via collab_room create(project_dir=..., write_agent_pointers=false).',
      }));
    }
  }

  let beadsSynced = [];
  if (syncBeads) {
    for (const item of discovered.filter((d) => ['critical', 'high'].includes(d.severity)).slice(0, 3)) {
      try {
        const res = await runBeads({ projectDir, action: 'create', title: `[CollabHub Evolve] ${item.title}` });
        if (res?.ok) beadsSynced.push(item.item_id);
      } catch { /* bd optional */ }
    }
  }

  const all = listImprovementItems(db, { limit: 60 });
  return {
    analyzed_at: new Date().toISOString(),
    discovered_or_updated: discovered.length,
    beads_synced: beadsSynced,
    items: all,
  };
}

/**
 * Self-tune CollabHub: calibrate empirical per-category routing weights from historical outcomes
 * AND convert recurring shortcomings/errors into active `incident_lessons` guardrails.
 */
export function applyEvolutionTuning(db, { days = 30 } = {}) {
  const calibrations = computeAndSaveSkillCalibration(db, { days });
  const openItems = listImprovementItems(db, { status: 'open', limit: 60 });
  let lessonsCreated = 0;
  let itemsTuned = 0;

  for (const item of openItems) {
    if (item.occurrences < 2 && !['critical', 'high'].includes(item.severity)) continue;
    if (!['task_failure', 'mcp_tool_error', 'telemetry_analyzer', 'routing_friction'].includes(item.source)) continue;
    try {
      const memGuess = item.component.split('/')[0] || '*';
      const lesson = saveIncidentLesson(db, {
        project: item.project || '*',
        member: memGuess.length <= 24 ? memGuess : '*',
        role: '*',
        errorCode: item.source.toUpperCase(),
        pattern: item.title,
        guardrail: item.proposed_fix || item.root_cause || `Prevent recurrence of: ${item.title}`,
        autoLearned: true,
        active: true,
      });
      lessonsCreated += 1;
      const shouldMarkTuned = item.category === 'reliability' && item.source === 'telemetry_analyzer';
      db.prepare(`
        UPDATE improvement_items
        SET linked_lesson_id = ?,
            status = CASE WHEN ? = 1 THEN 'tuned' ELSE status END,
            updated_at = ?
        WHERE item_id = ?
      `).run(lesson.id, shouldMarkTuned ? 1 : 0, new Date().toISOString(), item.item_id);
      if (shouldMarkTuned) itemsTuned += 1;
    } catch { /* best-effort */ }
  }

  logEvent(db, {
    eventType: 'evolve.tuned',
    actor: 'collab-hub',
    payload: { calibrated_pairs: calibrations.length, lessons_created: lessonsCreated, items_tuned: itemsTuned },
  });

  return {
    tuned_at: new Date().toISOString(),
    calibrated_pairs: calibrations.length,
    calibrations: calibrations.slice(0, 15),
    lessons_created: lessonsCreated,
    items_tuned: itemsTuned,
  };
}

export { dispatchUpgradeTask, verifyUpgradeTask } from './evolution-upgrade.mjs';

/**
 * Atomically mark any non-applied `improvement_items` bound to a merged worktree as `applied`
 * inside the caller's SQLite transaction (no nested-transaction memory/room writes).
 */
export function markUpgradesAppliedForWorktreeTx(db, worktreeTaskId) {
  const safeWt = String(worktreeTaskId || '').trim();
  if (!safeWt) return [];
  const rows = db.prepare("SELECT * FROM improvement_items WHERE linked_worktree_id = ? AND status != 'applied'").all(safeWt);
  if (!rows.length) return [];

  const now = new Date().toISOString();
  const updated = [];
  for (const r of rows) {
    const afterPrev = parseJsonSafe(r.after_metric_json, {}) || {};
    afterPrev.merged_at = now;
    db.prepare(`
      UPDATE improvement_items
      SET status = 'applied', after_metric_json = ?, updated_at = ?
      WHERE item_id = ?
    `).run(JSON.stringify(afterPrev), now, r.item_id);
    updated.push(parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(r.item_id)));
    logEvent(db, {
      eventType: 'evolve.applied',
      actor: 'collab-hub',
      payload: { item_id: r.item_id, worktree_id: safeWt },
    });
  }
  return updated;
}

/**
 * Best-effort Shared Memory & Room Log side-effects for applied upgrades AFTER TX commit
 * (`writeMemoryNote` opens its own transaction so it must never run inside an outer BEGIN).
 */
export function exportAppliedUpgradeSideEffects(db, updatedItems, worktreeTaskId, { repoDir = null } = {}) {
  const safeWt = String(worktreeTaskId || '').trim();
  if (!safeWt || !Array.isArray(updatedItems) || updatedItems.length === 0) return;
  for (const r of updatedItems) {
    try {
      writeMemoryNote(db, {
        project: r.project && r.project !== '*' ? r.project : 'collab-hub-evolution',
        slug: `evolve-${r.item_id}`,
        title: `Self-Upgrade Applied: ${String(r.title || '').slice(0, 60)}`,
        author: 'collab-hub',
        tags: ['evolution', r.category, safeWt],
        content: `Applied upgrade \`${r.item_id}\` from worktree \`${safeWt}\`.\n\n- **Source**: ${r.source}\n- **Root Cause**: ${r.root_cause || 'N/A'}\n- **Fix**: ${r.proposed_fix || 'Verified & merged'}`,
      });
    } catch { /* best-effort memory */ }
    if (repoDir && fs.existsSync(repoDir)) {
      tryLogProjectRoom(db, repoDir, {
        actor: 'collab-hub',
        kind: 'evolve',
        message: `Applied self-upgrade ${r.item_id} (${String(r.title || '').slice(0, 80)}) via worktree ${safeWt}`,
      });
    }
  }
}

/**
 * Automatically transition any `improvement_items` bound to a merged worktree into `applied`
 * and persist an audit trail note in Shared Memory + Room Log.
 */
export function markUpgradesAppliedForWorktree(db, worktreeTaskId, { repoDir = null } = {}) {
  const updated = markUpgradesAppliedForWorktreeTx(db, worktreeTaskId);
  exportAppliedUpgradeSideEffects(db, updated, worktreeTaskId, { repoDir });
  return updated;
}

const SELF_EVOLUTION_BRIDGE_REGISTRAR = (register) => {
  register('self-evolution:record-item', ({ db, ...opts } = {}) => (
    db ? recordImprovementItem(db, opts) : null
  ), { privileged: true });
  register('self-evolution:mark-worktree-applied', ({ db, taskId } = {}) => (
    db && taskId ? markUpgradesAppliedForWorktreeTx(db, taskId) : []
  ), { privileged: true });
  register('self-evolution:export-side-effects', ({ db, upgrades = [], taskId, opts = {} } = {}) => {
    if (db && taskId) exportAppliedUpgradeSideEffects(db, upgrades, taskId, opts);
    return true;
  }, { privileged: true });
};
// Manifest-owned. Importing this service never activates its privileged handlers.
export function registerKernelBridge(register) {
  if (register) return register('self-evolution', SELF_EVOLUTION_BRIDGE_REGISTRAR);
  // Older callers can request registration directly. The effective manifest still decides activation.
  ensureKernelPacksBooted();
}
