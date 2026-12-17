import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPO_ROOT, sha256Hex } from '../core/config.mjs';
import { openDb, verifyAuditChain } from '../core/db.mjs';
import { deliveryHash, localDelivery, requireApproval } from '../core/gates.mjs';
import { importFromLegacyHub } from '../core/import-v7.mjs';
import { createWorktree, mergeScope, mergeWorktree, removeWorktree } from '../adapters/vcs.mjs';
import { createHttpServer } from '../surface/http.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@collabhub.local']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export function a() { return 1; }\n\nexport function b() { return 2; }\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

test('Gate #4: legacy hub.db import is strictly read-only (0-byte mutation), idempotent, and marks old approvals expired_legacy', () => {
  const dir = makeTempDir('ch-v10-imp-');
  const legacyPath = path.join(dir, 'hub.db');
  const v10Path = path.join(dir, 'v10.db');

  const leg = new DatabaseSync(legacyPath);
  leg.exec(`
    CREATE TABLE approval_requests (id TEXT PRIMARY KEY, action_type TEXT, target_id TEXT, summary TEXT, payload_json TEXT, payload_sha256 TEXT, status TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE cooldowns (member TEXT, channel TEXT, reason TEXT, until_at TEXT, updated_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, prompt TEXT, member TEXT, role TEXT, project_dir TEXT, state TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE memory_notes (id TEXT PRIMARY KEY, project TEXT, slug TEXT, title TEXT, content TEXT, trust_tier TEXT, superseded_by TEXT, updated_at TEXT);
  `);
  const future = new Date(Date.now() + 3600_000).toISOString();
  const now = new Date().toISOString();
  leg.prepare("INSERT INTO approval_requests VALUES ('a1','merge_worktree','br1','merge br1','{}','h1','pending',?,?)").run(future, now);
  leg.prepare("INSERT INTO cooldowns VALUES ('claude','default','429',?,?)").run(future, now);
  leg.prepare("INSERT INTO tasks VALUES ('t_old','stuck','fix','codex','implementer','/repo','stalled',?,?)").run(now, now);
  leg.prepare("INSERT INTO memory_notes VALUES ('m1','proj','arch','Arch','Keep lean','verified',NULL,?)").run(now);
  leg.close();

  const shaBefore = sha256Hex(fs.readFileSync(legacyPath));
  const db = openDb(v10Path);
  const first = importFromLegacyHub(db, legacyPath);
  const second = importFromLegacyHub(db, legacyPath);
  const shaAfter = sha256Hex(fs.readFileSync(legacyPath));

  assert.equal(shaBefore, shaAfter, 'legacy hub.db SHA-256 must remain identical');
  assert.equal(first.legacy_untouched, true);
  assert.equal(second.imported_now, 0, 'second run must import 0 duplicates');
  assert.deepEqual(second.totals_in_v10, first.totals_in_v10);
  const importedApr = db.prepare("SELECT status FROM approvals WHERE id = 'legacy_a1'").get();
  assert.equal(importedApr.status, 'expired_legacy', 'legacy pending approvals must not be consumable');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Gate #5 + P0-1: Tier-2 blocks unapproved MCP/HTTP/CLI, agents CANNOT self-approve, and TOCTOU headSha is enforced', async () => {
  const dir = makeTempDir('ch-v10-gate-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir);
  initGitRepo(repoDir);

  const dbPath = path.join(dir, 'v10.db');
  const db = openDb(dbPath);
  const cfg = {
    appRoot: dir, workspaceRoot: dir, dataDir: dir, dbPath, legacyDbPath: path.join(dir, 'hub.db'),
    worktreeDir: path.join(dir, 'wt'), statusDir: path.join(dir, 'status'), logDir: path.join(dir, 'logs'),
    integrationsPath: path.join(dir, 'integrations.json'), host: '127.0.0.1', port: 0,
    mailUrl: 'http://127.0.0.1:59999', integrations: { nodeExe: process.execPath, cliSessionProviders: {} },
  };

  const wt = createWorktree(repoDir, { taskId: 'gate1', member: 'codex', baseRef: 'main', cfg });
  fs.writeFileSync(path.join(wt.worktree_path, 'added.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'added.txt'], { cwd: wt.worktree_path, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'add file'], { cwd: wt.worktree_path, windowsHide: true });
  fs.writeFileSync(path.join(wt.worktree_path, 'dirty.tmp'), 'uncommitted\n', 'utf8');

  // 1) MCP entrypoint rejects all Tier-2 actions AND blocks self-approval `decide` (P0-1!)
  for (const args of [
    { action: 'merge_worktree', repo_dir: repoDir, branch_name: wt.branch_name, base_ref: 'main' },
    { action: 'delete_dirty_worktree', repo_dir: repoDir, worktree_path: wt.worktree_path },
    { action: 'delete_branch', repo_dir: repoDir, worktree_path: '', branch_name: wt.branch_name },
    { action: 'external_send', target_id: 'chat1', payload: { text: 'ping' } },
  ]) {
    const reply = await handleMcpJsonRpc(db, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'collab_approve', arguments: args } }, cfg);
    assert.equal(reply.result.isError, true);
    assert.equal(JSON.parse(reply.result.content[0].text).code, 'UNKNOWN_TOOL');
  }
  assert.equal(db.prepare('SELECT count(*) n FROM approvals').get().n,0);
  const pendingMerge = {id:'legacy_merge'};
  db.prepare(`INSERT INTO approvals(id,action,payload_sha256,status,expires_at,created_at)
    VALUES (?,'merge_worktree',?,'blocked','2999-01-01','2020-01-01')`)
    .run(pendingMerge.id,mergeScope(repoDir, wt.branch_name, 'main').expectedHash);
  const selfApprove = await handleMcpJsonRpc(db, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'collab_approve', arguments: { action: 'decide', approval_id: pendingMerge.id, decision: 'approve' } },
  }, cfg);
  assert.equal(selfApprove.result.isError, true, 'MCP decide MUST be rejected');
  assert.equal(JSON.parse(selfApprove.result.content[0].text).code, 'UNKNOWN_TOOL');

  assert.throws(() => localDelivery(db, 'merge_worktree', { targetId: 'fake', payload: {}, expectedHash: deliveryHash('merge_worktree','fake',{}) }), { code: 'UNTRUSTED_OPERATOR' });
  const { server } = createHttpServer(db, cfg, { startLoop: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const browserHdrs = { 'Content-Type': 'application/json', Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin', 'X-CollabHub-CSRF': '1' };
  try {
    // GET / MUST NOT set any cookie or leak token, and human-ui.token MUST NOT exist on disk
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('set-cookie'), null, 'GET / must never mint auth cookies');
    assert.equal(fs.existsSync(path.join(dir, 'human-ui.token')), false, 'human-ui.token file must never be written');

    const page = await rootRes.text();
    assert.doesNotMatch(page, /id="history"|\/api\/(?:gate|pair|approvals)/);
    const state = await (await fetch(baseUrl + '/api/status')).json();
    assert.ok(Array.isArray(state.tasks));
    assert.equal(Object.hasOwn(state,'approvals'),false);
    const check = await fetch(baseUrl + '/api/review', {
      method:'POST', headers:browserHdrs,
      body:JSON.stringify({repo_dir:repoDir,task_id:'unknown_task',execute:false}),
    });
    assert.equal((await check.json()).code,'TASK_NOT_FOUND');
    const retiredGate = await fetch(baseUrl + '/api/gate', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:'{}',
    });
    assert.equal(retiredGate.status,404);
    // /api/review without Origin or Sec-Fetch-Site MUST be 403
    const noOriginReview = await fetch(`${baseUrl}/api/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ action: 'external_send', target_id: 'chat1', payload: { text: 'ping' } }),
    });
    assert.equal(noOriginReview.status, 403);
    assert.equal((await noOriginReview.json()).code, 'ORIGIN_REQUIRED');

    for (const body of [
      { action: 'merge_worktree', repo_dir: repoDir, branch_name: wt.branch_name, base_ref: 'main' },
      { action: 'delete_dirty_worktree', repo_dir: repoDir, worktree_path: wt.worktree_path },
      { action: 'delete_branch', repo_dir: repoDir, branch_name: wt.branch_name },
      { action: 'external_send', target_id: 'chat1', payload: { text: 'ping' } },
    ]) {
      const res = await fetch(`${baseUrl}/api/gate`, { method: 'POST', headers: browserHdrs, body: JSON.stringify(body) });
      assert.equal(res.status, 404);
    }

    for (const route of ['/api/approvals', '/api/pair']) {
      const retired = await fetch(baseUrl + route, { method: 'POST', headers: browserHdrs,
        body: JSON.stringify({ approval_id: pendingMerge.id, decision: 'approve' }) });
      assert.equal(retired.status, 404);
      assert.equal(retired.headers.get('set-cookie'), null);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }

  // 4) CLI approve decision is REMOVED (blocks PTY agent self-approval!) + CLI Tier-2 actions fail closed
  const cliBin = path.join(REPO_ROOT, 'bin', 'collab-hub.mjs');
  const cliEnv = { ...process.env, COLLAB_HUB_DB_PATH: dbPath, COLLAB_HUB_APP_ROOT: dir };
  for (const [argv, expectRe] of [
    [['approve', pendingMerge.id, '--decision', 'approve'], /CLI_APPROVAL_REMOVED/],
    [['merge', '--repo', repoDir, '--branch', wt.branch_name, '--base', 'main'], /DELIVERY_NOT_AUTHORIZED/],
    [['remove-worktree', '--repo', repoDir, '--path', wt.worktree_path, '--delete-branch', '--branch', wt.branch_name], /DELIVERY_NOT_AUTHORIZED/],
    [['external-send', '--target', 'chat1', '--message', 'hello'], /DELIVERY_NOT_AUTHORIZED/],
  ]) {
    let failed = false;
    try { execFileSync(process.execPath, [cliBin, ...argv], { env: cliEnv, encoding: 'utf8', windowsHide: true }); }
    catch (err) {
      failed = true;
      assert.match(String(err.stderr || ''), expectRe);
    }
    assert.equal(failed, true, `CLI ${argv[0]} must fail closed`);
  }

  // Isolate Git drift from historical ID rejection. Compute the digest before the change.
  const initial = mergeScope(repoDir, wt.branch_name, 'main');
  fs.writeFileSync(path.join(wt.worktree_path, 'sneaky.txt'), 'post-approval\n', 'utf8');
  execFileSync('git', ['add', 'sneaky.txt'], { cwd: wt.worktree_path, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'post-approval commit'], { cwd: wt.worktree_path, windowsHide: true });
  assert.throws(
    () => mergeWorktree(db, { repoDir, branchName: wt.branch_name, baseRef: 'main', approvalId: pendingMerge.id, cfg }),
    (e) => e.code === 'APPROVAL_PAYLOAD_MISMATCH',
    'New commit pushed after approval must be rejected by head_sha binding',
  );

  const fresh = { repoDir, branchName: wt.branch_name, baseRef: 'main', cfg };
  const changed = mergeScope(repoDir, wt.branch_name, 'main');
  assert.equal(changed.payload.base_sha, initial.payload.base_sha);
  assert.notEqual(changed.payload.head_sha, initial.payload.head_sha);
  assert.throws(() => mergeWorktree(db, { ...fresh, expectedHash: initial.expectedHash }), { code: 'DELIVERY_DRIFT' });
  assert.throws(() => mergeWorktree(db, { ...fresh, expectedHash: 'a'.repeat(64) }), { code: 'DELIVERY_DRIFT' });
  assert.equal(verifyAuditChain(db).ok, true);

  // 7) Clean up check: removeWorktree rejects dirty + deleteBranch without separate approvals
  assert.throws(() => removeWorktree(db, { repoDir, worktreePath: wt.worktree_path, branchName: wt.branch_name, deleteBranch: true }), (e) => e.code === 'DELIVERY_NOT_AUTHORIZED');
  assert.throws(() => requireApproval(db, 'external_send', { targetId: 'p', payload: {} }), (e) => e.code === 'DELIVERY_NOT_AUTHORIZED');

  // The only supported cleanup is a clean checkout without branch deletion.
  const cleanup = { repoDir, worktreePath: wt.worktree_path, branchName: wt.branch_name };
  assert.throws(() => removeWorktree(db, cleanup), {code:'DELIVERY_NOT_AUTHORIZED'});
  assert.equal(fs.readFileSync(path.join(wt.worktree_path,'dirty.tmp'),'utf8'),'uncommitted\n');
  fs.unlinkSync(path.join(wt.worktree_path,'dirty.tmp'));
  assert.throws(() => removeWorktree(db, {...cleanup,deleteBranch:true}), {code:'DELIVERY_NOT_AUTHORIZED'});
  assert.ok(fs.existsSync(wt.worktree_path));
  assert.equal(removeWorktree(db,cleanup).deleted_branch,false);
  assert.equal(fs.existsSync(wt.worktree_path),false);
  execFileSync('git',['show-ref','--verify','refs/heads/'+wt.branch_name],{cwd:repoDir});
  for (const action of ['status','poll','review','verify','tools_verify','reconcile','run','worktree_create','steer','import_v7']) {
    assert.equal(requireApproval(db,action).allowed,true);
  }
  assert.throws(() => requireApproval(db,'invented'),{code:'DELIVERY_NOT_AUTHORIZED'});
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
