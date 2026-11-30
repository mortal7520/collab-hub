/**
 * CollabHub v3.2.0 — OpenHands-Inspired Stuck-Loop Detector (`src/stuck-detector.mjs`)
 *
 * Scans recent task telemetry, task logs, and Dual-Graph intent claim history to detect
 * unproductive autonomous agent loops before token budgets or repo state degrade:
 *  1. `repeated_error_loop`: >=3 failed/stalled/uncertain tasks for the same member + error signature.
 *  2. `thrashing_loop`: >=2 non-completed repeats of the same task payload/title with 0 completions.
 *  3. `intent_churn`: an uncompleted Exploration Graph intent claimed >=3 times or failing >=2 linked tasks.
 *  4. `silent_stall`: an active `running`/`dispatching` task with no task_logs or updates past `stallMinutes`.
 *
 * Strictly zero external dependencies; imports only `./db.mjs` to guarantee zero ESM circular dependencies.
 */
import path from 'node:path';

export const STUCK_PATTERN_TYPES = Object.freeze([
  'repeated_error_loop',
  'thrashing_loop',
  'intent_churn',
  'silent_stall',
]);

function normalizeErrSig(task) {
  const code = String(task.error_code || '').trim();
  if (code) return code;
  const msg = String(task.error_message || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return msg || 'unknown_error';
}

function normalizeProjectKey(raw) {
  const norm = String(raw || '').normalize('NFC').trim().replaceAll('\\', '/');
  if (!norm) return '';
  const trimmed = norm.length > 1 ? norm.replace(/\/+$/, '') : norm;
  return (trimmed || norm).toLowerCase();
}

function parseProjectFilter(project) {
  if (project === null || project === undefined) return null;
  const norm = normalizeProjectKey(project);
  if (!norm) return null;
  const isPath = norm.includes('/') || /^[a-z]:$/i.test(norm);
  const base = isPath ? path.posix.basename(norm) : norm;
  return { norm, isPath, base };
}

function matchesTaskProjectDir(projectDir, filter) {
  if (!filter) return true;
  const dirNorm = normalizeProjectKey(projectDir);
  if (!dirNorm) return false;
  if (filter.isPath) return dirNorm === filter.norm;
  return dirNorm === filter.norm || path.posix.basename(dirNorm) === filter.norm;
}

function matchesExplorationProject(expProject, filter) {
  if (!filter) return true;
  const pNorm = normalizeProjectKey(expProject);
  if (!pNorm) return false;
  if (filter.isPath) {
    return pNorm.includes('/') || /^[a-z]:$/i.test(pNorm) ? pNorm === filter.norm : pNorm === filter.base;
  }
  return pNorm === filter.norm || path.posix.basename(pNorm) === filter.norm;
}

function queryByMatchedValues(db, {
  distinctSql,
  distinctParams = [],
  matchFn,
  buildSelectSql,
  baseParams = [],
  sortCompare = null,
  limit = 400,
}) {
  const rawVals = db.prepare(distinctSql).all(...distinctParams).map((r) => r.val);
  const matchedVals = [...new Set(rawVals.filter((v) => v !== null && v !== undefined && matchFn(v)))];
  if (matchedVals.length === 0) return [];
  const results = [];
  const CHUNK_SIZE = 400;
  for (let i = 0; i < matchedVals.length; i += CHUNK_SIZE) {
    const chunk = matchedVals.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    results.push(...db.prepare(buildSelectSql(placeholders)).all(...baseParams, ...chunk));
  }
  if (matchedVals.length > CHUNK_SIZE && typeof sortCompare === 'function') {
    results.sort(sortCompare);
  }
  return results.slice(0, limit);
}

export function detectStuckPatterns(db, {
  windowMinutes = 120,
  project = null,
  batchId = null,
  missionId = null,
  stallMinutes = 15,
} = {}) {
  const winMin = Math.max(5, Math.min(24 * 60, Number(windowMinutes) || 120));
  const stallMin = Math.max(1, Math.min(24 * 60, Number(stallMinutes) || 15));
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - winMin * 60 * 1000).toISOString();
  const stallCutoffIso = new Date(nowMs - stallMin * 60 * 1000).toISOString();

  const projFilter = parseProjectFilter(project);
  const batchCond = batchId ? ' AND batch_id = ?' : '';
  const recentParams = [cutoffIso, ...(batchId ? [String(batchId)] : [])];
  const allRecent = projFilter
    ? queryByMatchedValues(db, {
      distinctSql: `SELECT DISTINCT project_dir AS val FROM tasks WHERE updated_at >= ?${batchCond}`,
      distinctParams: recentParams,
      matchFn: (val) => matchesTaskProjectDir(val, projFilter),
      buildSelectSql: (placeholders) => `
        SELECT task_id, batch_id, project_dir, member, role, title, state, payload_sha256, error_code, error_message, meta_json, created_at, updated_at
        FROM tasks
        WHERE updated_at >= ?${batchCond} AND project_dir IN (${placeholders})
        ORDER BY updated_at DESC
        LIMIT 400
      `,
      baseParams: recentParams,
      sortCompare: (a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0),
      limit: 400,
    })
    : db.prepare(`
      SELECT task_id, batch_id, project_dir, member, role, title, state, payload_sha256, error_code, error_message, meta_json, created_at, updated_at
      FROM tasks
      WHERE updated_at >= ?${batchCond}
      ORDER BY updated_at DESC
      LIMIT 400
    `).all(...recentParams);

  const tasks = allRecent.filter((t) => {
    if (batchId && t.batch_id !== batchId) return false;
    if (projFilter && !matchesTaskProjectDir(t.project_dir, projFilter)) return false;
    return true;
  });

  const patterns = [];

  // 1. Repeated error loop: same (member, error signature) failing >= 3 times
  const errGroups = new Map();
  for (const t of tasks) {
    if (!['failed', 'stalled', 'uncertain'].includes(t.state)) continue;
    const sig = normalizeErrSig(t);
    const key = `${t.member}::${sig}`;
    if (!errGroups.has(key)) errGroups.set(key, { member: t.member, signature: sig, project_dir: t.project_dir, task_ids: [] });
    errGroups.get(key).task_ids.push(t.task_id);
  }
  for (const grp of errGroups.values()) {
    if (grp.task_ids.length >= 3) {
      patterns.push({
        type: 'repeated_error_loop',
        severity: grp.task_ids.length >= 5 ? 'critical' : 'high',
        member: grp.member,
        signature: grp.signature,
        count: grp.task_ids.length,
        task_ids: grp.task_ids.slice(0, 10),
        project_dir: grp.project_dir,
        recommended_action: 'cooldown_member_or_switch_lane',
        summary: `Agent "${grp.member}" repeated "${grp.signature}" ${grp.task_ids.length}x in ${winMin}m`,
      });
    }
  }

  // 2. Thrashing loop: same (project_dir, payload_sha256 || title) repeating non-completed >= 2 with 0 successes
  const thrashGroups = new Map();
  for (const t of tasks) {
    const sig = t.payload_sha256 || t.title || t.task_id;
    const key = `${normalizeProjectKey(t.project_dir)}::${sig}`;
    if (!thrashGroups.has(key)) {
      thrashGroups.set(key, {
        signature: t.title || sig,
        project_dir: t.project_dir,
        completed: 0,
        nonCompletedIds: [],
        lastMember: t.member,
      });
    }
    const g = thrashGroups.get(key);
    if (t.state === 'completed') g.completed += 1;
    else if (['failed', 'stalled', 'uncertain', 'rerouted'].includes(t.state)) {
      g.nonCompletedIds.push(t.task_id);
      g.lastMember = t.member;
    }
  }
  for (const grp of thrashGroups.values()) {
    if (grp.completed === 0 && grp.nonCompletedIds.length >= 2) {
      patterns.push({
        type: 'thrashing_loop',
        severity: grp.nonCompletedIds.length >= 4 ? 'critical' : 'high',
        member: grp.lastMember,
        signature: String(grp.signature).slice(0, 120),
        count: grp.nonCompletedIds.length,
        task_ids: grp.nonCompletedIds.slice(0, 10),
        project_dir: grp.project_dir,
        recommended_action: 'escalate_approval_or_change_strategy',
        summary: `Task "${String(grp.signature).slice(0, 60)}" thrashed ${grp.nonCompletedIds.length}x without completion`,
      });
    }
  }

  // 3. Intent churn: uncompleted exploration intents repeatedly claimed or failing linked tasks
  try {
    const expConds = ["kind = 'intent'", "status NOT IN ('completed', 'cancelled')"];
    const expParams = [];
    if (missionId) { expConds.push('mission_id = ?'); expParams.push(String(missionId)); }
    const expWhere = expConds.join(' AND ');
    let openIntents = [];
    if (projFilter && projFilter.isPath) {
      const distinctProjs = db.prepare(`SELECT DISTINCT project AS val FROM exploration_nodes WHERE ${expWhere}`)
        .all(...expParams)
        .map((r) => r.val);
      const matchedProjVals = [...new Set(
        distinctProjs.filter((v) => v !== null && v !== undefined && matchesExplorationProject(v, projFilter)),
      )];
      if (matchedProjVals.length > 0) {
        const useSqlIn = matchedProjVals.length <= 400;
        const projPh = useSqlIn ? matchedProjVals.map(() => '?').join(', ') : '';
        const matchedProjSet = useSqlIn ? null : new Set(matchedProjVals);
        const PAGE_SIZE = 500;
        let hasCursor = false;
        let cursorUpdatedAt = '';
        let cursorNodeId = '';

        while (openIntents.length < 100) {
          const cursorSql = hasCursor ? ' AND (updated_at < ? OR (updated_at = ? AND node_id > ?))' : '';
          const cursorArgs = hasCursor ? [cursorUpdatedAt, cursorUpdatedAt, cursorNodeId] : [];
          const pageRows = useSqlIn
            ? db.prepare(`
              SELECT node_id, mission_id, project, title, owner_agent, linked_task_id, meta_json, updated_at
              FROM exploration_nodes
              WHERE ${expWhere} AND project IN (${projPh})${cursorSql}
              ORDER BY updated_at DESC, node_id ASC
              LIMIT ${PAGE_SIZE}
            `).all(...expParams, ...matchedProjVals, ...cursorArgs)
            : db.prepare(`
              SELECT node_id, mission_id, project, title, owner_agent, linked_task_id, meta_json, updated_at
              FROM exploration_nodes
              WHERE ${expWhere}${cursorSql}
              ORDER BY updated_at DESC, node_id ASC
              LIMIT ${PAGE_SIZE}
            `).all(...expParams, ...cursorArgs);

          if (pageRows.length === 0) break;
          const lastRow = pageRows[pageRows.length - 1];
          cursorUpdatedAt = String(lastRow.updated_at || '');
          cursorNodeId = String(lastRow.node_id || '');
          hasCursor = true;

          const candidatePage = matchedProjSet
            ? pageRows.filter((row) => matchedProjSet.has(row.project))
            : pageRows;

          if (candidatePage.length > 0) {
            const intentDirsByNodeId = new Map();
            const addIntentDir = (nodeId, rawDir) => {
              const norm = normalizeProjectKey(rawDir);
              if (!norm || !nodeId) return;
              let set = intentDirsByNodeId.get(nodeId);
              if (!set) {
                set = new Set();
                intentDirsByNodeId.set(nodeId, set);
              }
              set.add(norm);
            };

            const linkedTaskIds = [];
            const candidateNodeIds = [];
            for (const intent of candidatePage) {
              candidateNodeIds.push(intent.node_id);
              const pNorm = normalizeProjectKey(intent.project);
              if (pNorm && (pNorm.includes('/') || /^[a-z]:$/i.test(pNorm))) {
                addIntentDir(intent.node_id, pNorm);
              }
              if (intent.meta_json) {
                try {
                  const meta = JSON.parse(intent.meta_json);
                  if (typeof meta?.project_dir === 'string' && meta.project_dir.trim()) {
                    addIntentDir(intent.node_id, meta.project_dir);
                  }
                } catch { /* ignore */ }
              }
              if (intent.linked_task_id) linkedTaskIds.push(String(intent.linked_task_id));
            }

            const uniqueLinkedIds = [...new Set(linkedTaskIds)];
            if (uniqueLinkedIds.length > 0) {
              const dirByTaskId = new Map();
              for (let i = 0; i < uniqueLinkedIds.length; i += 400) {
                const chunk = uniqueLinkedIds.slice(i, i + 400);
                const ph = chunk.map(() => '?').join(', ');
                const taskRows = db.prepare(`SELECT task_id, project_dir FROM tasks WHERE task_id IN (${ph})`).all(...chunk);
                for (const tr of taskRows) {
                  if (tr?.task_id && tr?.project_dir) dirByTaskId.set(String(tr.task_id), tr.project_dir);
                }
              }
              for (const intent of candidatePage) {
                if (intent.linked_task_id && dirByTaskId.has(String(intent.linked_task_id))) {
                  addIntentDir(intent.node_id, dirByTaskId.get(String(intent.linked_task_id)));
                }
              }
            }

            const uniqueNodeIds = [...new Set(candidateNodeIds.filter(Boolean))];
            for (let i = 0; i < uniqueNodeIds.length; i += 400) {
              const chunk = uniqueNodeIds.slice(i, i + 400);
              const ph = chunk.map(() => '?').join(', ');
              const metaTaskRows = db.prepare(`
                SELECT CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.intent_id') END AS intent_id, project_dir
                FROM tasks
                WHERE meta_json IS NOT NULL
                  AND CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.intent_id') END IN (${ph})
              `).all(...chunk);
              for (const mt of metaTaskRows) {
                if (mt?.intent_id && mt?.project_dir) {
                  addIntentDir(String(mt.intent_id), mt.project_dir);
                }
              }
            }

            for (const intent of candidatePage) {
              const dirs = intentDirsByNodeId.get(intent.node_id);
              const matches = dirs && dirs.size > 0
                ? dirs.has(projFilter.norm)
                : matchesExplorationProject(intent.project, projFilter);
              if (matches) {
                openIntents.push(intent);
                if (openIntents.length >= 100) break;
              }
            }
          }

          if (pageRows.length < PAGE_SIZE) break;
        }
      }
    } else if (projFilter) {
      openIntents = queryByMatchedValues(db, {
        distinctSql: `SELECT DISTINCT project AS val FROM exploration_nodes WHERE ${expWhere}`,
        distinctParams: expParams,
        matchFn: (val) => matchesExplorationProject(val, projFilter),
        buildSelectSql: (placeholders) => `
          SELECT node_id, mission_id, project, title, owner_agent, linked_task_id, meta_json, updated_at
          FROM exploration_nodes
          WHERE ${expWhere} AND project IN (${placeholders})
          ORDER BY updated_at DESC
          LIMIT 100
        `,
        baseParams: expParams,
        sortCompare: (a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0),
        limit: 100,
      });
    } else {
      openIntents = db.prepare(`
        SELECT node_id, mission_id, project, title, owner_agent, linked_task_id, meta_json, updated_at
        FROM exploration_nodes
        WHERE ${expWhere}
        ORDER BY updated_at DESC
        LIMIT 100
      `).all(...expParams);
    }

    const claimCounts = new Map();
    if (openIntents.length > 0) {
      try {
        const candidateIds = [...new Set(openIntents.map((intent) => intent.node_id).filter(Boolean))];
        for (let i = 0; i < candidateIds.length; i += 400) {
          const chunk = candidateIds.slice(i, i + 400);
          const ph = chunk.map(() => '?').join(', ');
          const countRows = db.prepare(`
            SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.node_id') END AS node_id, COUNT(*) AS cnt
            FROM events
            WHERE event_type = 'graph.intent_claimed'
              AND created_at >= ?
              AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.node_id') END IN (${ph})
            GROUP BY CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.node_id') END
          `).all(cutoffIso, ...chunk);
          for (const row of countRows) {
            if (row?.node_id) {
              claimCounts.set(String(row.node_id), (claimCounts.get(String(row.node_id)) || 0) + Number(row.cnt || 0));
            }
          }
        }
      } catch { /* ignore */ }
    }

    for (const intent of openIntents) {
      const claimEvents = claimCounts.get(intent.node_id) || 0;

      const failedLinked = tasks.filter((t) => {
        if (!['failed', 'stalled', 'uncertain'].includes(t.state)) return false;
        if (intent.linked_task_id && t.task_id === intent.linked_task_id) return true;
        if (!t.meta_json) return false;
        try {
          const meta = JSON.parse(t.meta_json);
          return meta?.intent_id === intent.node_id;
        } catch {
          return false;
        }
      });

      if (failedLinked.length >= 2 || claimEvents >= 3) {
        const hitCount = Math.max(failedLinked.length, claimEvents);
        patterns.push({
          type: 'intent_churn',
          severity: hitCount >= 4 ? 'critical' : 'high',
          node_id: intent.node_id,
          mission_id: intent.mission_id,
          member: intent.owner_agent || null,
          count: hitCount,
          task_ids: failedLinked.map((t) => t.task_id).slice(0, 10),
          recommended_action: 'decompose_or_reassign_intent',
          summary: `Intent "${intent.title.slice(0, 60)}" churned (failed_links=${failedLinked.length}, claims=${claimEvents})`,
        });
      }
    }
  } catch { /* exploration_nodes may be empty */ }

  // 4. Silent stall: active running/dispatching tasks silent longer than stallMinutes
  const activeParams = [stallCutoffIso, ...(batchId ? [String(batchId)] : [])];
  const activeRows = projFilter
    ? queryByMatchedValues(db, {
      distinctSql: `SELECT DISTINCT project_dir AS val FROM tasks WHERE state IN ('running', 'dispatching') AND updated_at <= ?${batchCond}`,
      distinctParams: activeParams,
      matchFn: (val) => matchesTaskProjectDir(val, projFilter),
      buildSelectSql: (placeholders) => `
        SELECT task_id, batch_id, project_dir, member, title, state, updated_at
        FROM tasks
        WHERE state IN ('running', 'dispatching') AND updated_at <= ?${batchCond} AND project_dir IN (${placeholders})
        ORDER BY updated_at ASC
        LIMIT 100
      `,
      baseParams: activeParams,
      sortCompare: (a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : 0),
      limit: 100,
    })
    : db.prepare(`
      SELECT task_id, batch_id, project_dir, member, title, state, updated_at
      FROM tasks
      WHERE state IN ('running', 'dispatching') AND updated_at <= ?${batchCond}
      ORDER BY updated_at ASC
      LIMIT 100
    `).all(...activeParams);

  for (const t of activeRows) {
    if (batchId && t.batch_id !== batchId) continue;
    if (projFilter && !matchesTaskProjectDir(t.project_dir, projFilter)) continue;
    const recentLog = db.prepare('SELECT 1 FROM task_logs WHERE task_id = ? AND created_at > ? LIMIT 1').get(t.task_id, stallCutoffIso);
    if (recentLog) continue;
    const staleMin = Math.max(stallMin, Math.round((nowMs - Date.parse(t.updated_at || checkedAt)) / 60000));
    patterns.push({
      type: 'silent_stall',
      severity: staleMin >= stallMin * 3 ? 'high' : 'medium',
      member: t.member,
      task_id: t.task_id,
      project_dir: t.project_dir,
      stale_minutes: staleMin,
      count: 1,
      recommended_action: 'poll_or_reconcile_task',
      summary: `Task ${t.task_id} (${t.member}) silent for ${staleMin}m with no log output`,
    });
  }

  return {
    checked_at: checkedAt,
    window_minutes: winMin,
    stall_minutes: stallMin,
    stuck: patterns.length > 0,
    count: patterns.length,
    critical_count: patterns.filter((p) => p.severity === 'critical').length,
    high_count: patterns.filter((p) => p.severity === 'high').length,
    patterns,
  };
}
