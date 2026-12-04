import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-room-ops-'));
const ws = path.join(root, 'ws');
const proj = path.join(ws, 'proj');
const home = path.join(root, 'home');
fs.mkdirSync(proj, { recursive: true });
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, '.config');
process.env.COLLAB_HUB_APP_ROOT = path.join(root, 'app');
process.env.COLLAB_HUB_WORKSPACE_ROOT = ws;
process.env.COLLAB_HUB_DB_PATH = path.join(root, 'app', 'data', 'hub.db');

const { openHubDb } = await import('../src/db.mjs');
const { deleteExecutionBrake, saveExecutionBrake } = await import('../src/approval-gates.mjs');
const { TOOLS, handleMcpJsonRpcMessage, isMutatingToolCall } = await import('../src/mcp-server.mjs');
const { handleV3Routes } = await import('../src/routes-v3.mjs');

const db = openHubDb(process.env.COLLAB_HUB_DB_PATH);
test.after(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function fakeRes() {
  const out = { status: 0, body: null };
  const res = {
    writeHead(status) { out.status = status; return res; },
    end(body) { out.body = body === undefined ? null : String(body); return res; },
    destroyed: false, writableEnded: false, writableLength: 0, on() { return res; },
  };
  return { res, out };
}

async function http(method, pathAndQuery, body) {
  const { res, out } = fakeRes();
  const req = { method, headers: { host: '127.0.0.1:5290' }, on() { return req; } };
  await handleV3Routes(req, res, new URL(pathAndQuery, 'http://127.0.0.1:5290'), db, {}, {
    readBoundedJson: async () => body ?? {},
    sendJson: (r, status, payload) => { r.writeHead(status); r.end(JSON.stringify(payload)); },
    baseHeaders: {},
  });
  return { status: out.status, payload: out.body ? JSON.parse(out.body) : null };
}

async function mcp(name, args) {
  const out = await handleMcpJsonRpcMessage(db,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    {
      profile: 'full', allowlist: null, transport: 'http', allowOperatorMutations: true,
      sessionState: { id: null, profile: 'full', allowlist: null, detectedHostMember: null, detectedClientName: 'room-test', cancelledIds: new Set() },
    });
  assert.ifError(out?.error ? new Error(out.error.message) : null);
  const result = out?.result;
  if (result?.isError) return { isError: true, text: String(result.content?.[0]?.text || '') };
  try { return { isError: false, payload: JSON.parse(result?.content?.[0]?.text) }; } catch { return { isError: false, raw: result?.content?.[0]?.text }; }
}

function cli(args) {
  try {
    return JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url)), ...args], {
      env: { ...process.env, HOME: home, COLLAB_HUB_APP_ROOT: process.env.COLLAB_HUB_APP_ROOT, COLLAB_HUB_WORKSPACE_ROOT: ws, COLLAB_HUB_DB_PATH: process.env.COLLAB_HUB_DB_PATH },
      encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (error) {
    return { cli_failed: true, stderr: String(error.stderr || '').trim() };
  }
}

test('Shared Rooms keep one contract across HTTP, MCP and CLI', async () => {
  const routeSource = fs.readFileSync(new URL('../src/routes-v3.mjs', import.meta.url), 'utf8');
  for (const literal of ['/api/rooms', '/api/rooms/create', '/api/rooms/stage', '/api/rooms/claim', '/api/rooms/renew',
    '/api/rooms/release', '/api/rooms/log', '/api/rooms/promote', '/api/rooms/reconcile-stale']) {
    assert.ok(routeSource.includes(`url.pathname === '${literal}'`), `literal route ${literal}`);
  }

  const tool = TOOLS.find((entry) => entry.name === 'collab_room');
  assert.deepEqual(tool.inputSchema.properties.action.enum,
    ['create', 'list', 'status', 'log', 'claim', 'renew', 'release', 'reconcile_stale', 'stage', 'promote']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), [
    'action', 'room_id', 'name', 'project_dir', 'write_agent_pointers', 'goal', 'agents', 'create_git_repo',
    'auto_register_clis', 'launch_apps', 'confirmed', 'path_glob', 'owner_agent', 'task_scope', 'ttl_minutes',
    'claim_id', 'notes', 'actor', 'kind', 'message', 'agent', 'rel_path', 'dest_rel_path', 'content', 'overwrite', 'approval_id',
  ]);
  assert.equal(isMutatingToolCall('collab_room', { action: 'list' }), false);
  assert.equal(isMutatingToolCall('collab_room', { action: 'claim' }), true);

  assert.deepEqual((await http('GET', '/api/rooms')).payload, { rooms: [] });
  assert.equal((await http('POST', '/api/rooms/create', {})).status, 400);
  assert.equal((await http('POST', '/api/rooms/create', { name: 'bad', confirmed: 'true' })).status, 400);
  assert.equal((await mcp('collab_room', { action: 'create', name: 'bad', confirmed: 'true' })).isError, true);

  const created = await http('POST', '/api/rooms/create', {
    name: 'parity-room', goal: 'contract', project_dir: proj,
    write_agent_pointers: false, create_git_repo: false, agents: ['codex'], confirmed: true,
  });
  assert.equal(created.status, 200);
  assert.equal(created.payload.room_id, 'room_parity-room');

  assert.equal((await http('POST', '/api/rooms/log', { room_id: 'room_parity-room', message: 'http' })).payload.entry.actor, 'cockpit');
  const mcpLog = await mcp('collab_room', { action: 'log', project_dir: proj, message: 'mcp' });
  assert.equal(mcpLog.isError, false, mcpLog.text);
  assert.equal(mcpLog.payload.entry.actor, 'collab-hub');
  assert.equal(cli(['room', 'log', '--room', 'room_parity-room', '--message', 'cli']).entry.actor, 'cli');
  assert.equal((await http('GET', '/api/rooms?room_id=parity-room')).status, 200);
  assert.equal((await mcp('collab_room', { action: 'status', name: 'parity-room' })).payload.room.name, 'parity-room');
  assert.equal((await mcp('collab_room', { action: 'status', project_dir: proj })).payload.room.name, 'parity-room');
  const worktree = path.join(root, 'worktree-Épreuve');
  const worktreeAlias = path.join(root, 'worktree-link');
  fs.mkdirSync(worktree);
  fs.symlinkSync(worktree, worktreeAlias, 'junction');
  db.prepare(`INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, created_at, updated_at)
    VALUES ('parity-worktree', ?, ?, '', 'parity', 'codex', 'main', 'active', '', '')`).run(proj, fs.realpathSync.native(worktree));
  const aliasStatus = await mcp('collab_room', { action: 'status', project_dir: worktreeAlias });
  assert.equal(aliasStatus.isError, false, aliasStatus.text);
  assert.equal(aliasStatus.payload.room.name, 'parity-room');
  const unicodeStatus = await mcp('collab_room', { action: 'status', project_dir: worktree });
  assert.equal(unicodeStatus.isError, false, unicodeStatus.text);
  assert.equal(unicodeStatus.payload.room.name, 'parity-room');
  assert.equal((await http('GET', '/api/rooms?room_id=missing')).status, 404);

  const httpClaim = await http('POST', '/api/rooms/claim', {
    room_id: 'room_parity-room', path_glob: 'src/http/**', owner_agent: 'agent-http', ttl_minutes: 5,
  });
  assert.deepEqual(Object.keys(httpClaim.payload), ['claim']);
  assert.ok(httpClaim.payload.claim.claim_id);
  const mcpClaim = await mcp('collab_room', {
    action: 'claim', name: 'parity-room', path_glob: 'src/mcp/**', agent: 'agent-mcp', task_scope: 'scope-mcp', ttl_minutes: '7',
  });
  assert.ok(Object.hasOwn(mcpClaim.payload, 'claim'));
  assert.equal(mcpClaim.payload.owner_agent, 'agent-mcp');
  assert.equal(mcpClaim.payload.task_scope, 'scope-mcp');
  assert.equal((await http('POST', '/api/rooms/claim', {
    room_id: 'room_parity-room', path_glob: 'src/http/**', owner_agent: 'agent-other',
  })).status, 409);
  assert.equal((await http('POST', '/api/rooms/renew', { claim_id: 'missing', owner_agent: 'agent-http' })).status, 400);
  assert.equal((await http('POST', '/api/rooms/release', {})).status, 400);
  assert.equal((await http('POST', '/api/rooms/log', { room_id: 'room_parity-room' })).status, 400);

  const legacyClaim = cli(['room', 'claim', '--room', 'room_parity-room', '--path', 'src/cli/**', '--owner', 'agent-cli', '--ttl', '3']);
  assert.equal(legacyClaim.claim.owner_agent, 'agent-cli');
  const srcFile = path.join(root, 'draft.md');
  fs.writeFileSync(srcFile, 'cli draft');
  assert.equal(cli(['room', 'stage', '--room', 'room_parity-room', '--agent', 'agent-cli', '--file', 'draft.md', '--src-file', srcFile]).ok, true);

  assert.equal((await http('POST', '/api/rooms/stage', {
    room_id: 'room_parity-room', agent: 'agent-http', rel_path: 'draft.md', content: 'draft',
  })).status, 200);
  assert.equal((await http('POST', '/api/rooms/stage', {
    room_id: 'room_parity-room', agent: 'agent-http', rel_path: 'draft.md', content: 'draft2', overwrite: false,
  })).status, 400);
  assert.equal((await http('POST', '/api/rooms/stage', {
    room_id: 'room_parity-room', agent: 'agent-http', rel_path: 'draft.md', content: 'draft3', overwrite: 'false',
  })).status, 200);
  const dryRun = await http('POST', '/api/rooms/promote', { room_id: 'room_parity-room', agent: 'agent-http', rel_path: 'draft.md' });
  assert.equal(dryRun.payload.dry_run, true);
  assert.equal((await http('POST', '/api/rooms/promote', {
    room_id: 'room_parity-room', agent: 'agent-http', rel_path: 'draft.md', confirmed: 'true',
  })).status, 400);

  const brake = saveExecutionBrake(db, {
    name: 'parity-gate', kind: 'risk_gate', actionTypes: ['inbox_promote'], effect: 'require_approval', reason: 'test gate',
  });
  try {
    const gated = await http('POST', '/api/rooms/promote', {
      room_id: 'room_parity-room', agent: 'agent-http', rel_path: 'draft.md', confirmed: true,
    });
    assert.equal(gated.status, 202);
    assert.equal(gated.payload.code, 'APPROVAL_REQUIRED');
  } finally {
    deleteExecutionBrake(db, brake.brake_id);
  }

  const sweep = await http('POST', '/api/rooms/claim', {
    room_id: 'room_parity-room', path_glob: 'src/sweep/**', owner_agent: 'agent-sweep',
  });
  db.prepare("UPDATE room_claims SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE claim_id = ?").run(sweep.payload.claim.claim_id);
  await mcp('collab_room', { action: 'list' });
  assert.equal(db.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(sweep.payload.claim.claim_id).status, 'active');
  await http('GET', '/api/rooms');
  assert.equal(db.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(sweep.payload.claim.claim_id).status, 'expired');

  assert.equal((await http('POST', '/api/rooms/reconcile-stale', {})).status, 200);
  assert.equal((await mcp('collab_room', { action: 'reconcile_stale' })).isError, false);
  assert.equal(cli(['room', 'reconcile-stale']).checked_at !== undefined, true);
});
