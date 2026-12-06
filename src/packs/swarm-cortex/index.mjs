import { randomUUID } from 'node:crypto';
import { makeError, nowIso, runInTx } from '../../kernel/util.mjs';
import { evaluateSwarmAdmission } from './admission.mjs';
import {
  buildMentionGraph, checkSwarmLiveness, postToSwarmBoard, readSwarmBoard, setSwarmMemberState,
} from './board-monitor.mjs';
import {
  SWARM_MODES, clampSwarmConfig, ensureSwarmSchema, normalizeHandle, parseMemberRow,
  parseTicketRow, requireSwarmDb, scrubBoardBody, scrubInlineText, swarmTablesExist, upsertMemberRow,
} from './schema.mjs';
import {
  claimNextSwarmTicket, fanoutSwarmShards, landVerifiedTicket, recordVerifierVerdict,
  submitTicketForReview, validateShardsInput,
} from './tickets.mjs';

const VALID_MODES = new Set(SWARM_MODES);

export function createSwarmRun(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:create');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || `sw_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`).trim();
  if (!/^[a-zA-Z0-9._-]{2,64}$/.test(swarmId)) throw makeError('INVALID_SWARM_ID', `Invalid swarm_id: ${swarmId}`);
  if (db.prepare('SELECT 1 FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId)) {
    throw makeError('SWARM_ALREADY_EXISTS', `Swarm run already exists: ${swarmId}`, { statusCode: 409 });
  }
  // Pre-validate shards before inserting run so invalid input never leaves an orphaned swarm
  if (Array.isArray(payload.shards) && payload.shards.length > 0) {
    validateShardsInput(payload.shards);
  }
  const title = scrubInlineText(payload.title || 'Untitled Swarm', 140) || 'Untitled Swarm';
  const goal = scrubInlineText(payload.goal || '', 1200);
  const projectDir = scrubInlineText(payload.project_dir || '', 260);
  const coordinator = normalizeHandle(payload.coordinator || 'coordinator', 'coordinator', { rejectReserved: true });
  const mode = VALID_MODES.has(payload.mode) ? payload.mode : 'swarm';
  const { maxCompactions, stallThresholdSec } = clampSwarmConfig(payload.max_compactions, payload.stall_threshold_sec);
  const ts = nowIso();

  const pendingEvents = [];
  const deferredOnEvent = typeof payload.onEvent === 'function'
    ? (evType, evPayload) => pendingEvents.push([evType, evPayload])
    : null;
  let fanout = null;
  runInTx(db, () => {
    db.prepare(`
      INSERT INTO p_swarm_runs (
        swarm_id, title, goal, project_dir, coordinator, mode, status,
        max_compactions, stall_threshold_sec, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(swarmId, title, goal, projectDir, coordinator, mode, maxCompactions, stallThresholdSec, ts, ts, ts);

    upsertMemberRow(db, swarmId, { handle: coordinator, role: 'coordinator', provider: payload.coordinator_provider || 'agy', workspace_mode: 'inherit', state: 'waiting' }, ts);
    if (payload.auto_add_monitor !== false) {
      upsertMemberRow(db, swarmId, { handle: 'monitor', role: 'monitor', provider: 'kernel', workspace_mode: 'inherit', state: 'waiting' }, ts);
    }
    for (const m of Array.isArray(payload.members) ? payload.members : []) upsertMemberRow(db, swarmId, m, ts);
    if (goal) {
      postToSwarmBoard({ db, swarm_id: swarmId, sender: coordinator, kind: 'brief', mentions: [], body: `[goal] ${title}: ${goal}`, onEvent: deferredOnEvent });
    }
    if (Array.isArray(payload.shards) && payload.shards.length > 0) {
      fanout = fanoutSwarmShards({
        db, swarm_id: swarmId, shards: payload.shards,
        auto_add_verifier: payload.auto_add_verifier !== false,
        verifier_provider: payload.verifier_provider,
        onEvent: deferredOnEvent,
      });
    }
  });
  for (const [evType, evPayload] of pendingEvents) {
    try { payload.onEvent(evType, evPayload); } catch (err) { void err; }
  }
  return { ok: true, swarm: getSwarmStatus({ db, swarm_id: swarmId }).swarm, fanout };
}

export function swapOrSalvageMember(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:lifecycle');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  const handle = normalizeHandle(payload.handle, 'handle');
  const action = String(payload.action || 'swap').trim().toLowerCase();
  const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
  if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
  const member = parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle));
  if (!member) throw makeError('SWARM_MEMBER_NOT_FOUND', `Member ${handle} not found in swarm ${swarmId}`, { statusCode: 404 });
  const ts = nowIso();

  if (action === 'retire') {
    if (handle === run.coordinator) {
      throw makeError('COORDINATOR_RETIRE_FORBIDDEN', `Cannot retire active coordinator "${handle}"; use action="salvage" to replace it`, { statusCode: 409 });
    }
    const reopened = runInTx(db, () => {
      db.prepare("UPDATE p_swarm_members SET state = 'retired', updated_at = ? WHERE swarm_id = ? AND handle = ?").run(ts, swarmId, handle);
      const activeTks = db.prepare("SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND assignee = ? AND status IN ('claimed','in_review')").all(swarmId, handle).map(parseTicketRow);
      for (const tk of activeTks) {
        const priors = [...new Set([...tk.prior_assignees, handle])];
        db.prepare("UPDATE p_swarm_tickets SET status = 'open', assignee = '', prior_assignees_json = ?, updated_at = ? WHERE swarm_id = ? AND ticket_id = ?")
          .run(JSON.stringify(priors), ts, swarmId, tk.ticket_id);
      }
      if (member.role === 'verifier') {
        db.prepare("UPDATE p_swarm_tickets SET verifier = '', updated_at = ? WHERE swarm_id = ? AND verifier = ? AND status NOT IN ('landed','failed')")
          .run(ts, swarmId, handle);
      }
      return activeTks.map((t) => t.ticket_id);
    });
    postToSwarmBoard({
      db, swarm_id: swarmId, sender: run.coordinator, kind: 'signal',
      body: `[retire] ${handle} retired (${scrubInlineText(payload.reason || 'completed', 120)})${reopened.length ? `; reopened: ${reopened.join(',')}` : ''}`,
      onEvent: payload.onEvent,
    });
    return {
      ok: true, action: 'retire', reopened_tickets: reopened,
      member: parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle)),
    };
  }

  if (action === 'swap') {
    const newProvider = String(payload.new_provider || member.provider).trim().toLowerCase();
    const rawNewModel = payload.new_model !== undefined && payload.new_model !== null && String(payload.new_model).trim() !== ''
      ? String(payload.new_model)
      : (member.model || '');
    const newModel = scrubInlineText(rawNewModel, 80);
    const updatedMember = runInTx(db, () => {
      const cur = parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle));
      if (!cur || !['waiting', 'quota_paused'].includes(cur.state)) {
        throw makeError('SWAP_REQUIRES_PAUSED_OR_WAITING', `Member ${handle} must be waiting or quota_paused to hot-swap (got ${cur?.state || 'missing'})`, { statusCode: 409 });
      }
      const upd = db.prepare("UPDATE p_swarm_members SET provider = ?, model = ?, state = 'working', heartbeat_at = ?, updated_at = ? WHERE swarm_id = ? AND handle = ? AND state IN ('waiting', 'quota_paused')")
        .run(newProvider, newModel, ts, ts, swarmId, handle);
      if (!upd.changes) throw makeError('SWAP_REQUIRES_PAUSED_OR_WAITING', `Concurrent state change prevented swap for ${handle}`, { statusCode: 409 });
      return parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle));
    });
    postToSwarmBoard({
      db, swarm_id: swarmId, sender: run.coordinator, kind: 'quota_swap', mentions: [handle],
      body: `[swap] @${handle} moved ${member.provider}->${newProvider}${newModel ? `(${newModel})` : ''} keeping worktree (${scrubInlineText(payload.reason || 'quota/capacity', 120)})`,
      onEvent: payload.onEvent,
    });
    return { ok: true, action: 'swap', previous_provider: member.provider, member: updatedMember };
  }

  if (action === 'salvage') {
    if (member.state === 'retired' || member.state === 'killed') throw makeError('MEMBER_ALREADY_RETIRED', `Member ${handle} is already ${member.state}`, { statusCode: 409 });
    const replacementHandle = normalizeHandle(payload.replacement_handle || `${handle.slice(0, 26)}-v2`, 'replacement_handle', { rejectReserved: true });
    if (replacementHandle === handle) throw makeError('INVALID_REPLACEMENT_HANDLE', 'replacement_handle must differ from handle', { statusCode: 400 });
    const newProvider = String(payload.new_provider || member.provider).trim().toLowerCase();
    const scrubbed = scrubBoardBody(payload.progress_summary || 'Salvaged partial worktree progress.', { kind: 'salvage' });
    const isCoord = handle === run.coordinator;
    const replacement = runInTx(db, () => {
      if (db.prepare('SELECT 1 FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, replacementHandle)) {
        throw makeError('SWARM_MEMBER_ALREADY_EXISTS', `Replacement handle "${replacementHandle}" already exists in swarm ${swarmId}`, { statusCode: 409 });
      }
      db.prepare("UPDATE p_swarm_members SET state = 'retired', updated_at = ? WHERE swarm_id = ? AND handle = ?").run(ts, swarmId, handle);
      const rep = upsertMemberRow(db, swarmId, {
        handle: replacementHandle, role: member.role, provider: newProvider, model: payload.new_model || '',
        workspace_mode: member.workspace_mode, worktree_path: member.worktree_path || '', owned_paths: member.owned_paths,
        state: isCoord ? 'waiting' : 'working', meta: { salvaged_from: handle },
      }, ts);
      if (isCoord) db.prepare('UPDATE p_swarm_runs SET coordinator = ?, updated_at = ? WHERE swarm_id = ?').run(replacementHandle, ts, swarmId);
      const tks = db.prepare("SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND assignee = ? AND status IN ('claimed','in_review')").all(swarmId, handle).map(parseTicketRow);
      for (const tk of tks) {
        const priors = [...new Set([...tk.prior_assignees, handle])];
        db.prepare("UPDATE p_swarm_tickets SET assignee = ?, prior_assignees_json = ?, salvage_context = ?, attempt_count = attempt_count + 1, updated_at = ? WHERE swarm_id = ? AND ticket_id = ?")
          .run(replacementHandle, JSON.stringify(priors), scrubbed.body, ts, swarmId, tk.ticket_id);
      }
      if (member.role === 'verifier') {
        db.prepare("UPDATE p_swarm_tickets SET verifier = ?, updated_at = ? WHERE swarm_id = ? AND verifier = ? AND status NOT IN ('landed','failed')")
          .run(replacementHandle, ts, swarmId, handle);
      }
      return rep;
    });
    postToSwarmBoard({
      db, swarm_id: swarmId, sender: isCoord ? replacementHandle : run.coordinator, kind: 'salvage', mentions: [replacementHandle],
      body: `[salvage] @${replacementHandle} replaced ${handle} (${newProvider}). Context: ${scrubbed.body.slice(0, 240)}`,
      onEvent: payload.onEvent,
    });
    return { ok: true, action: 'salvage', retired_handle: handle, replacement };
  }
  throw makeError('UNSUPPORTED_LIFECYCLE_ACTION', `Unsupported member lifecycle action: ${action}`);
}

export function getSwarmStatus(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:lifecycle');
  if (!swarmTablesExist(db)) {
    if (payload.swarm_id) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${payload.swarm_id}`, { statusCode: 404 });
    return { ok: true, runs: [], swarm: null };
  }
  if (!payload.swarm_id) {
    const runs = db.prepare('SELECT * FROM p_swarm_runs ORDER BY updated_at DESC LIMIT 100').all();
    return {
      ok: true,
      runs: runs.map((r) => {
        const mc = db.prepare("SELECT state, COUNT(*) AS cnt FROM p_swarm_members WHERE swarm_id = ? AND role != 'monitor' GROUP BY state").all(r.swarm_id);
        const tc = db.prepare('SELECT status, COUNT(*) AS cnt FROM p_swarm_tickets WHERE swarm_id = ? GROUP BY status').all(r.swarm_id);
        return { ...r, member_counts: Object.fromEntries(mc.map((x) => [x.state, Number(x.cnt)])), ticket_counts: Object.fromEntries(tc.map((x) => [x.status, Number(x.cnt)])) };
      }),
    };
  }
  const swarmId = String(payload.swarm_id).trim();
  const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
  if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
  const members = db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? ORDER BY role ASC, handle ASC').all(swarmId).map(parseMemberRow);
  const tickets = db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? ORDER BY created_at ASC').all(swarmId).map(parseTicketRow);
  const board = readSwarmBoard({ db, swarm_id: swarmId, reader: payload.reader || null, mode: payload.mode || 'summary', limit: payload.limit ?? 80 });
  const liveness = checkSwarmLiveness({ db, swarm_id: swarmId, now_ms: payload.now_ms });
  const graph = buildMentionGraph({ db, swarm_id: swarmId, up_to_post_id: payload.up_to_post_id });
  return { ok: true, swarm: { ...run, members, tickets, board, liveness, mention_graph: graph } };
}

export function handleSwarmLifecycle(payload = {}) {
  const act = String(payload.action || 'status').trim().toLowerCase();
  if (act === 'list' || act === 'status') return getSwarmStatus(payload);
  if (act === 'replay') return buildMentionGraph(payload);
  if (act === 'set_state') return setSwarmMemberState(payload);
  if (['swap', 'salvage', 'retire'].includes(act)) return swapOrSalvageMember({ ...payload, action: act });
  throw makeError('UNSUPPORTED_LIFECYCLE_ACTION', `Unsupported swarm-cortex:lifecycle action: ${act}`);
}

export function registerPack({ registerCapability }) {
  registerCapability('swarm-cortex:admit', evaluateSwarmAdmission, { privileged: false });
  registerCapability('swarm-cortex:create', createSwarmRun, { privileged: false });
  registerCapability('swarm-cortex:fanout', fanoutSwarmShards, { privileged: false });
  registerCapability('swarm-cortex:post', postToSwarmBoard, { privileged: false });
  registerCapability('swarm-cortex:board', readSwarmBoard, { privileged: false });
  registerCapability('swarm-cortex:claim-next', claimNextSwarmTicket, { privileged: false });
  registerCapability('swarm-cortex:verify-ticket', recordVerifierVerdict, { privileged: false });
  registerCapability('swarm-cortex:land-ticket', landVerifiedTicket, { privileged: false });
  registerCapability('swarm-cortex:monitor', checkSwarmLiveness, { privileged: false });
  registerCapability('swarm-cortex:lifecycle', handleSwarmLifecycle, { privileged: false });
}

export { claimNextSwarmTicket, fanoutSwarmShards, landVerifiedTicket, recordVerifierVerdict, submitTicketForReview };
