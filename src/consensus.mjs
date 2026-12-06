import { randomUUID } from 'node:crypto';
import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses, logEvent } from './db.mjs';
import { recordImprovementItem } from './evolution-api.mjs';
import { dispatchBackgroundTask, pollBatchTasks } from './executors.mjs';
import { clampInt, clampNum, isPlainObject, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { writeMemoryNote } from './memory.mjs';
import { getAgent } from './registry.mjs';
import { appendRoomLog } from './workspace-room.mjs';

const VALID_STANCES = new Set(['approve', 'reject', 'modify', 'abstain']);
const BACKGROUND_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'generic-cli', 'openai-http']);
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'rerouted']);

const parseArr = (raw) => { const v = safeJsonParse(raw || '[]', []); return Array.isArray(v) ? v : []; };
const normalizeBlockers = (b) => (Array.isArray(b) ? b.map((x) => String(x).slice(0, 200)).filter(Boolean) : []);
const getRoundRow = (db, roundId) => db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(String(roundId || ''));
const getRoundOrThrow = (db, roundId) => {
  const row = getRoundRow(db, roundId);
  if (!row) throw new Error(`Consensus round not found: ${roundId}`);
  return row;
};

function parseRoundRow(r) {
  if (!r) return null;
  return {
    round_id: r.round_id, room_id: r.room_id || null, topic: r.topic,
    members: parseArr(r.members_json), votes: parseArr(r.votes_json),
    verdict: r.verdict_json ? safeJsonParse(r.verdict_json, null) : null,
    dispatched: parseArr(r.dispatched_json), synced_task_ids: parseArr(r.synced_task_ids_json),
    status: r.status, created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function extractVoteFromText(text) {
  const src = String(text || '');
  if (!src.trim()) return null;
  const tryParse = (candidate) => {
    const obj = safeJsonParse(candidate, null);
    if (!isPlainObject(obj)) return null;
    const st = String(obj.stance || '').trim().toLowerCase();
    if (!VALID_STANCES.has(st)) return null;
    return { stance: st, confidence: clampNum(Number(obj.confidence) || 0.85, 0.1, 1, 0.85), rationale: String(obj.rationale || '').slice(0, 600), blockers: normalizeBlockers(obj.blockers) };
  };

  const fenced = [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) { const p = tryParse(fenced[i][1].trim()); if (p) return p; }

  const candidates = [];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < src.length && j - i < 8000; j += 1) {
      const ch = src[j];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) { const s = src.slice(i, j + 1); if (/"stance"\s*:/i.test(s)) candidates.push(s); break; }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) { const p = tryParse(candidates[i]); if (p) return p; }
  return null;
}

export function computeVerdict(votes = [], expectedMembersCount = 0) {
  const counts = { approve: 0, reject: 0, modify: 0, abstain: 0 };
  const weights = { approve: 0, reject: 0, modify: 0, abstain: 0 };
  const hardBlockers = [], dissenters = [];
  for (const v of votes) {
    const st = VALID_STANCES.has(v.stance) ? v.stance : 'abstain';
    counts[st] += 1;
    weights[st] += clampNum(Number(v.confidence) || 0.8, 0.1, 1, 0.8);
    for (const b of (Array.isArray(v.blockers) ? v.blockers : [])) { const txt = String(b || '').trim(); if (txt) hardBlockers.push({ member: v.member, blocker: txt }); }
    if (st === 'reject' || st === 'modify') dissenters.push({ member: v.member, stance: st, rationale: String(v.rationale || '').slice(0, 200) });
  }
  const nonAbstain = votes.length - counts.abstain;
  const requiredQuorum = expectedMembersCount > 0 ? Math.max(1, Math.ceil(expectedMembersCount / 2)) : 1;
  let decision = 'pending';
  if (votes.length > 0 && nonAbstain > 0) {
    if (hardBlockers.length > 0 || counts.reject > 0) decision = counts.reject >= counts.approve ? 'rejected' : 'needs_modification';
    else if (nonAbstain < requiredQuorum) decision = 'pending_quorum';
    else if (counts.modify > 0 && counts.modify >= counts.approve) decision = 'needs_modification';
    else if (counts.approve > 0 && !counts.reject && !counts.modify && !hardBlockers.length) decision = expectedMembersCount > 0 && nonAbstain < expectedMembersCount ? 'approved_quorum' : 'approved_unanimous';
    else if (weights.approve > weights.reject + weights.modify) decision = counts.modify > 0 ? 'approved_with_modifications' : 'approved_majority';
    else decision = 'split_decision';
  }
  return {
    decision, total_votes: votes.length, counts,
    weighted_scores: Object.fromEntries(Object.entries(weights).map(([k, val]) => [k, Math.round(val * 100) / 100])),
    agreement_ratio: nonAbstain > 0 ? Math.round((Math.max(counts.approve, counts.reject, counts.modify) / nonAbstain) * 100) / 100 : 0,
    hard_blockers: hardBlockers, dissenters, computed_at: nowIso(),
  };
}

export async function createConsensusRound(db, {
  roundId = null, roomId = null, topic, members = ['agy', 'codex', 'claude', 'dsh', 'muse'],
  projectDir = WORKSPACE_ROOT, autoDispatch = false,
} = {}, dispatchDeps = {}) {
  const cleanTopic = String(topic || '').trim().slice(0, 400);
  if (!cleanTopic) throw new Error('Consensus topic is required');
  const memberList = Array.isArray(members) ? [...new Set(members.map((m) => String(m).trim()).filter(Boolean))].slice(0, 12) : ['agy', 'codex', 'claude', 'dsh', 'muse'];
  if (!memberList.length) throw new Error('Consensus round requires at least one valid member');
  const id = roundId ? String(roundId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) : `con_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const now = nowIso();
  db.prepare("INSERT INTO consensus_rounds (round_id, room_id, topic, members_json, votes_json, verdict_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', NULL, 'open', ?, ?)")
    .run(id, roomId || null, cleanTopic, JSON.stringify(memberList), now, now);

  const dispatched = [], desktopVoters = [], statuses = new Map(getMemberStatuses(db).map((s) => [s.member, s]));
  const votePrompt = `Evaluate consensus topic [${id}]: ${cleanTopic}\nRespond with JSON stance ("approve"|"reject"|"modify"|"abstain"), confidence (0-1), rationale, and blockers[].`;
  const targetDir = projectDir || WORKSPACE_ROOT, titlePrefix = `Consensus ${id}: ${cleanTopic.slice(0, 48)}`;

  for (const m of memberList) {
    const agent = getAgent(db, m), st = statuses.get(m);
    const isCliDualReady = agent?.driver === 'claude-dual' && st?.channel === 'claude-cli' && !st?.cli_in_cooldown && !['offline', 'dormant', 'cooldown'].includes(st?.state);
    const isBgDriver = Boolean(agent && agent.enabled && (BACKGROUND_DRIVERS.has(agent.driver) || isCliDualReady));
    if (isBgDriver && autoDispatch === true) {
      if (['offline', 'dormant', 'cooldown', 'unconfigured'].includes(st?.state)) { dispatched.push({ member: m, skipped_reason: `state_${st.state}` }); continue; }
      try {
        const res = await dispatchBackgroundTask(db, { taskId: `${id}_${m}`.slice(0, 60), batchId: id, member: m, role: 'reviewer', projectDir: targetDir, title: titlePrefix, prompt: votePrompt, asyncRun: true }, dispatchDeps);
        dispatched.push({ member: m, task_id: res.task_id, driver: agent.driver });
      } catch (err) { dispatched.push({ member: m, skipped_reason: String(err.message || err).slice(0, 120) }); }
    } else if (agent && (agent.driver === 'desktop-native' || (agent.driver === 'claude-dual' && !isCliDualReady))) {
      desktopVoters.push({
        member: m, channel: st?.channel || 'desktop-native', state: st?.state || 'unknown', sessions: st?.sessions || [], suggested_prompt: votePrompt,
        record_handoff_args: { batch_id: id, member: m, role: 'reviewer', project_dir: targetDir, title: titlePrefix },
      });
    }
  }
  if (dispatched.length) db.prepare('UPDATE consensus_rounds SET dispatched_json = ?, updated_at = ? WHERE round_id = ?').run(JSON.stringify(dispatched), nowIso(), id);
  logEvent(db, { eventType: 'consensus.created', actor: 'collab-hub', payload: { round_id: id, room_id: roomId || null, members: memberList, dispatched, desktop_voters: desktopVoters.length } });
  return { round: parseRoundRow(getRoundRow(db, id)), dispatched, desktop_voters: desktopVoters };
}

function ingestCompletedTaskVotesSync(db, roundRow) {
  const syncedSet = new Set(parseArr(roundRow.synced_task_ids_json)), allowedMembers = new Set(parseArr(roundRow.members_json));
  if (!allowedMembers.size) return { ingested_votes: [], pending_tasks: [] };
  const ingested = [], pendingTasks = [];
  for (const t of db.prepare('SELECT task_id, member, state, result_text FROM tasks WHERE batch_id = ? ORDER BY updated_at ASC').all(roundRow.round_id)) {
    if (!TERMINAL_STATES.has(t.state)) { pendingTasks.push({ task_id: t.task_id, member: t.member, state: t.state }); continue; }
    if (t.state !== 'completed' || !t.result_text || syncedSet.has(t.task_id) || !allowedMembers.has(t.member)) continue;
    const parsed = extractVoteFromText(t.result_text);
    if (!parsed) continue;
    const voteRes = recordConsensusVote(db, { roundId: roundRow.round_id, member: t.member, ...parsed, syncTaskId: t.task_id });
    syncedSet.add(t.task_id);
    if (!voteRes?.already_synced) ingested.push({ task_id: t.task_id, member: t.member, stance: parsed.stance, confidence: parsed.confidence });
  }
  return { ingested_votes: ingested, pending_tasks: pendingTasks };
}

export async function syncConsensusVotesFromTasks(db, roundId, { poll = false, waitSec = 0, autoSynthesize = false } = {}, dispatchDeps = {}) {
  const row = getRoundOrThrow(db, roundId);
  if (poll && db.prepare("SELECT task_id FROM tasks WHERE batch_id = ? AND state NOT IN ('completed','failed','cancelled','rerouted') AND channel != 'desktop-native' LIMIT 1").get(row.round_id)) {
    await pollBatchTasks(db, { batchId: row.round_id, waitSec: clampInt(waitSec, 0, 45, 0) }, dispatchDeps).catch(() => null);
  }
  const { ingested_votes, pending_tasks } = ingestCompletedTaskVotesSync(db, getRoundRow(db, row.round_id));
  let round = parseRoundRow(getRoundRow(db, row.round_id));
  if (autoSynthesize && round.status !== 'synthesized') {
    const voted = new Set(round.votes.map((v) => v.member));
    if (round.members.length && round.members.every((m) => voted.has(m))) round = synthesizeConsensus(db, round.round_id);
  }
  return { round, ingested_votes, pending_tasks };
}

export function syncAllOpenConsensusRounds(db) {
  const openRows = db.prepare("SELECT * FROM consensus_rounds WHERE status = 'open' ORDER BY updated_at DESC LIMIT 20").all();
  let totalIngested = 0;
  const rounds = [];
  for (const r of openRows) {
    const n = ingestCompletedTaskVotesSync(db, r).ingested_votes.length;
    totalIngested += n;
    if (n > 0) rounds.push({ round_id: r.round_id, ingested: n });
  }
  return { checked: openRows.length, ingested_votes: totalIngested, rounds };
}

export function recordConsensusVote(db, { roundId, member, stance, confidence = 0.85, rationale = '', blockers = [], syncTaskId = null } = {}) {
  const safeMember = String(member || '').trim();
  if (!safeMember) throw new Error('member is required');
  const safeStance = String(stance || '').trim().toLowerCase();
  if (!VALID_STANCES.has(safeStance)) throw new Error(`Invalid stance "${stance}". Use: approve | reject | modify | abstain`);

  const txResult = runInTx(db, () => {
    const row = getRoundOrThrow(db, roundId);
    const parsed = parseRoundRow(row);
    if (!parsed.members.length || !parsed.members.includes(safeMember)) throw new Error(`Member "${safeMember}" is not a participant in consensus round ${row.round_id}`);
    if (syncTaskId && parsed.synced_task_ids.includes(String(syncTaskId))) return { savedRoundId: row.round_id, verdict: null, alreadySynced: true };
    const now = nowIso();
    const nextVotes = [
      ...parsed.votes.filter((v) => v.member !== safeMember),
      { member: safeMember, stance: safeStance, confidence: clampNum(Number(confidence) || 0.85, 0.1, 1, 0.85), rationale: String(rationale || '').slice(0, 600), blockers: normalizeBlockers(blockers), voted_at: now },
    ];
    const verdict = computeVerdict(nextVotes, parsed.members.length);
    const nextSynced = syncTaskId ? [...new Set([...parsed.synced_task_ids, String(syncTaskId)])] : parsed.synced_task_ids;
    db.prepare('UPDATE consensus_rounds SET votes_json = ?, verdict_json = ?, synced_task_ids_json = ?, updated_at = ? WHERE round_id = ?')
      .run(JSON.stringify(nextVotes), JSON.stringify(verdict), JSON.stringify(nextSynced), now, row.round_id);
    return { savedRoundId: row.round_id, verdict, alreadySynced: false };
  });

  if (!txResult.alreadySynced) logEvent(db, { eventType: 'consensus.voted', actor: safeMember, payload: { round_id: txResult.savedRoundId, stance: safeStance, decision: txResult.verdict.decision } });
  const latest = parseRoundRow(getRoundRow(db, txResult.savedRoundId));
  return txResult.alreadySynced ? { ...latest, already_synced: true } : latest;
}

export function synthesizeConsensus(db, roundId) {
  const initialRow = getRoundOrThrow(db, roundId);
  ingestCompletedTaskVotesSync(db, initialRow);
  const { row, verdict } = runInTx(db, () => {
    const cur = getRoundRow(db, initialRow.round_id);
    const parsed = parseRoundRow(cur);
    const v = computeVerdict(parsed.votes, parsed.members.length);
    db.prepare("UPDATE consensus_rounds SET verdict_json = ?, status = 'synthesized', updated_at = ? WHERE round_id = ?").run(JSON.stringify(v), nowIso(), cur.round_id);
    return { row: cur, verdict: v };
  });

  const md = [
    `Consensus Verdict [${row.round_id}]: **${verdict.decision}** (agreement=${verdict.agreement_ratio}, votes=${verdict.total_votes})`, `Topic: ${row.topic}`,
    ...(verdict.hard_blockers.length ? ['', 'Hard Blockers:', ...verdict.hard_blockers.map((b) => `- [${b.member}] ${b.blocker}`)] : []),
    ...(verdict.dissenters.length ? ['', 'Dissent / Modifications:', ...verdict.dissenters.map((d) => `- [${d.member}:${d.stance}] ${d.rationale}`)] : []),
  ].join('\n');
  try {
    writeMemoryNote(db, {
      project: row.room_id || 'collab-hub-consensus', slug: `consensus-${row.round_id}`,
      title: `Consensus: ${row.topic.slice(0, 60)}`, author: 'collab-hub', tags: ['consensus', verdict.decision], content: md,
    });
  } catch { /* best-effort */ }
  if (row.room_id) {
    try {
      appendRoomLog(db, {
        roomId: row.room_id, actor: 'collab-hub', kind: 'consensus',
        message: `[${row.round_id}] Verdict=${verdict.decision} (${verdict.counts.approve} approve / ${verdict.counts.modify} modify / ${verdict.counts.reject} reject)`,
      });
    } catch { /* room optional */ }
  }
  for (const b of (verdict.hard_blockers || []).slice(0, 5)) {
    try {
      recordImprovementItem(db, {
        source: 'consensus_blocker', category: 'architecture', severity: 'high', project: row.room_id || '*', component: b.member || 'consensus',
        title: `Consensus blocker [${row.round_id}]: ${b.blocker.slice(0, 120)}`, evidenceSummary: `Topic: ${row.topic} | Decision: ${verdict.decision}`,
        rootCause: `Raised as hard blocker by ${b.member} during consensus round ${row.round_id}`, proposedFix: `Address blocker "${b.blocker}" and re-verify before release.`,
      });
    } catch { /* best-effort */ }
  }
  logEvent(db, { eventType: 'consensus.synthesized', actor: 'collab-hub', payload: { round_id: row.round_id, decision: verdict.decision } });
  return parseRoundRow(getRoundRow(db, row.round_id));
}

export function listConsensusRounds(db, { roomId = null, limit = 20 } = {}) {
  try {
    const lim = clampInt(limit || 20, 1, 100, 20);
    return (roomId
      ? db.prepare('SELECT * FROM consensus_rounds WHERE room_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(roomId), lim)
      : db.prepare('SELECT * FROM consensus_rounds ORDER BY updated_at DESC LIMIT ?').all(lim)).map(parseRoundRow);
  } catch { /* ignore missing table */ return []; }
}
