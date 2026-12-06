import { randomUUID } from 'node:crypto';
import { makeError, nowIso, runInTx } from '../../kernel/util.mjs';
import { pickCrossFamilyVerifier } from './admission.mjs';
import { postToSwarmBoard } from './board-monitor.mjs';
import {
  PROVIDER_FAMILIES, buildVerifyReceipt, ensureSwarmSchema, normalizeHandle,
  normalizePathList, parseMemberRow, parseTicketRow, pathsOverlap, requireSwarmDb,
  scrubInlineText, upsertMemberRow,
} from './schema.mjs';

export function validateShardsInput(shards, existingTicketIds = new Set()) {
  if (!Array.isArray(shards) || !shards.length) throw makeError('SHARDS_REQUIRED', 'shards array must be non-empty');
  if (shards.length > 32) throw makeError('SHARDS_LIMIT', 'At most 32 shards per fanout call');
  const normalized = [];
  const batchIds = new Set();
  for (let i = 0; i < shards.length; i += 1) {
    const sh = shards[i] || {};
    const ticketId = String(sh.ticket_id || `tk_${randomUUID().slice(0, 8)}`).trim();
    if (!/^[a-zA-Z0-9._-]{2,64}$/.test(ticketId)) throw makeError('INVALID_TICKET_ID', `Invalid ticket_id: ${ticketId}`);
    if (batchIds.has(ticketId) || existingTicketIds.has(ticketId)) {
      throw makeError('TICKET_ALREADY_EXISTS', `Duplicate ticket_id: ${ticketId}`, { statusCode: 409 });
    }
    batchIds.add(ticketId);
    const ownedPaths = normalizePathList(sh.owned_paths, { strict: true });
    const dependsOn = Array.isArray(sh.depends_on)
      ? [...new Set(sh.depends_on.map((d) => String(d).trim()).filter(Boolean))]
      : [];
    if (dependsOn.includes(ticketId)) throw makeError('INVALID_TICKET_DEPENDENCY', `Ticket ${ticketId} cannot depend on itself`);
    const handle = sh.handle ? normalizeHandle(sh.handle, 'shard.handle', { rejectReserved: true }) : null;
    normalized.push({
      ticketId,
      title: scrubInlineText(sh.title || `Shard ${i + 1}`, 140) || `Shard ${i + 1}`,
      spec: scrubInlineText(sh.slice_spec || sh.brief || sh.title || `Shard ${i + 1}`, 2000),
      ownedPaths,
      dependsOn,
      verifier: sh.verifier ? normalizeHandle(sh.verifier, 'shard.verifier') : '',
      handle,
      role: sh.role || 'author',
      provider: String(sh.provider || 'codex').trim().toLowerCase(),
      model: scrubInlineText(sh.model || '', 80),
      workspace_mode: sh.workspace_mode || 'share',
    });
  }
  const known = new Set([...existingTicketIds, ...batchIds]);
  const adj = new Map(normalized.map((s) => [s.ticketId, s.dependsOn]));
  for (const s of normalized) {
    for (const dep of s.dependsOn) {
      if (!known.has(dep)) throw makeError('INVALID_TICKET_DEPENDENCY', `Ticket ${s.ticketId} depends on unknown ticket "${dep}"`);
    }
  }
  // Cycle detection via DFS coloring (0=unvisited, 1=visiting, 2=done)
  const color = new Map();
  const visit = (id) => {
    color.set(id, 1);
    for (const dep of adj.get(id) || []) {
      if (!adj.has(dep)) continue;
      if (color.get(dep) === 1) throw makeError('INVALID_TICKET_DEPENDENCY', `Dependency cycle detected involving ticket "${dep}"`);
      if (!color.get(dep)) visit(dep);
    }
    color.set(id, 2);
  };
  for (const s of normalized) if (!color.get(s.ticketId)) visit(s.ticketId);
  return normalized;
}

export function fanoutSwarmShards(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:fanout');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
  if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
  if (run.status === 'retired') throw makeError('SWARM_RETIRED', `Swarm ${swarmId} is retired`, { statusCode: 409 });

  const existingIds = new Set(db.prepare('SELECT ticket_id FROM p_swarm_tickets WHERE swarm_id = ?').all(swarmId).map((r) => r.ticket_id));
  const validated = validateShardsInput(payload.shards, existingIds);
  const ts = nowIso();
  const createdTickets = [];
  const createdMembers = [];
  const authorProviders = [];

  runInTx(db, () => {
    if (run.status === 'completed') {
      db.prepare("UPDATE p_swarm_runs SET status = 'active', updated_at = ? WHERE swarm_id = ?").run(ts, swarmId);
    }
    for (const sh of validated) {
      if (sh.handle) {
        const existingMember = parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, sh.handle));
        if (existingMember && existingMember.role !== sh.role) {
          throw makeError('SWARM_MEMBER_ROLE_CONFLICT', `Handle "${sh.handle}" already exists with role "${existingMember.role}"`, { statusCode: 409 });
        }
        if (existingMember && ['retired', 'killed'].includes(existingMember.state)) {
          throw makeError('SWARM_MEMBER_RETIRED', `Handle "${sh.handle}" is ${existingMember.state} and cannot be reassigned by fanout`, { statusCode: 409 });
        }
        authorProviders.push(sh.provider);
        const mergedPaths = existingMember ? normalizePathList([...existingMember.owned_paths, ...sh.ownedPaths]) : sh.ownedPaths;
        const preserveState = existingMember && ['working', 'quota_paused'].includes(existingMember.state) ? existingMember.state : 'waiting';
        createdMembers.push(upsertMemberRow(db, swarmId, {
          handle: sh.handle, role: sh.role, provider: existingMember?.provider || sh.provider,
          model: sh.model || existingMember?.model || '', workspace_mode: sh.workspace_mode,
          worktree_path: existingMember?.worktree_path || '', owned_paths: mergedPaths, state: preserveState,
          meta: existingMember?.meta || {},
        }, ts));
      }
      db.prepare(`
        INSERT INTO p_swarm_tickets (
          ticket_id, swarm_id, title, slice_spec, owned_paths_json, depends_on_json, prior_assignees_json,
          status, verifier, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', 'open', ?, ?, ?)
      `).run(sh.ticketId, swarmId, sh.title, sh.spec, JSON.stringify(sh.ownedPaths), JSON.stringify(sh.dependsOn), sh.verifier, ts, ts);
      createdTickets.push(parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, sh.ticketId)));
    }

    if (payload.auto_add_verifier !== false) {
      const existingVer = db.prepare("SELECT handle FROM p_swarm_members WHERE swarm_id = ? AND role = 'verifier' AND state NOT IN ('retired','killed')").all(swarmId);
      let verHandle = existingVer[0]?.handle || null;
      if (!verHandle) {
        const taken = new Set(db.prepare('SELECT handle FROM p_swarm_members WHERE swarm_id = ?').all(swarmId).map((r) => r.handle));
        let candidate = 'verifier';
        for (let n = 2; taken.has(candidate); n += 1) candidate = `verifier-${n}`;
        const verProv = String(payload.verifier_provider || pickCrossFamilyVerifier(authorProviders)).toLowerCase();
        const verMember = upsertMemberRow(db, swarmId, {
          handle: candidate, role: 'verifier', provider: verProv, workspace_mode: 'inherit', state: 'waiting',
          meta: { read_only: true, cross_family_for: [...new Set(authorProviders)] },
        }, ts);
        createdMembers.push(verMember);
        verHandle = verMember.handle;
      }
      db.prepare("UPDATE p_swarm_tickets SET verifier = ? WHERE swarm_id = ? AND verifier = ''").run(verHandle, swarmId);
      for (let i = 0; i < createdTickets.length; i += 1) {
        if (!createdTickets[i].verifier) {
          createdTickets[i] = parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, createdTickets[i].ticket_id));
        }
      }
    }
  });

  const mentions = createdMembers.filter((m) => m.role === 'author').map((m) => m.handle);
  if (mentions.length) {
    postToSwarmBoard({
      db, swarm_id: swarmId, sender: run.coordinator, kind: 'brief', mentions,
      body: `[fanout] ${createdTickets.length} shard(s) ready: ${createdTickets.map((t) => `${t.ticket_id}(${t.title})`).join(', ')}`,
      onEvent: payload.onEvent,
    });
  }
  return { ok: true, swarm_id: swarmId, tickets: createdTickets, members: createdMembers };
}

export function claimNextSwarmTicket(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:claim-next');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  const handle = normalizeHandle(payload.handle, 'handle');
  const ts = nowIso();

  const claimed = runInTx(db, () => {
    const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
    if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
    if (run.status !== 'active') throw makeError('SWARM_NOT_ACTIVE', `Swarm ${swarmId} is ${run.status} and cannot accept claims`, { statusCode: 409 });
    const member = db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle);
    if (!member) throw makeError('SWARM_MEMBER_NOT_FOUND', `Member ${handle} not found in swarm ${swarmId}`, { statusCode: 404 });
    if (['retired', 'killed', 'quota_paused'].includes(member.state)) {
      throw makeError('MEMBER_NOT_CLAIMABLE', `Member ${handle} in state ${member.state} cannot claim tickets`, { statusCode: 409 });
    }
    const allTickets = db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? ORDER BY created_at ASC').all(swarmId).map(parseTicketRow);
    const byId = new Map(allTickets.map((t) => [t.ticket_id, t]));
    const activeOwned = allTickets
      .filter((t) => ['claimed', 'in_review', 'verified'].includes(t.status))
      .flatMap((t) => (t.owned_paths.length ? t.owned_paths : ['*']));
    const wantedId = payload.ticket_id ? String(payload.ticket_id).trim() : null;

    const candidate = allTickets.find((t) => {
      if (t.status !== 'open') return false;
      if (wantedId && t.ticket_id !== wantedId) return false;
      const depsOk = t.depends_on.every((d) => byId.get(d)?.status === 'landed');
      if (!depsOk) return false;
      const effPaths = t.owned_paths.length ? t.owned_paths : ['*'];
      if (activeOwned.length && pathsOverlap(effPaths, activeOwned)) return false;
      return true;
    });
    if (!candidate) return null;

    const wt = scrubInlineText(payload.worktree_path || member.worktree_path || '', 240);
    const br = scrubInlineText(payload.branch_name || `swarm/${swarmId}/${candidate.ticket_id}`, 120);
    const upd = db.prepare(`
      UPDATE p_swarm_tickets
      SET status = 'claimed', assignee = ?, worktree_path = ?, branch_name = ?, attempt_count = attempt_count + 1, updated_at = ?
      WHERE swarm_id = ? AND ticket_id = ? AND status = 'open'
    `).run(handle, wt, br, ts, swarmId, candidate.ticket_id);
    if (!upd.changes) return null;
    db.prepare("UPDATE p_swarm_members SET state = 'working', worktree_path = ?, heartbeat_at = ?, updated_at = ? WHERE swarm_id = ? AND handle = ?")
      .run(wt, ts, ts, swarmId, handle);
    return parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, candidate.ticket_id));
  });

  if (!claimed) {
    db.prepare("UPDATE p_swarm_members SET state = 'waiting', updated_at = ? WHERE swarm_id = ? AND handle = ? AND state = 'working'").run(ts, swarmId, handle);
    return { ok: true, claimed: false, ticket: null, reason: 'no_ready_conflict_free_ticket' };
  }
  postToSwarmBoard({
    db, swarm_id: swarmId, sender: handle, kind: 'signal', ticket_id: claimed.ticket_id,
    body: `[claim] ${claimed.ticket_id} (${claimed.title}) paths=${claimed.owned_paths.join(',') || '*'}`,
    onEvent: payload.onEvent,
  });
  return { ok: true, claimed: true, ticket: claimed };
}

export function submitTicketForReview(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:verify-ticket');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  const ticketId = String(payload.ticket_id || '').trim();
  const author = normalizeHandle(payload.author || payload.handle, 'author');
  const ts = nowIso();

  const { ticket, verifier } = runInTx(db, () => {
    const cur = parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, ticketId));
    if (!cur) throw makeError('TICKET_NOT_FOUND', `Ticket not found: ${ticketId}`, { statusCode: 404 });
    if (cur.status !== 'claimed') throw makeError('TICKET_NOT_CLAIMED', `Ticket ${ticketId} must be claimed to submit for review (got ${cur.status})`, { statusCode: 409 });
    if (cur.assignee !== author) {
      throw makeError('NOT_TICKET_ASSIGNEE', `Only assignee ${cur.assignee} may submit ${ticketId} for review`, { statusCode: 403 });
    }
    const curVerActive = cur.verifier
      ? Boolean(db.prepare("SELECT 1 FROM p_swarm_members WHERE swarm_id = ? AND handle = ? AND role = 'verifier' AND state NOT IN ('retired','killed')").get(swarmId, cur.verifier))
      : false;
    const ver = curVerActive
      ? cur.verifier
      : (db.prepare("SELECT handle FROM p_swarm_members WHERE swarm_id = ? AND role = 'verifier' AND state NOT IN ('retired','killed') LIMIT 1").get(swarmId)?.handle || '');
    if (!ver) throw makeError('VERIFIER_NOT_ASSIGNED', `No active verifier available in swarm ${swarmId}`, { statusCode: 409 });
    const upd = db.prepare("UPDATE p_swarm_tickets SET status = 'in_review', verifier = ?, verify_status = 'pending', updated_at = ? WHERE swarm_id = ? AND ticket_id = ? AND status = 'claimed'")
      .run(ver, ts, swarmId, ticketId);
    if (!upd.changes) throw makeError('TICKET_STATE_CONFLICT', `Concurrent state change on ticket ${ticketId}`, { statusCode: 409 });
    db.prepare("UPDATE p_swarm_members SET state = 'waiting', turns_completed = turns_completed + 1, updated_at = ? WHERE swarm_id = ? AND handle = ?")
      .run(ts, swarmId, author);
    return { ticket: parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, ticketId)), verifier: ver };
  });

  const filesText = normalizePathList(payload.files_modified).slice(0, 6).join(', ');
  const postRes = postToSwarmBoard({
    db, swarm_id: swarmId, sender: author, kind: 'handoff', mentions: [verifier], ticket_id: ticketId,
    body: `[review] @${verifier} ${ticketId} ready. ${scrubInlineText(payload.diff_summary || '', 220)}${filesText ? ` | files: ${filesText}` : ''}`,
    onEvent: payload.onEvent,
  });
  return { ok: true, ticket, woken_members: postRes.woken_members };
}

export function recordVerifierVerdict(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:verify-ticket');
  ensureSwarmSchema(db);
  if (payload.action === 'submit_review') return submitTicketForReview(payload);
  const swarmId = String(payload.swarm_id || '').trim();
  const ticketId = String(payload.ticket_id || '').trim();
  const verifier = normalizeHandle(payload.verifier || payload.handle, 'verifier');
  const verdict = String(payload.verdict || '').trim().toLowerCase();
  if (!['pass', 'fail'].includes(verdict)) throw makeError('INVALID_VERDICT', 'verdict must be "pass" or "fail"');
  const requireCrossFamily = payload.require_cross_family !== false;
  const ts = nowIso();

  const { run, ticket, receipt, verProvider, crossFamily } = runInTx(db, () => {
    const r = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
    const tk = parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, ticketId));
    if (!r || !tk) throw makeError('TICKET_NOT_FOUND', `Ticket ${ticketId} not found in swarm ${swarmId}`, { statusCode: 404 });
    if (tk.status !== 'in_review') throw makeError('TICKET_NOT_IN_REVIEW', `Ticket ${ticketId} must be in_review to verify (got ${tk.status})`, { statusCode: 409 });

    const forbiddenAuthors = new Set([tk.assignee, ...tk.prior_assignees].filter(Boolean));
    if (forbiddenAuthors.has(verifier)) {
      throw makeError('SELF_VERIFY_FORBIDDEN', `Anti-self-approval gate: author ${verifier} cannot verify own or prior ticket ${ticketId}`, { statusCode: 403 });
    }
    const verRow = parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, verifier));
    if (!verRow || verRow.role !== 'verifier' || ['retired', 'killed'].includes(verRow.state)) {
      throw makeError('VERIFIER_ROLE_REQUIRED', `Handle "${verifier}" must be an active member with role="verifier"`, { statusCode: 403 });
    }
    if (tk.verifier && tk.verifier !== verifier) {
      throw makeError('VERIFIER_MISMATCH', `Ticket ${ticketId} is assigned to verifier "${tk.verifier}", not "${verifier}"`, { statusCode: 403 });
    }

    const authRow = tk.assignee ? parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, tk.assignee)) : null;
    const prov = verRow.provider;
    const authProv = authRow?.provider || '';
    const xf = !authProv || (PROVIDER_FAMILIES[prov] || prov) !== (PROVIDER_FAMILIES[authProv] || authProv);
    if (requireCrossFamily && !xf) {
      throw makeError('CROSS_FAMILY_REQUIRED', `Verifier provider ${prov} shares family with author provider ${authProv}`, { statusCode: 409 });
    }

    const rc = buildVerifyReceipt({
      swarmId, ticketId, verifier, provider: prov, verdict,
      summary: payload.summary, checksPassed: verdict === 'pass' && payload.checks_passed !== false, testCmd: payload.test_cmd,
    });
    const nextStatus = verdict === 'pass' ? 'verified' : 'claimed';
    const upd = db.prepare(`
      UPDATE p_swarm_tickets
      SET status = ?, verifier = ?, verify_status = ?, verify_receipt_json = ?, verify_actor = ?, verify_provider = ?, updated_at = ?
      WHERE swarm_id = ? AND ticket_id = ? AND status = 'in_review'
    `).run(nextStatus, verifier, verdict, JSON.stringify(rc), verifier, prov, ts, swarmId, ticketId);
    if (!upd.changes) throw makeError('TICKET_STATE_CONFLICT', `Concurrent state change on ticket ${ticketId}`, { statusCode: 409 });
    db.prepare("UPDATE p_swarm_members SET state = 'waiting', turns_completed = turns_completed + 1, updated_at = ? WHERE swarm_id = ? AND handle = ?")
      .run(ts, swarmId, verifier);
    return {
      run: r,
      ticket: parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, ticketId)),
      receipt: rc, verProvider: prov, crossFamily: xf,
    };
  });

  const wakeTarget = verdict === 'pass' ? run.coordinator : (ticket.assignee || run.coordinator);
  const postRes = postToSwarmBoard({
    db, swarm_id: swarmId, sender: verifier, kind: 'verify', mentions: [wakeTarget], ticket_id: ticketId,
    body: `[verify:${verdict.toUpperCase()}] @${wakeTarget} ${ticketId} (${verProvider}${crossFamily ? '/cross-family' : '/same-family'}) ${receipt.summary.slice(0, 240)}`,
    onEvent: payload.onEvent,
  });
  return { ok: true, cross_family: crossFamily, receipt, ticket, woken_members: postRes.woken_members };
}

export function landVerifiedTicket(payload = {}) {
  const db = requireSwarmDb(payload, 'swarm-cortex:land-ticket');
  ensureSwarmSchema(db);
  const swarmId = String(payload.swarm_id || '').trim();
  const ticketId = String(payload.ticket_id || '').trim();
  const ts = nowIso();

  const { actor, ticket, allDone } = runInTx(db, () => {
    const run = db.prepare('SELECT * FROM p_swarm_runs WHERE swarm_id = ?').get(swarmId);
    if (!run) throw makeError('SWARM_NOT_FOUND', `Swarm run not found: ${swarmId}`, { statusCode: 404 });
    const resolvedActor = normalizeHandle(payload.actor || run.coordinator, 'actor');
    const actorRow = db.prepare('SELECT state FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, resolvedActor);
    if (!actorRow) throw makeError('SWARM_SENDER_NOT_MEMBER', `Actor "${resolvedActor}" is not a registered member of swarm ${swarmId}`, { statusCode: 403 });
    if (['retired', 'killed'].includes(actorRow.state)) throw makeError('SWARM_SENDER_RETIRED', `Actor "${resolvedActor}" is ${actorRow.state}`, { statusCode: 403 });
    const tk = parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, ticketId));
    if (!tk) throw makeError('TICKET_NOT_FOUND', `Ticket ${ticketId} not found in swarm ${swarmId}`, { statusCode: 404 });
    const forbidden = new Set([tk.assignee, ...tk.prior_assignees].filter(Boolean));
    if (tk.status !== 'verified' || tk.verify_status !== 'pass' || !tk.verify_actor || forbidden.has(tk.verify_actor)) {
      throw makeError('VERIFIER_PASS_REQUIRED', `Cannot land ${ticketId}: independent verifier PASS receipt is required before merge`, { statusCode: 409 });
    }
    if (payload.require_rebased !== false && payload.rebased_on_main !== true) {
      throw makeError('REBASE_REQUIRED', `Cannot land ${ticketId}: must rebase on latest main before landing (set rebased_on_main: true)`, { statusCode: 409 });
    }
    const upd = db.prepare("UPDATE p_swarm_tickets SET status = 'landed', updated_at = ? WHERE swarm_id = ? AND ticket_id = ? AND status = 'verified'")
      .run(ts, swarmId, ticketId);
    if (!upd.changes) throw makeError('TICKET_STATE_CONFLICT', `Concurrent state change on ticket ${ticketId}`, { statusCode: 409 });
    const remaining = db.prepare("SELECT COUNT(*) AS cnt FROM p_swarm_tickets WHERE swarm_id = ? AND status NOT IN ('landed','failed')").get(swarmId);
    const done = Number(remaining?.cnt || 0) === 0;
    if (done) db.prepare("UPDATE p_swarm_runs SET status = 'completed', updated_at = ? WHERE swarm_id = ?").run(ts, swarmId);
    return {
      actor: resolvedActor,
      ticket: parseTicketRow(db.prepare('SELECT * FROM p_swarm_tickets WHERE swarm_id = ? AND ticket_id = ?').get(swarmId, ticketId)),
      allDone: done,
    };
  });

  const postRes = postToSwarmBoard({
    db, swarm_id: swarmId, sender: actor, kind: 'signal', mentions: allDone ? ['all'] : ['idle'], ticket_id: ticketId,
    body: `[landed] ${ticketId}${payload.head_sha ? ` sha=${scrubInlineText(String(payload.head_sha), 16)}` : ''}${allDone ? ' — all swarm tickets complete' : ' — downstream unlocked'}`,
    onEvent: payload.onEvent,
  });
  return { ok: true, swarm_completed: allDone, ticket, woken_members: postRes.woken_members };
}
