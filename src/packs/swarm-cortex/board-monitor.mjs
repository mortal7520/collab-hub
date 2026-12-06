import { clampInt, makeError, nowIso, runInTx } from '../../kernel/util.mjs';
import {
  HANDLE_RE, MEMBER_STATES, POST_KINDS, ensureSwarmSchema, normalizeHandle, parseMemberRow,
  parsePostRow, parseTicketRow, requireSwarmDb, scrubBoardBody, swarmTablesExist,
} from './schema.mjs';

const VALID_POST_KINDS = new Set(POST_KINDS);
const VALID_MEMBER_STATES = new Set(MEMBER_STATES);
const MENTION_RE = /(?:^|[\s([{"'])@([a-z0-9][a-z0-9_-]{0,31})/gi;
const GROUP_MENTIONS = new Set(['all', 'idle', 'waiting', 'verifiers', 'authors', 'codex', 'claude', 'agy', 'dsh', 'muse']);
const MAX_MENTIONS_PER_POST = 16;

export function extractMentions(text, explicitMentions = []) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (out.length >= MAX_MENTIONS_PER_POST) return;
    const h = String(raw || '').trim().toLowerCase().replace(/^@+/, '');
    if (!h || !HANDLE_RE.test(h) || seen.has(h)) return;
    seen.add(h);
    out.push(h);
  };
  for (const m of Array.isArray(explicitMentions) ? explicitMentions : []) push(m);
  const str = String(text || '');
  MENTION_RE.lastIndex = 0;
  let match;
  while ((match = MENTION_RE.exec(str)) !== null) push(match[1]);
  return out;
}

export function resolveMentionTargets(members, mentions, senderHandle) {
  const targets = new Set();
  for (const token of mentions) {
    if (token === 'all') {
      for (const m of members) if (m.handle !== senderHandle && m.role !== 'monitor' && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else if (token === 'idle' || token === 'waiting') {
      for (const m of members) if (m.handle !== senderHandle && m.state === 'waiting' && m.role !== 'monitor') targets.add(m.handle);
    } else if (token === 'verifiers') {
      for (const m of members) if (m.role === 'verifier' && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else if (token === 'authors') {
      for (const m of members) if (m.role === 'author' && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else if (GROUP_MENTIONS.has(token)) {
      const exact = members.find((m) => m.handle === token && m.state !== 'retired' && m.state !== 'killed');
      if (exact) targets.add(exact.handle);
      for (const m of members) if (m.provider === token && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else {
      const hit = members.find((m) => m.handle === token);
      if (hit && hit.state !== 'retired' && hit.state !== 'killed') targets.add(hit.handle);
    }
  }
  return [...targets].sort();
}

export function postToSwarmBoard(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:post');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  if (!swarmId) throw makeError('SWARM_ID_REQUIRED', 'swarm_id is required');
  const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
  if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });

  const sender = normalizeHandle(payload.sender || run.coordinator || 'coordinator', 'sender');
  const kind = VALID_POST_KINDS.has(payload.kind) ? payload.kind : 'signal';
  const scrubbed = scrubBoardBody(payload.body, { kind, sourceKind: payload.source_kind || 'trusted' });
  if (!scrubbed.body) throw makeError('SWARM_POST_EMPTY', 'Board post body must not be empty');

  const mentions = extractMentions(scrubbed.body, payload.mentions);
  const ts = nowIso();
  const ticketId = String(payload.ticket_id || '').trim();

  const { postId, resolvedTargets, wokenMembers, skippedQuotaPaused } = runInTx(db, () => {
    const members = db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ?').all(swarmId).map(parseMemberRow);
    const senderRow = members.find((m) => m.handle === sender);
    if (!senderRow) {
      throw makeError('SWARM_SENDER_NOT_MEMBER', `Sender "${sender}" is not a registered member of swarm ${swarmId}`, { statusCode: 403 });
    }
    if (senderRow.state === 'retired' || senderRow.state === 'killed') {
      throw makeError('SWARM_SENDER_RETIRED', `Sender "${sender}" is ${senderRow.state} and cannot post`, { statusCode: 403 });
    }
    const targets = resolveMentionTargets(members, mentions, sender);
    const info = db.prepare(`
      INSERT INTO p_swarm_posts (
        swarm_id, sender, kind, mentions_json, resolved_targets_json, body, redacted_secrets, taint_level, ticket_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(swarmId, sender, kind, JSON.stringify(mentions), JSON.stringify(targets), scrubbed.body, scrubbed.redacted_secrets, scrubbed.taint_level, ticketId, ts);
    const id = Number(info.lastInsertRowid);

    db.prepare('UPDATE p_swarm_runs SET last_activity_at = ?, updated_at = ? WHERE swarm_id = ?').run(ts, ts, swarmId);
    db.prepare('UPDATE p_swarm_members SET heartbeat_at = ?, last_read_post_id = MAX(last_read_post_id, ?), updated_at = ? WHERE swarm_id = ? AND handle = ?')
      .run(ts, id, ts, swarmId, sender);

    // Event-driven Sleep & Wake: wake ONLY 'waiting' recipients (never auto-wake quota_paused / retired / killed).
    const woken = [];
    const skipped = [];
    const wakeStmt = db.prepare("UPDATE p_swarm_members SET state = 'working', heartbeat_at = ?, updated_at = ? WHERE swarm_id = ? AND handle = ? AND state = 'waiting'");
    for (const target of targets) {
      const member = members.find((m) => m.handle === target);
      if (!member) continue;
      if (member.state === 'quota_paused') {
        skipped.push(target);
        continue;
      }
      if (member.state === 'waiting') {
        const res = wakeStmt.run(ts, ts, swarmId, target);
        if (Number(res.changes || 0) > 0) woken.push(target);
      }
    }
    return { postId: id, resolvedTargets: targets, wokenMembers: woken, skippedQuotaPaused: skipped };
  });

  const post = parsePostRow(db.prepare('SELECT * FROM p_swarm_posts WHERE post_id = ?').get(postId));
  if (typeof payload.onEvent === 'function') {
    try { payload.onEvent('swarm.post', { swarm_id: swarmId, post, woken_members: wokenMembers }); }
    catch (err) { void err; }
  }
  return {
    ok: true,
    post,
    resolved_targets: resolvedTargets,
    woken_members: wokenMembers,
    skipped_quota_paused: skippedQuotaPaused,
    truncated: scrubbed.truncated,
  };
}

export function readSwarmBoard(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:board');
  const swarmId = String(payload.swarm_id || '').trim();
  if (!swarmId) throw makeError('SWARM_ID_REQUIRED', 'swarm_id is required');
  if (!swarmTablesExist(db) || !db.prepare('SELECT 1 FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId)) {
    throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
  }
  const mode = ['snapshot', 'summary', 'full'].includes(payload.mode) ? payload.mode : 'summary';
  const sincePostId = clampInt(payload.since_post_id ?? 0, 0, 1e9, 0);
  const limit = clampInt(payload.limit ?? (mode === 'snapshot' ? 12 : 80), 1, 500, 80);
  const reader = payload.reader ? normalizeHandle(payload.reader, 'reader') : null;

  let unreadBoundary = 0;
  if (reader) {
    const row = db.prepare('SELECT last_read_post_id FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, reader);
    unreadBoundary = Number(row?.last_read_post_id || 0);
  }

  const clauses = ['swarm_id = ?'];
  const params = [swarmId];
  if (sincePostId > 0) { clauses.push('post_id > ?'); params.push(sincePostId); }
  if (payload.sender) { clauses.push('sender = ?'); params.push(normalizeHandle(payload.sender, 'sender')); }
  if (payload.kind && VALID_POST_KINDS.has(payload.kind)) { clauses.push('kind = ?'); params.push(payload.kind); }

  if (payload.recipient) {
    const target = normalizeHandle(payload.recipient, 'recipient');
    clauses.push('INSTR(resolved_targets_json, ?) > 0');
    params.push(`"${target}"`);
  }

  const whereSql = clauses.join(' AND ');
  // When since=0, fetch the NEWEST `limit` posts (ORDER BY DESC LIMIT, then reverse to chronological order)
  const rawRows = sincePostId > 0
    ? db.prepare(`SELECT * FROM p_swarm_posts WHERE ${whereSql} ORDER BY post_id ASC LIMIT ?`).all(...params, limit)
    : db.prepare(`SELECT * FROM p_swarm_posts WHERE ${whereSql} ORDER BY post_id DESC LIMIT ?`).all(...params, limit).reverse();
  const posts = rawRows.map(parsePostRow);

  const unreadRow = db.prepare(`SELECT COUNT(*) AS cnt FROM p_swarm_posts WHERE ${whereSql} AND post_id > ?`).get(...params, unreadBoundary);
  const unreadCount = Number(unreadRow?.cnt || 0);

  if (reader && payload.mark_read === true && posts.length > 0) {
    const maxId = posts[posts.length - 1].post_id;
    db.prepare('UPDATE p_swarm_members SET last_read_post_id = MAX(last_read_post_id, ?), updated_at = ? WHERE swarm_id = ? AND handle = ?')
      .run(maxId, nowIso(), swarmId, reader);
  }

  const shaped = mode === 'snapshot'
    ? posts.map((p) => ({ post_id: p.post_id, sender: p.sender, kind: p.kind, mentions: p.mentions, preview: p.body.slice(0, 120), created_at: p.created_at }))
    : mode === 'summary'
      ? posts.map((p) => ({ ...p, body: p.body.slice(0, 400) }))
      : posts;

  return {
    ok: true,
    swarm_id: swarmId,
    mode,
    unread_boundary_post_id: unreadBoundary,
    unread_count: unreadCount,
    posts: shaped,
  };
}

export function buildMentionGraph(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:lifecycle');
  const swarmId = String(payload.swarm_id || '').trim();
  if (!swarmId) throw makeError('SWARM_ID_REQUIRED', 'swarm_id is required');
  if (!swarmTablesExist(db) || !db.prepare('SELECT 1 FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId)) {
    throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
  }
  const members = db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? ORDER BY handle ASC').all(swarmId).map(parseMemberRow);
  const allPosts = db.prepare('SELECT * FROM p_swarm_posts WHERE swarm_id = ? ORDER BY post_id ASC LIMIT 2000').all(swarmId).map(parsePostRow);
  const postIds = allPosts.map((p) => p.post_id);
  const maxPostId = postIds.length ? postIds[postIds.length - 1] : 0;
  const upTo = payload.up_to_post_id != null ? clampInt(payload.up_to_post_id, 0, Math.max(maxPostId, 1), maxPostId) : maxPostId;
  const sliced = allPosts.filter((p) => p.post_id <= upTo);

  const edgeMap = new Map();
  const postCounts = new Map();
  for (const p of sliced) {
    postCounts.set(p.sender, (postCounts.get(p.sender) || 0) + 1);
    const targets = p.resolved_targets.length ? p.resolved_targets : resolveMentionTargets(members, p.mentions, p.sender);
    for (const target of targets) {
      const k = `${p.sender}->${target}`;
      let e = edgeMap.get(k);
      if (!e) { e = { from: p.sender, to: target, weight: 0, kinds: new Set(), last_post_id: 0 }; edgeMap.set(k, e); }
      e.weight += 1;
      e.kinds.add(p.kind);
      e.last_post_id = p.post_id;
    }
  }

  return {
    ok: true,
    swarm_id: swarmId,
    up_to_post_id: upTo,
    max_post_id: maxPostId,
    post_ids: postIds,
    post_count: sliced.length,
    nodes: members.map((m) => ({
      handle: m.handle, role: m.role, provider: m.provider, state: m.state,
      posts_sent: postCounts.get(m.handle) || 0, compaction_count: m.compaction_count,
    })),
    edges: [...edgeMap.values()].map((e) => ({ from: e.from, to: e.to, weight: e.weight, kinds: [...e.kinds].sort(), last_post_id: e.last_post_id })),
    latest_post: sliced.length ? sliced[sliced.length - 1] : null,
  };
}

/**
 * Zero-Token @monitor Stall Watchdog (antigravity /swarm + agy-swarm-playbook):
 * Detects whole-swarm quiescent deadlock, stale working heartbeats, compaction drift (>=28), and quota-blocked workers.
 */
export function checkSwarmLiveness(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:monitor');
  const swarmId = String(payload.swarm_id || '').trim();
  if (!swarmId) throw makeError('SWARM_ID_REQUIRED', 'swarm_id is required');
  if (!swarmTablesExist(db)) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
  const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
  if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });

  const nowMs = Number.isFinite(Number(payload.now_ms)) ? Number(payload.now_ms) : Date.now();
  const members = db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ?').all(swarmId).map(parseMemberRow);
  const tickets = db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? ORDER BY created_at ASC').all(swarmId).map(parseTicketRow);

  const thresholdSec = Number(run.stall_threshold_sec || 300);
  const nonMonitor = members.filter((m) => m.role !== 'monitor' && m.state !== 'retired' && m.state !== 'killed');
  const workers = nonMonitor.filter((m) => m.role !== 'coordinator');
  const freshWorking = workers.filter((m) => m.state === 'working' && (nowMs - (Date.parse(m.heartbeat_at) || nowMs)) < thresholdSec * 1000);
  const staleWorking = workers.filter((m) => m.state === 'working' && (nowMs - (Date.parse(m.heartbeat_at) || nowMs)) >= thresholdSec * 1000);
  const waiting = workers.filter((m) => m.state === 'waiting');
  const quotaPaused = nonMonitor.filter((m) => m.state === 'quota_paused');
  const unfinished = tickets.filter((t) => !['landed', 'failed'].includes(t.status));
  const lastMs = Date.parse(run.last_activity_at || run.updated_at) || nowMs;
  const silentSec = Math.max(0, Math.round((nowMs - lastMs) / 1000));

  const alerts = [];
  let unstickTarget = null;
  let unstickReason = '';

  if (run.status === 'active' && staleWorking.length > 0) {
    const staleAssignee = unfinished.find((t) => t.status === 'claimed' && staleWorking.some((m) => m.handle === t.assignee))?.assignee;
    unstickTarget = staleAssignee || staleWorking[0].handle;
    unstickReason = `Worker ${unstickTarget} heartbeat stale for >=${thresholdSec}s while marked working`;
    alerts.push({
      code: 'stale_worker',
      severity: 'high',
      silent_sec: silentSec,
      threshold_sec: thresholdSec,
      stale_handles: staleWorking.map((m) => m.handle),
      unfinished_tickets: unfinished.length,
      unstick_target: unstickTarget,
      detail: unstickReason,
    });
  } else if (run.status === 'active' && unfinished.length > 0 && freshWorking.length === 0 && silentSec >= thresholdSec) {
    const inReview = unfinished.find((t) => t.status === 'in_review');
    const verifiedUnlanded = unfinished.find((t) => t.status === 'verified');
    const claimedStalled = unfinished.find((t) => t.status === 'claimed' && waiting.some((m) => m.handle === t.assignee));
    const openReady = unfinished.find((t) => t.status === 'open');
    if (inReview && inReview.verifier && !quotaPaused.some((m) => m.handle === inReview.verifier)) {
      unstickTarget = inReview.verifier;
      unstickReason = `Ticket ${inReview.ticket_id} has been awaiting verification for ${silentSec}s`;
    } else if (verifiedUnlanded) {
      unstickTarget = run.coordinator;
      unstickReason = `Verified ticket ${verifiedUnlanded.ticket_id} is ready to land`;
    } else if (claimedStalled) {
      unstickTarget = claimedStalled.assignee;
      unstickReason = `Claimed ticket ${claimedStalled.ticket_id} stalled while assignee is quiescent`;
    } else if (openReady) {
      const idleAuthor = waiting.find((m) => m.role === 'author');
      unstickTarget = idleAuthor ? idleAuthor.handle : run.coordinator;
      unstickReason = `${unfinished.length} open ticket(s) remain while entire swarm is quiescent`;
    } else {
      unstickTarget = run.coordinator;
      unstickReason = `Swarm quiescent for ${silentSec}s with ${unfinished.length} unfinished ticket(s)`;
    }
    alerts.push({ code: 'quiescent_stall', severity: 'high', silent_sec: silentSec, threshold_sec: thresholdSec, unfinished_tickets: unfinished.length, unstick_target: unstickTarget, detail: unstickReason });
  }

  for (const m of nonMonitor) {
    if (m.compaction_count >= Number(run.max_compactions || 28)) {
      alerts.push({
        code: 'compaction_drift_risk', severity: 'medium', handle: m.handle,
        compaction_count: m.compaction_count, max_compactions: Number(run.max_compactions || 28),
        detail: `${m.handle} reached ${m.compaction_count} compactions; salvage and retire to prevent convention drift.`,
      });
    }
  }

  if (quotaPaused.length > 0) {
    const busyProviders = new Set(quotaPaused.map((m) => m.provider));
    alerts.push({
      code: 'quota_blocked_swarm', severity: 'high', paused_handles: quotaPaused.map((m) => m.handle),
      suggested_swap_providers: ['codex', 'claude', 'agy', 'dsh'].filter((p) => !busyProviders.has(p)),
      detail: `${quotaPaused.length} member(s) paused on provider quota; hot-swap provider/model instead of retry storming.`,
    });
  }

  let nudgeResult = null;
  if (payload.auto_nudge === true && unstickTarget) {
    const hasMonitor = members.some((m) => m.handle === 'monitor' && !['retired', 'killed'].includes(m.state));
    nudgeResult = postToSwarmBoard({
      db, swarm_id: swarmId, sender: hasMonitor ? 'monitor' : run.coordinator, kind: 'monitor_nudge',
      mentions: [unstickTarget], body: `[monitor] @${unstickTarget} ${unstickReason}. Resume or escalate.`, onEvent: payload.onEvent,
    });
  }

  return {
    ok: true, swarm_id: swarmId,
    status: alerts.length === 0 ? 'healthy' : (alerts.some((a) => a.severity === 'high') ? 'stalled' : 'degraded'),
    silent_sec: silentSec, working_count: freshWorking.length, stale_working_count: staleWorking.length,
    waiting_count: waiting.length, quota_paused_count: quotaPaused.length, unfinished_tickets: unfinished.length,
    unstick_target: unstickTarget, alerts, nudge_sent: Boolean(nudgeResult), woken_members: nudgeResult?.woken_members || [],
  };
}

export function setSwarmMemberState(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:lifecycle');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  const handle = normalizeHandle(payload.handle, 'handle');
  const state = String(payload.state || '').trim();
  if (!VALID_MEMBER_STATES.has(state)) throw makeError('INVALID_MEMBER_STATE', `Unsupported member state: ${state}`);
  const ts = nowIso();
  const hasAbsComp = payload.compaction_count !== undefined && payload.compaction_count !== null && Number.isFinite(Number(payload.compaction_count));
  const compVal = hasAbsComp ? clampInt(payload.compaction_count, 0, 1000, 0) : clampInt(payload.compaction_delta ?? 0, 0, 100, 0);
  const turnDelta = clampInt(payload.turn_delta ?? 0, 0, 100, 0);
  const compExpr = hasAbsComp ? '?' : 'compaction_count + ?';
  const member = runInTx(db, () => {
    const run = db.prepare('SELECT coordinator FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
    if (run && handle === run.coordinator && (state === 'retired' || state === 'killed')) {
      throw makeError('COORDINATOR_RETIRE_FORBIDDEN', `Cannot mark active coordinator "${handle}" as ${state}; use salvage instead`, { statusCode: 409 });
    }
    const res = db.prepare(`
      UPDATE p_swarm_members
      SET state = ?, compaction_count = ${compExpr}, turns_completed = turns_completed + ?, heartbeat_at = ?, updated_at = ?
      WHERE swarm_id = ? AND handle = ?
    `).run(state, compVal, turnDelta, ts, ts, swarmId, handle);
    if (!res.changes) throw makeError('SWARM_MEMBER_NOT_FOUND', `Member ${handle} not found in swarm ${swarmId}`, { statusCode: 404 });
    if (state === 'retired' || state === 'killed') {
      const activeTks = db.prepare("SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND assignee = ? AND status IN ('claimed','in_review')").all(swarmId, handle).map(parseTicketRow);
      for (const tk of activeTks) {
        const priors = [...new Set([...tk.prior_assignees, handle])];
        db.prepare("UPDATE p_swarm_tickets SET status = 'open', assignee = '', prior_assignees_json = ?, updated_at = ? WHERE swarm_id = ? AND ticket_id = ?")
          .run(JSON.stringify(priors), ts, swarmId, tk.ticket_id);
      }
      db.prepare("UPDATE p_swarm_tickets SET verifier = '', updated_at = ? WHERE swarm_id = ? AND verifier = ? AND status NOT IN ('landed','failed')")
        .run(ts, swarmId, handle);
    }
    return parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle));
  });
  return { ok: true, member };
}
