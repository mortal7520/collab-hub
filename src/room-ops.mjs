/**
 * Shared Rooms — one wire-to-domain mapping shared by HTTP, MCP and CLI.
 * Surface-specific aliases/defaults stay as option flags; SQLite and room files stay in workspace-room.mjs.
 */
import {
  appendRoomLog, claimRoomPath, createCollabRoom, getRoomStatus, listCollabRooms,
  promoteInboxFile, reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim, stageInboxFile,
} from './workspace-room.mjs';

export function assertStrictBoolean(value, field = 'confirmed') {
  if (value !== undefined && typeof value !== 'boolean') throw new Error(`${field} must be a strict boolean`);
}

const roomRef = (a, dir) => (dir ? a.room_id || a.name || a.project_dir : a.room_id || a.name);
const ownerRef = (a, alias) => (alias ? a.owner_agent || a.agent : a.owner_agent);

export const roomOps = Object.freeze({
  list: (db, { skipExpire = false } = {}) => ({ rooms: listCollabRooms(db, { skipExpire }) }),
  status: (db, ref) => ({ room: getRoomStatus(db, ref) }),
  reconcileStale: (db) => reconcileStaleClaimsInAllRooms(db),
  async create(db, a, { workspaceRoot } = {}) {
    assertStrictBoolean(a.confirmed);
    return createCollabRoom(db, {
      name: a.name, goal: a.goal || '', projectDir: a.project_dir || null,
      writeAgentPointers: a.write_agent_pointers !== false, agents: a.agents,
      createGitRepo: a.create_git_repo !== false, autoRegisterClis: a.auto_register_clis || [],
      launchApps: a.launch_apps || [], confirmed: a.confirmed === true,
      ...(workspaceRoot ? { workspaceRoot } : {}),
    });
  },
  stage: (db, a) => stageInboxFile(db, {
    roomId: roomRef(a, true), agent: a.agent || a.owner_agent, relPath: a.rel_path,
    content: a.content, overwrite: a.overwrite !== false,
  }),
  log(db, a, { projectDir = true, actor = 'collab-hub' } = {}) {
    return { entry: appendRoomLog(db, { roomId: roomRef(a, projectDir), actor: a.actor || actor, kind: a.kind || 'note', message: a.message }) };
  },
  claim(db, a, { projectDir = true, alias = true, scope = true, spread = true } = {}) {
    const claim = claimRoomPath(db, {
      roomId: roomRef(a, projectDir), pathGlob: a.path_glob, ownerAgent: ownerRef(a, alias),
      ...(scope ? { taskScope: a.task_scope || '' } : {}), ttlMinutes: a.ttl_minutes ?? 30, notes: a.notes || '',
    });
    return spread ? { ...claim, claim } : { claim };
  },
  renew(db, a, { alias = true, scope = true } = {}) {
    return { claim: renewRoomClaim(db, {
      claimId: a.claim_id, ownerAgent: ownerRef(a, alias) || null,
      ...(scope ? { taskScope: a.task_scope ?? null } : {}), ttlMinutes: a.ttl_minutes ?? 30,
    }) };
  },
  release(db, a, { projectDir = true, alias = true, scope = true } = {}) {
    return { claim: releaseRoomClaim(db, {
      claimId: a.claim_id || null, roomId: roomRef(a, projectDir) || null, pathGlob: a.path_glob || null,
      ownerAgent: ownerRef(a, alias) || null,
      ...(scope ? { taskScope: a.task_scope ?? null } : {}),
    }) };
  },
  promote(db, a, { projectDir = true } = {}) {
    assertStrictBoolean(a.confirmed);
    return promoteInboxFile(db, {
      roomId: roomRef(a, projectDir), agent: a.agent || a.owner_agent, relPath: a.rel_path,
      destRelPath: a.dest_rel_path || null, taskScope: a.task_scope || '',
      confirmed: a.confirmed === true, approvalId: a.approval_id || null,
    });
  },
  dispatch(db, action, args = {}) {
    if (action === 'list') return roomOps.list(db, { skipExpire: true });
    if (action === 'status') return roomOps.status(db, args.room_id || args.name || args.project_dir);
    if (action === 'reconcile_stale') return roomOps.reconcileStale(db);
    if (action === 'create') return roomOps.create(db, args);
    if (action === 'stage') return roomOps.stage(db, args);
    if (action === 'log') return roomOps.log(db, args);
    if (action === 'claim') return roomOps.claim(db, args);
    if (action === 'renew') return roomOps.renew(db, args);
    if (action === 'release') return roomOps.release(db, args);
    if (action === 'promote') return roomOps.promote(db, args);
    throw new Error(`Unsupported collab_room action: ${action}`);
  },
});
