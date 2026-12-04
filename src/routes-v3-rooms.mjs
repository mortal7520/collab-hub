import { approvalRequiredBody } from './http-json-result.mjs';
import { roomOps } from './room-ops.mjs';

export const roomsRoutes = {
  "GET /api/rooms": function getRooms({ db, url, res, sendJson }) {
    const roomId = url.searchParams.get('room_id');
    if (roomId) {
      try { sendJson(res, 200, roomOps.status(db, roomId)); }
      catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
      return true;
    }
    sendJson(res, 200, roomOps.list(db));
    return true;
  },

  "POST /api/rooms/create": function postRoomsCreate({ db, postJson }) {
    return postJson(parsed => roomOps.create(db, parsed));
  },

  "POST /api/rooms/stage": function postRoomsStage({ db, postJson }) {
    return postJson(parsed => roomOps.stage(db, parsed));
  },

  "POST /api/rooms/claim": async function postRoomsClaim({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, roomOps.claim(db, parsed, { projectDir: false, alias: false, scope: false, spread: false }));
    } catch (err) {
      const msg = String(err.message || err);
      sendJson(res, msg.includes('CLAIM_CONFLICT') ? 409 : 400, { error: msg });
    }
    return true;
  },

  "POST /api/rooms/renew": function postRoomsRenew({ db, postJson }) {
    return postJson(parsed => roomOps.renew(db, parsed, { alias: false, scope: false }));
  },

  "POST /api/rooms/release": function postRoomsRelease({ db, postJson }) {
    return postJson(parsed => roomOps.release(db, parsed, { projectDir: false, alias: false, scope: false }));
  },

  "POST /api/rooms/log": function postRoomsLog({ db, postJson }) {
    return postJson(parsed => roomOps.log(db, parsed, { projectDir: false, actor: 'cockpit' }));
  },

  "POST /api/rooms/promote": async function postRoomsPromote({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, roomOps.promote(db, parsed, { projectDir: false }));
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') sendJson(res, 202, approvalRequiredBody(err));
      else sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
    }
    return true;
  },

  "POST /api/rooms/reconcile-stale": async function postRoomsReconcileStale({ db, req, res, readBoundedJson, sendJson }) {
    await readBoundedJson(req);
    sendJson(res, 200, roomOps.reconcileStale(db));
    return true;
  },
};
