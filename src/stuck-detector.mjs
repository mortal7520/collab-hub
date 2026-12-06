import path from 'node:path';
import { clampInt, normPosix, safeJsonParse } from './kernel/util.mjs';

export const STUCK_PATTERN_TYPES = Object.freeze(['repeated_error_loop', 'thrashing_loop', 'intent_churn', 'silent_stall']);

const FAIL_STATES = new Set(['failed', 'stalled', 'uncertain']);
const THRASH_STATES = new Set(['failed', 'stalled', 'uncertain', 'rerouted']);
const EXP_COLS = 'node_id, mission_id, project, title, owner_agent, linked_task_id, meta_json, updated_at';

const normalizeErrSig = (t) => String(t.error_code || '').trim() || String(t.error_message || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'unknown_error';
const isPathLike = (norm) => norm.includes('/') || /^[a-z]:$/i.test(norm);
const cmpUpdatedDesc = (a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0);
const cmpUpdatedAsc = (a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : 0);

function normalizeProjectKey(raw) {
  const norm = normPosix(String(raw || '').normalize('NFC').trim());
  return norm ? ((norm.length > 1 ? norm.replace(/\/+$/, '') : norm) || norm).toLowerCase() : '';
}

function parseProjectFilter(project) {
  if (project === null || project === undefined) return null;
  const norm = normalizeProjectKey(project);
  if (!norm) return null;
  const isPath = isPathLike(norm);
  return { norm, isPath, base: isPath ? path.posix.basename(norm) : norm };
}

function matchesProject(rawVal, filter, allowBasenameForPathFilter = false) {
  if (!filter) return true;
  const norm = normalizeProjectKey(rawVal);
  if (!norm) return false;
  if (filter.isPath) return allowBasenameForPathFilter && !isPathLike(norm) ? norm === filter.base : norm === filter.norm;
  return norm === filter.norm || path.posix.basename(norm) === filter.norm;
}

function forEachChunk(items, fn, chunkSize = 400) {
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    fn(chunk, chunk.map(() => '?').join(', '));
  }
}

function queryByMatchedValues(db, { distinctSql, distinctParams = [], matchFn, buildSelectSql, baseParams = [], sortCompare = null, limit = 400 }) {
  const matched = [...new Set(db.prepare(distinctSql).all(...distinctParams).map((r) => r.val).filter((v) => v != null && matchFn(v)))];
  if (!matched.length) return [];
  const results = [];
  forEachChunk(matched, (chunk, ph) => results.push(...db.prepare(buildSelectSql(ph)).all(...baseParams, ...chunk)));
  if (matched.length > 400 && sortCompare) results.sort(sortCompare);
  return results.slice(0, limit);
}

function queryScopedTasks(db, { projFilter, selectCols, whereSql, baseParams, orderDir, limit }) {
  const orderSql = `ORDER BY updated_at ${orderDir} LIMIT ${limit}`;
  if (!projFilter) return db.prepare(`SELECT ${selectCols} FROM tasks WHERE ${whereSql} ${orderSql}`).all(...baseParams);
  return queryByMatchedValues(db, {
    distinctSql: `SELECT DISTINCT project_dir AS val FROM tasks WHERE ${whereSql}`,
    distinctParams: baseParams, matchFn: (v) => matchesProject(v, projFilter),
    buildSelectSql: (ph) => `SELECT ${selectCols} FROM tasks WHERE ${whereSql} AND project_dir IN (${ph}) ${orderSql}`,
    baseParams, sortCompare: orderDir === 'DESC' ? cmpUpdatedDesc : cmpUpdatedAsc, limit,
  });
}

function loadPathFilteredIntents(db, expWhere, expParams, projFilter) {
  const matchedProjs = [...new Set(db.prepare(`SELECT DISTINCT project AS val FROM exploration_nodes WHERE ${expWhere}`).all(...expParams).map((r) => r.val).filter((v) => v != null && matchesProject(v, projFilter, true)))];
  if (!matchedProjs.length) return [];

  const useSqlIn = matchedProjs.length <= 400;
  const projPh = useSqlIn ? matchedProjs.map(() => '?').join(', ') : '';
  const projSet = useSqlIn ? null : new Set(matchedProjs);
  const openIntents = [];
  let hasCursor = false, cursorUpdatedAt = '', cursorNodeId = '';

  while (openIntents.length < 100) {
    const cursorSql = hasCursor ? ' AND (updated_at < ? OR (updated_at = ? AND node_id > ?))' : '';
    const sql = `SELECT ${EXP_COLS} FROM exploration_nodes WHERE ${expWhere}${useSqlIn ? ` AND project IN (${projPh})` : ''}${cursorSql} ORDER BY updated_at DESC, node_id ASC LIMIT 500`;
    const pageRows = db.prepare(sql).all(...expParams, ...(useSqlIn ? matchedProjs : []), ...(hasCursor ? [cursorUpdatedAt, cursorUpdatedAt, cursorNodeId] : []));
    if (!pageRows.length) break;
    const last = pageRows[pageRows.length - 1];
    cursorUpdatedAt = String(last.updated_at || ''); cursorNodeId = String(last.node_id || ''); hasCursor = true;

    const candidatePage = projSet ? pageRows.filter((r) => projSet.has(r.project)) : pageRows;
    if (candidatePage.length) {
      const dirsByNode = new Map();
      const addDir = (nodeId, rawDir) => {
        const norm = normalizeProjectKey(rawDir);
        if (!norm || !nodeId) return;
        if (!dirsByNode.has(nodeId)) dirsByNode.set(nodeId, new Set());
        dirsByNode.get(nodeId).add(norm);
      };
      const linkedIds = [], nodeIds = [];
      for (const intent of candidatePage) {
        nodeIds.push(intent.node_id);
        const pNorm = normalizeProjectKey(intent.project);
        if (pNorm && isPathLike(pNorm)) addDir(intent.node_id, pNorm);
        const meta = safeJsonParse(intent.meta_json, null);
        if (typeof meta?.project_dir === 'string' && meta.project_dir.trim()) addDir(intent.node_id, meta.project_dir);
        if (intent.linked_task_id) linkedIds.push(String(intent.linked_task_id));
      }
      const uniqueLinked = [...new Set(linkedIds)];
      if (uniqueLinked.length) {
        const dirByTask = new Map();
        forEachChunk(uniqueLinked, (chunk, ph) => {
          for (const tr of db.prepare(`SELECT task_id, project_dir FROM tasks WHERE task_id IN (${ph})`).all(...chunk)) {
            if (tr?.task_id && tr?.project_dir) dirByTask.set(String(tr.task_id), tr.project_dir);
          }
        });
        for (const i of candidatePage) if (i.linked_task_id && dirByTask.has(String(i.linked_task_id))) addDir(i.node_id, dirByTask.get(String(i.linked_task_id)));
      }
      forEachChunk([...new Set(nodeIds.filter(Boolean))], (chunk, ph) => {
        const intentExpr = "CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.intent_id') END";
        const rows = db.prepare(`SELECT ${intentExpr} AS intent_id, project_dir FROM tasks WHERE meta_json IS NOT NULL AND ${intentExpr} IN (${ph})`).all(...chunk);
        for (const mt of rows) {
          if (mt?.intent_id && mt?.project_dir) addDir(String(mt.intent_id), mt.project_dir);
        }
      });
      for (const intent of candidatePage) {
        const dirs = dirsByNode.get(intent.node_id);
        if (dirs && dirs.size ? dirs.has(projFilter.norm) : matchesProject(intent.project, projFilter, true)) {
          openIntents.push(intent);
          if (openIntents.length >= 100) break;
        }
      }
    }
    if (pageRows.length < 500) break;
  }
  return openIntents;
}

export function detectStuckPatterns(db, { windowMinutes = 120, project = null, batchId = null, missionId = null, stallMinutes = 15 } = {}) {
  const winMin = clampInt(windowMinutes || 120, 5, 24 * 60, 120);
  const stallMin = clampInt(stallMinutes || 15, 1, 24 * 60, 15);
  const nowMs = Date.now(), checkedAt = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - winMin * 60000).toISOString();
  const stallCutoffIso = new Date(nowMs - stallMin * 60000).toISOString();
  const projFilter = parseProjectFilter(project), batchCond = batchId ? ' AND batch_id = ?' : '', batchArgs = batchId ? [String(batchId)] : [];

  const tasks = queryScopedTasks(db, {
    projFilter, selectCols: 'task_id, batch_id, project_dir, member, role, title, state, payload_sha256, error_code, error_message, meta_json, created_at, updated_at',
    whereSql: `updated_at >= ?${batchCond}`, baseParams: [cutoffIso, ...batchArgs], orderDir: 'DESC', limit: 400,
  }).filter((t) => (!batchId || t.batch_id === batchId) && (!projFilter || matchesProject(t.project_dir, projFilter)));

  const patterns = [];

  // 1. Repeated error loop & 2. Thrashing loop
  const errGroups = new Map(), thrashGroups = new Map();
  for (const t of tasks) {
    if (FAIL_STATES.has(t.state)) {
      const sig = normalizeErrSig(t), key = `${t.member}::${sig}`;
      if (!errGroups.has(key)) errGroups.set(key, { member: t.member, signature: sig, project_dir: t.project_dir, task_ids: [] });
      errGroups.get(key).task_ids.push(t.task_id);
    }
    const tSig = t.payload_sha256 || t.title || t.task_id, tKey = `${normalizeProjectKey(t.project_dir)}::${tSig}`;
    if (!thrashGroups.has(tKey)) thrashGroups.set(tKey, { signature: t.title || tSig, project_dir: t.project_dir, completed: 0, nonCompletedIds: [], lastMember: t.member });
    const tg = thrashGroups.get(tKey);
    if (t.state === 'completed') tg.completed += 1;
    else if (THRASH_STATES.has(t.state)) { tg.nonCompletedIds.push(t.task_id); tg.lastMember = t.member; }
  }
  for (const g of errGroups.values()) {
    if (g.task_ids.length < 3) continue;
    patterns.push({
      type: 'repeated_error_loop', severity: g.task_ids.length >= 5 ? 'critical' : 'high', member: g.member,
      signature: g.signature, count: g.task_ids.length, task_ids: g.task_ids.slice(0, 10), project_dir: g.project_dir,
      recommended_action: 'cooldown_member_or_switch_lane', summary: `Agent "${g.member}" repeated "${g.signature}" ${g.task_ids.length}x in ${winMin}m`,
    });
  }
  for (const g of thrashGroups.values()) {
    if (g.completed !== 0 || g.nonCompletedIds.length < 2) continue;
    patterns.push({
      type: 'thrashing_loop', severity: g.nonCompletedIds.length >= 4 ? 'critical' : 'high', member: g.lastMember,
      signature: String(g.signature).slice(0, 120), count: g.nonCompletedIds.length, task_ids: g.nonCompletedIds.slice(0, 10), project_dir: g.project_dir,
      recommended_action: 'escalate_approval_or_change_strategy', summary: `Task "${String(g.signature).slice(0, 60)}" thrashed ${g.nonCompletedIds.length}x without completion`,
    });
  }

  // 3. Intent churn
  try {
    const expWhere = ["kind = 'intent'", "status NOT IN ('completed', 'cancelled')", ...(missionId ? ['mission_id = ?'] : [])].join(' AND ');
    const expParams = missionId ? [String(missionId)] : [];
    const openIntents = projFilter?.isPath
      ? loadPathFilteredIntents(db, expWhere, expParams, projFilter)
      : projFilter
        ? queryByMatchedValues(db, {
          distinctSql: `SELECT DISTINCT project AS val FROM exploration_nodes WHERE ${expWhere}`, distinctParams: expParams,
          matchFn: (v) => matchesProject(v, projFilter, true),
          buildSelectSql: (ph) => `SELECT ${EXP_COLS} FROM exploration_nodes WHERE ${expWhere} AND project IN (${ph}) ORDER BY updated_at DESC LIMIT 100`,
          baseParams: expParams, sortCompare: cmpUpdatedDesc, limit: 100,
        })
        : db.prepare(`SELECT ${EXP_COLS} FROM exploration_nodes WHERE ${expWhere} ORDER BY updated_at DESC LIMIT 100`).all(...expParams);

    const claimCounts = new Map();
    if (openIntents.length) {
      try {
        const nodeExpr = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.node_id') END";
        forEachChunk([...new Set(openIntents.map((i) => i.node_id).filter(Boolean))], (chunk, ph) => {
          const sql = `SELECT ${nodeExpr} AS node_id, COUNT(*) AS cnt FROM events WHERE event_type = 'graph.intent_claimed' AND created_at >= ? AND ${nodeExpr} IN (${ph}) GROUP BY ${nodeExpr}`;
          for (const r of db.prepare(sql).all(cutoffIso, ...chunk)) {
            if (r?.node_id) claimCounts.set(String(r.node_id), (claimCounts.get(String(r.node_id)) || 0) + Number(r.cnt || 0));
          }
        });
      } catch { /* ignore */ }
    }
    for (const intent of openIntents) {
      const claimEvents = claimCounts.get(intent.node_id) || 0;
      const failedLinked = tasks.filter((t) => FAIL_STATES.has(t.state) && ((intent.linked_task_id && t.task_id === intent.linked_task_id) || (t.meta_json && safeJsonParse(t.meta_json, null)?.intent_id === intent.node_id)));
      if (failedLinked.length >= 2 || claimEvents >= 3) {
        const hitCount = Math.max(failedLinked.length, claimEvents);
        patterns.push({
          type: 'intent_churn', severity: hitCount >= 4 ? 'critical' : 'high', node_id: intent.node_id, mission_id: intent.mission_id,
          member: intent.owner_agent || null, count: hitCount, task_ids: failedLinked.map((t) => t.task_id).slice(0, 10),
          recommended_action: 'decompose_or_reassign_intent', summary: `Intent "${intent.title.slice(0, 60)}" churned (failed_links=${failedLinked.length}, claims=${claimEvents})`,
        });
      }
    }
  } catch { /* exploration_nodes may be empty */ }

  // 4. Silent stall
  const activeRows = queryScopedTasks(db, {
    projFilter, selectCols: 'task_id, batch_id, project_dir, member, title, state, updated_at',
    whereSql: `state IN ('running', 'dispatching') AND updated_at <= ?${batchCond}`, baseParams: [stallCutoffIso, ...batchArgs], orderDir: 'ASC', limit: 100,
  });
  for (const t of activeRows) {
    if ((batchId && t.batch_id !== batchId) || (projFilter && !matchesProject(t.project_dir, projFilter))) continue;
    if (db.prepare('SELECT 1 FROM task_logs WHERE task_id = ? AND created_at > ? LIMIT 1').get(t.task_id, stallCutoffIso)) continue;
    const staleMin = Math.max(stallMin, Math.round((nowMs - Date.parse(t.updated_at || checkedAt)) / 60000));
    patterns.push({
      type: 'silent_stall', severity: staleMin >= stallMin * 3 ? 'high' : 'medium', member: t.member, task_id: t.task_id,
      project_dir: t.project_dir, stale_minutes: staleMin, count: 1, recommended_action: 'poll_or_reconcile_task',
      summary: `Task ${t.task_id} (${t.member}) silent for ${staleMin}m with no log output`,
    });
  }

  return {
    checked_at: checkedAt, window_minutes: winMin, stall_minutes: stallMin, stuck: patterns.length > 0, count: patterns.length,
    critical_count: patterns.filter((p) => p.severity === 'critical').length, high_count: patterns.filter((p) => p.severity === 'high').length, patterns,
  };
}
