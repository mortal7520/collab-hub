import { getBusStreamKey } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { callCapabilitySync } from './kernel/index.mjs';

const DETACHED_RESPONSE = Object.freeze({
  ok: true,
  detached: true,
  status: 'detached',
  module_id: 'swarm-cortex',
});

function makeEventPublisher(db) {
  return (eventType, payload) => {
    try {
      const k = getBusStreamKey(db);
      hubBus.publish(eventType, { ...payload, ...(k ? { [DB_STREAM_KEY_SYM]: k } : {}) });
    } catch (err) {
      void err;
    }
  };
}

function sanitizeHttpBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const { db: _d, onEvent: _e, ...rest } = body;
  return rest;
}

function callSwarm(capability, payload) {
  const res = callCapabilitySync(capability, payload, { fallback: DETACHED_RESPONSE });
  if (res?.detached === true) return { statusCode: 200, body: { ...DETACHED_RESPONSE, capability } };
  return { statusCode: 200, body: res };
}

function sendSwarmResult(sendJson, res, fn) {
  try {
    const out = fn();
    sendJson(res, out.statusCode, out.body);
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
    sendJson(res, status, { ok: false, error: String(err?.message || err), code: err?.code || 'SWARM_ERROR' });
  }
}

export async function handleV7SwarmRoutes(req, res, url, db, { readBoundedJson, sendJson }) {
  const { pathname, searchParams } = url;
  if (pathname !== '/api/v7/swarm' && !pathname.startsWith('/api/v7/swarm/')) return false;
  const onEvent = makeEventPublisher(db);

  if (req.method === 'GET' && pathname === '/api/v7/swarm') {
    sendSwarmResult(sendJson, res, () => callSwarm('swarm-cortex:lifecycle', { action: 'list', db }));
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/v7/swarm/admit') {
    const body = sanitizeHttpBody(await readBoundedJson(req));
    sendSwarmResult(sendJson, res, () => callSwarm('swarm-cortex:admit', { ...body, db }));
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/v7/swarm/runs') {
    const body = sanitizeHttpBody(await readBoundedJson(req));
    sendSwarmResult(sendJson, res, () => callSwarm('swarm-cortex:create', { ...body, db, onEvent }));
    return true;
  }

  const mRun = /^\/api\/v7\/swarm\/runs\/([a-zA-Z0-9._-]+)(?:\/([a-z-]+))?$/.exec(pathname);
  if (!mRun) return false;
  const swarmId = mRun[1];
  const sub = mRun[2] || '';

  if (req.method === 'GET' && !sub) {
    sendSwarmResult(sendJson, res, () => callSwarm('swarm-cortex:lifecycle', {
      action: 'status',
      swarm_id: swarmId,
      reader: searchParams.get('reader') || null,
      mode: searchParams.get('mode') || 'summary',
      limit: searchParams.get('limit') ? Number(searchParams.get('limit')) : undefined,
      up_to_post_id: searchParams.get('up_to') ? Number(searchParams.get('up_to')) : undefined,
      db,
    }));
    return true;
  }
  if (req.method === 'GET' && sub === 'board') {
    sendSwarmResult(sendJson, res, () => callSwarm('swarm-cortex:board', {
      swarm_id: swarmId,
      reader: searchParams.get('reader') || null,
      mode: searchParams.get('mode') || 'summary',
      sender: searchParams.get('sender') || null,
      recipient: searchParams.get('recipient') || null,
      kind: searchParams.get('kind') || null,
      since_post_id: searchParams.get('since') ? Number(searchParams.get('since')) : 0,
      limit: searchParams.get('limit') ? Number(searchParams.get('limit')) : 80,
      mark_read: false,
      db,
    }));
    return true;
  }
  if (req.method === 'GET' && sub === 'replay') {
    sendSwarmResult(sendJson, res, () => callSwarm('swarm-cortex:lifecycle', {
      action: 'replay',
      swarm_id: swarmId,
      up_to_post_id: searchParams.get('up_to') ? Number(searchParams.get('up_to')) : undefined,
      db,
    }));
    return true;
  }
  if (req.method === 'POST') {
    const body = sanitizeHttpBody(await readBoundedJson(req));
    const map = {
      fanout: ['swarm-cortex:fanout', { ...body, swarm_id: swarmId, db, onEvent }],
      post: ['swarm-cortex:post', { ...body, swarm_id: swarmId, db, onEvent }],
      'mark-read': ['swarm-cortex:board', { ...body, swarm_id: swarmId, mark_read: true, db }],
      claim: ['swarm-cortex:claim-next', { ...body, swarm_id: swarmId, db, onEvent }],
      'submit-review': ['swarm-cortex:verify-ticket', { ...body, action: 'submit_review', swarm_id: swarmId, db, onEvent }],
      verify: ['swarm-cortex:verify-ticket', { ...body, action: 'verify', swarm_id: swarmId, db, onEvent }],
      land: ['swarm-cortex:land-ticket', { ...body, swarm_id: swarmId, db, onEvent }],
      monitor: ['swarm-cortex:monitor', { ...body, swarm_id: swarmId, db, onEvent }],
      member: ['swarm-cortex:lifecycle', { ...body, swarm_id: swarmId, db, onEvent }],
    };
    const hit = map[sub];
    if (!hit) return false;
    sendSwarmResult(sendJson, res, () => callSwarm(hit[0], hit[1]));
    return true;
  }
  return false;
}
