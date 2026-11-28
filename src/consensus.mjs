/**
 * CollabHub v2.2 — Multi-Agent Consensus & Arbitration Engine (`consensus_rounds`)
 *
 * Enables heterogeneous agents (`agy`, `codex`, `claude`, `dsh`, `muse`, custom) to vote on
 * releases, architecture trade-offs, or diffs with weighted confidence + explicit hard blockers.
 */
import { randomUUID } from 'node:crypto';
import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses, logEvent } from './db.mjs';
import { dispatchBackgroundTask, pollBatchTasks } from './executors.mjs';
import { writeMemoryNote } from './memory.mjs';
import { getAgent } from './registry.mjs';
import { recordImprovementItem } from './self-evolution.mjs';
import { appendRoomLog } from './workspace-room.mjs';

const VALID_STANCES = new Set(['approve', 'reject', 'modify', 'abstain']);
const BACKGROUND_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'generic-cli', 'openai-http']);

function parseConsensusJson(raw, fallback = []) {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function parseRoundRow(r) {
  if (!r) return null;
  let members = [];
  let votes = [];
  let verdict = null;
  try { members = JSON.parse(r.members_json || '[]'); } catch { members = []; }
  try { votes = JSON.parse(r.votes_json || '[]'); } catch { votes = []; }
  try { verdict = r.verdict_json ? JSON.parse(r.verdict_json) : null; } catch { verdict = null; }
  return {
    round_id: r.round_id,
    room_id: r.room_id || null,
    topic: r.topic,
    members,
    votes,
    verdict,
    dispatched: parseConsensusJson(r.dispatched_json, []),
    synced_task_ids: parseConsensusJson(r.synced_task_ids_json, []),
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/**
 * Extract a structured consensus vote JSON object from a completed agent's reply text
 * (supporting fenced ```json blocks or balanced JSON objects containing `"stance"`).
 * Never fabricates a vote from ambiguous prose.
 */
export function extractVoteFromText(text) {
  const src = String(text || '');
  if (!src.trim()) return null;

  const tryParse = (candidate) => {
    try {
      const obj = JSON.parse(candidate);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const st = String(obj.stance || '').trim().toLowerCase();
      if (!VALID_STANCES.has(st)) return null;
      return {
        stance: st,
        confidence: Math.max(0.1, Math.min(1, Number(obj.confidence) || 0.85)),
        rationale: String(obj.rationale || '').slice(0, 600),
        blockers: Array.isArray(obj.blockers) ? obj.blockers.map((b) => String(b).slice(0, 200)).filter(Boolean) : [],
      };
    } catch {
      return null;
    }
  };

  // 1. Prefer fenced ```json ... ``` blocks (take the last valid vote block if multiple exist)
  const fencedMatches = [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(fencedMatches[i][1].trim());
    if (parsed) return parsed;
  }

  // 2. Fallback: scan balanced `{...}` spans containing `"stance"`
  const candidates = [];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < src.length && j - i < 8000; j += 1) {
      const ch = src[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const slice = src.slice(i, j + 1);
          if (/"stance"\s*:/i.test(slice)) candidates.push(slice);
          break;
        }
      }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(candidates[i]);
    if (parsed) return parsed;
  }
  return null;
}

export function computeVerdict(votes = [], expectedMembersCount = 0) {
  const counts = { approve: 0, reject: 0, modify: 0, abstain: 0 };
  const weights = { approve: 0, reject: 0, modify: 0, abstain: 0 };
  const hardBlockers = [];
  const dissenters = [];

  for (const v of votes) {
    const st = VALID_STANCES.has(v.stance) ? v.stance : 'abstain';
    const conf = Math.max(0.1, Math.min(1, Number(v.confidence) || 0.8));
    counts[st] += 1;
    weights[st] += conf;
    for (const b of (Array.isArray(v.blockers) ? v.blockers : [])) {
      const txt = String(b || '').trim();
      if (txt) hardBlockers.push({ member: v.member, blocker: txt });
    }
    if (st === 'reject' || st === 'modify') {
      dissenters.push({ member: v.member, stance: st, rationale: String(v.rationale || '').slice(0, 200) });
    }
  }

  const nonAbstain = votes.length - counts.abstain;
  const requiredQuorum = expectedMembersCount > 0 ? Math.max(1, Math.ceil(expectedMembersCount / 2)) : 1;
  let decision = 'pending';
  if (votes.length > 0 && nonAbstain > 0) {
    if (hardBlockers.length > 0 || counts.reject > 0) {
      decision = counts.reject >= counts.approve ? 'rejected' : 'needs_modification';
    } else if (nonAbstain < requiredQuorum) {
      decision = 'pending_quorum';
    } else if (counts.modify > 0 && counts.modify >= counts.approve) {
      decision = 'needs_modification';
    } else if (counts.approve > 0 && counts.reject === 0 && counts.modify === 0 && hardBlockers.length === 0) {
      decision = expectedMembersCount > 0 && nonAbstain < expectedMembersCount ? 'approved_quorum' : 'approved_unanimous';
    } else if (weights.approve > (weights.reject + weights.modify)) {
      decision = counts.modify > 0 ? 'approved_with_modifications' : 'approved_majority';
    } else {
      decision = 'split_decision';
    }
  }

  const agreementRatio = nonAbstain > 0 ? Math.round((Math.max(counts.approve, counts.reject, counts.modify) / nonAbstain) * 100) / 100 : 0;
  return {
    decision,
    total_votes: votes.length,
    counts,
    weighted_scores: Object.fromEntries(Object.entries(weights).map(([k, val]) => [k, Math.round(val * 100) / 100])),
    agreement_ratio: agreementRatio,
    hard_blockers: hardBlockers,
    dissenters,
    computed_at: new Date().toISOString(),
  };
}

export async function createConsensusRound(db, {
  roundId = null,
  roomId = null,
  topic,
  members = ['agy', 'codex', 'claude', 'dsh', 'muse'],
  projectDir = WORKSPACE_ROOT,
  autoDispatch = false,
} = {}, dispatchDeps = {}) {
  const cleanTopic = String(topic || '').trim().slice(0, 400);
  if (!cleanTopic) throw new Error('Consensus topic is required');
  const memberList = Array.isArray(members)
    ? [...new Set(members.map((m) => String(m).trim()).filter(Boolean))].slice(0, 12)
    : ['agy', 'codex', 'claude', 'dsh', 'muse'];
  if (memberList.length === 0) {
    throw new Error('Consensus round requires at least one valid member');
  }
  const id = roundId
    ? String(roundId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
    : `con_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO consensus_rounds (round_id, room_id, topic, members_json, votes_json, verdict_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, '[]', NULL, 'open', ?, ?)
  `).run(id, roomId || null, cleanTopic, JSON.stringify(memberList), now, now);

  const dispatched = [];
  const desktopVoters = [];
  const statuses = new Map(getMemberStatuses(db).map((s) => [s.member, s]));
  const votePrompt = `Evaluate consensus topic [${id}]: ${cleanTopic}\nRespond with JSON stance ("approve"|"reject"|"modify"|"abstain"), confidence (0-1), rationale, and blockers[].`;

  for (const m of memberList) {
    const agent = getAgent(db, m);
    const st = statuses.get(m);
    const isCliDualReady = agent?.driver === 'claude-dual' && st?.channel === 'claude-cli' && !st?.cli_in_cooldown && !['offline', 'dormant', 'cooldown'].includes(st?.state);
    const isBgDriver = Boolean(agent && agent.enabled && (BACKGROUND_DRIVERS.has(agent.driver) || isCliDualReady));

    if (isBgDriver && autoDispatch === true) {
      if (['offline', 'dormant', 'cooldown', 'unconfigured'].includes(st?.state)) {
        dispatched.push({ member: m, skipped_reason: `state_${st.state}` });
        continue;
      }
      try {
        const res = await dispatchBackgroundTask(db, {
          taskId: `${id}_${m}`.slice(0, 60),
          batchId: id,
          member: m,
          role: 'reviewer',
          projectDir: projectDir || WORKSPACE_ROOT,
          title: `Consensus ${id}: ${cleanTopic.slice(0, 48)}`,
          prompt: votePrompt,
          asyncRun: true,
        }, dispatchDeps);
        dispatched.push({ member: m, task_id: res.task_id, driver: agent.driver });
      } catch (err) {
        dispatched.push({ member: m, skipped_reason: String(err.message || err).slice(0, 120) });
      }
    } else if (agent && (agent.driver === 'desktop-native' || (agent.driver === 'claude-dual' && !isCliDualReady))) {
      desktopVoters.push({
        member: m,
        channel: st?.channel || 'desktop-native',
        state: st?.state || 'unknown',
        sessions: st?.sessions || [],
        suggested_prompt: votePrompt,
        record_handoff_args: {
          batch_id: id,
          member: m,
          role: 'reviewer',
          project_dir: projectDir || WORKSPACE_ROOT,
          title: `Consensus ${id}: ${cleanTopic.slice(0, 48)}`,
        },
      });
    }
  }

  if (dispatched.length > 0) {
    db.prepare('UPDATE consensus_rounds SET dispatched_json = ?, updated_at = ? WHERE round_id = ?')
      .run(JSON.stringify(dispatched), new Date().toISOString(), id);
  }

  logEvent(db, { eventType: 'consensus.created', actor: 'collab-hub', payload: { round_id: id, room_id: roomId || null, members: memberList, dispatched, desktop_voters: desktopVoters.length } });
  return {
    round: parseRoundRow(db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(id)),
    dispatched,
    desktop_voters: desktopVoters,
  };
}

function ingestCompletedTaskVotesSync(db, roundRow) {
  const syncedSet = new Set(parseConsensusJson(roundRow.synced_task_ids_json, []));
  const members = parseConsensusJson(roundRow.members_json, []);
  if (members.length === 0) return { ingested_votes: [], pending_tasks: [] };
  const allowedMembers = new Set(members);
  const rows = db.prepare("SELECT task_id, member, state, result_text FROM tasks WHERE batch_id = ? ORDER BY updated_at ASC").all(roundRow.round_id);
  const ingested = [];
  const pendingTasks = [];
  for (const t of rows) {
    if (!['completed', 'failed', 'cancelled', 'rerouted'].includes(t.state)) {
      pendingTasks.push({ task_id: t.task_id, member: t.member, state: t.state });
      continue;
    }
    if (t.state !== 'completed' || !t.result_text || syncedSet.has(t.task_id)) continue;
    if (!allowedMembers.has(t.member)) continue;
    const parsed = extractVoteFromText(t.result_text);
    if (!parsed) continue;
    const voteRes = recordConsensusVote(db, {
      roundId: roundRow.round_id,
      member: t.member,
      stance: parsed.stance,
      confidence: parsed.confidence,
      rationale: parsed.rationale,
      blockers: parsed.blockers,
      syncTaskId: t.task_id,
    });
    syncedSet.add(t.task_id);
    if (!voteRes?.already_synced) {
      ingested.push({ task_id: t.task_id, member: t.member, stance: parsed.stance, confidence: parsed.confidence });
    }
  }
  return { ingested_votes: ingested, pending_tasks: pendingTasks };
}

/**
 * Poll (optional) and ingest completed task votes (`batch_id = round_id`) back into `consensus_rounds`.
 */
export async function syncConsensusVotesFromTasks(db, roundId, {
  poll = false, waitSec = 0, autoSynthesize = false,
} = {}, dispatchDeps = {}) {
  const row = db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(String(roundId || ''));
  if (!row) throw new Error(`Consensus round not found: ${roundId}`);
  if (poll) {
    const active = db.prepare("SELECT task_id FROM tasks WHERE batch_id = ? AND state NOT IN ('completed','failed','cancelled','rerouted') AND channel != 'desktop-native' LIMIT 1").get(row.round_id);
    if (active) {
      await pollBatchTasks(db, { batchId: row.round_id, waitSec: Math.max(0, Math.min(45, Number(waitSec) || 0)) }, dispatchDeps).catch(() => null);
    }
  }
  const freshRow = db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(row.round_id);
  const { ingested_votes, pending_tasks } = ingestCompletedTaskVotesSync(db, freshRow);
  let round = parseRoundRow(db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(row.round_id));

  if (autoSynthesize && round.status !== 'synthesized') {
    const voted = new Set(round.votes.map((v) => v.member));
    const allVoted = round.members.length > 0 && round.members.every((m) => voted.has(m));
    if (allVoted) {
      round = synthesizeConsensus(db, round.round_id);
    }
  }
  return { round, ingested_votes, pending_tasks };
}

export function syncAllOpenConsensusRounds(db) {
  const openRows = db.prepare("SELECT * FROM consensus_rounds WHERE status = 'open' ORDER BY updated_at DESC LIMIT 20").all();
  let totalIngested = 0;
  const rounds = [];
  for (const r of openRows) {
    const res = ingestCompletedTaskVotesSync(db, r);
    totalIngested += res.ingested_votes.length;
    if (res.ingested_votes.length > 0) rounds.push({ round_id: r.round_id, ingested: res.ingested_votes.length });
  }
  return { checked: openRows.length, ingested_votes: totalIngested, rounds };
}

export function recordConsensusVote(db, {
  roundId, member, stance, confidence = 0.85, rationale = '', blockers = [], syncTaskId = null,
} = {}) {
  const safeMember = String(member || '').trim();
  if (!safeMember) throw new Error('member is required');
  const safeStance = String(stance || '').trim().toLowerCase();
  if (!VALID_STANCES.has(safeStance)) {
    throw new Error(`Invalid stance "${stance}". Use: approve | reject | modify | abstain`);
  }

  let savedRoundId = null;
  let verdict = null;
  let alreadySynced = false;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const row = db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(String(roundId || ''));
    if (!row) throw new Error(`Consensus round not found: ${roundId}`);
    const parsed = parseRoundRow(row);
    if (parsed.members.length === 0 || !parsed.members.includes(safeMember)) {
      throw new Error(`Member "${safeMember}" is not a participant in consensus round ${row.round_id}`);
    }
    if (syncTaskId && parsed.synced_task_ids.includes(String(syncTaskId))) {
      savedRoundId = row.round_id;
      alreadySynced = true;
      db.exec('COMMIT;');
    } else {
      const nextVotes = parsed.votes.filter((v) => v.member !== safeMember);
      nextVotes.push({
        member: safeMember,
        stance: safeStance,
        confidence: Math.max(0.1, Math.min(1, Number(confidence) || 0.85)),
        rationale: String(rationale || '').slice(0, 600),
        blockers: Array.isArray(blockers) ? blockers.map((b) => String(b).slice(0, 200)).filter(Boolean) : [],
        voted_at: new Date().toISOString(),
      });
      verdict = computeVerdict(nextVotes, parsed.members.length);
      const now = new Date().toISOString();
      const nextSynced = syncTaskId
        ? [...new Set([...parsed.synced_task_ids, String(syncTaskId)])]
        : parsed.synced_task_ids;

      db.prepare(`
        UPDATE consensus_rounds
        SET votes_json = ?, verdict_json = ?, synced_task_ids_json = ?, updated_at = ?
        WHERE round_id = ?
      `).run(JSON.stringify(nextVotes), JSON.stringify(verdict), JSON.stringify(nextSynced), now, row.round_id);
      savedRoundId = row.round_id;
      db.exec('COMMIT;');
    }
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  if (!alreadySynced) {
    logEvent(db, { eventType: 'consensus.voted', actor: safeMember, payload: { round_id: savedRoundId, stance: safeStance, decision: verdict.decision } });
  }
  const latest = parseRoundRow(db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(savedRoundId));
  return alreadySynced ? { ...latest, already_synced: true } : latest;
}

export function synthesizeConsensus(db, roundId) {
  const initialRow = db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(String(roundId || ''));
  if (!initialRow) throw new Error(`Consensus round not found: ${roundId}`);
  ingestCompletedTaskVotesSync(db, initialRow);

  let row = null;
  let verdict = null;
  db.exec('BEGIN IMMEDIATE;');
  try {
    row = db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(initialRow.round_id);
    const parsed = parseRoundRow(row);
    verdict = computeVerdict(parsed.votes, parsed.members.length);
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE consensus_rounds
      SET verdict_json = ?, status = 'synthesized', updated_at = ?
      WHERE round_id = ?
    `).run(JSON.stringify(verdict), now, row.round_id);
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  const md = [
    `Consensus Verdict [${row.round_id}]: **${verdict.decision}** (agreement=${verdict.agreement_ratio}, votes=${verdict.total_votes})`,
    `Topic: ${row.topic}`,
    ...(verdict.hard_blockers.length ? ['', 'Hard Blockers:', ...verdict.hard_blockers.map((b) => `- [${b.member}] ${b.blocker}`)] : []),
    ...(verdict.dissenters.length ? ['', 'Dissent / Modifications:', ...verdict.dissenters.map((d) => `- [${d.member}:${d.stance}] ${d.rationale}`)] : []),
  ].join('\n');

  try {
    writeMemoryNote(db, {
      project: row.room_id || 'collab-hub-consensus',
      slug: `consensus-${row.round_id}`,
      title: `Consensus: ${row.topic.slice(0, 60)}`,
      author: 'collab-hub',
      tags: ['consensus', verdict.decision],
      content: md,
    });
  } catch { /* best-effort memory */ }

  if (row.room_id) {
    try {
      appendRoomLog(db, {
        roomId: row.room_id,
        actor: 'collab-hub',
        kind: 'consensus',
        message: `[${row.round_id}] Verdict=${verdict.decision} (${verdict.counts.approve} approve / ${verdict.counts.modify} modify / ${verdict.counts.reject} reject)`,
      });
    } catch { /* room optional */ }
  }

  if (Array.isArray(verdict.hard_blockers) && verdict.hard_blockers.length > 0) {
    for (const b of verdict.hard_blockers.slice(0, 5)) {
      try {
        recordImprovementItem(db, {
          source: 'consensus_blocker',
          category: 'architecture',
          severity: 'high',
          project: row.room_id || '*',
          component: b.member || 'consensus',
          title: `Consensus blocker [${row.round_id}]: ${b.blocker.slice(0, 120)}`,
          evidenceSummary: `Topic: ${row.topic} | Decision: ${verdict.decision}`,
          rootCause: `Raised as hard blocker by ${b.member} during consensus round ${row.round_id}`,
          proposedFix: `Address blocker "${b.blocker}" and re-verify before release.`,
        });
      } catch { /* best-effort capture */ }
    }
  }

  logEvent(db, { eventType: 'consensus.synthesized', actor: 'collab-hub', payload: { round_id: row.round_id, decision: verdict.decision } });
  return parseRoundRow(db.prepare('SELECT * FROM consensus_rounds WHERE round_id = ?').get(row.round_id));
}

export function listConsensusRounds(db, { roomId = null, limit = 20 } = {}) {
  try {
    const lim = Math.max(1, Math.min(100, Number(limit) || 20));
    const rows = roomId
      ? db.prepare('SELECT * FROM consensus_rounds WHERE room_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(roomId), lim)
      : db.prepare('SELECT * FROM consensus_rounds ORDER BY updated_at DESC LIMIT ?').all(lim);
    return rows.map(parseRoundRow);
  } catch {
    return [];
  }
}
