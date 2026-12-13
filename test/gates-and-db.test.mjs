import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPO_ROOT, sha256Hex } from '../core/config.mjs';
import { openDb, verifyAuditChain } from '../core/db.mjs';
import { decideApproval, requireApproval } from '../core/gates.mjs';
import { importFromLegacyHub } from '../core/import-v7.mjs';
import { createWorktree, mergeWorktree, removeWorktree } from '../adapters/vcs.mjs';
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
    assert.match(reply.result.content[0].text, /APPROVAL_REQUIRED/);
  }
  const pendingMerge = db.prepare("SELECT id FROM approvals WHERE action = 'merge_worktree' AND status = 'pending' LIMIT 1").get();
  const selfApprove = await handleMcpJsonRpc(db, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'collab_approve', arguments: { action: 'decide', approval_id: pendingMerge.id, decision: 'approve' } },
  }, cfg);
  assert.equal(selfApprove.result.isError, true, 'MCP decide MUST be rejected');
  assert.match(selfApprove.result.content[0].text, /MCP_SELF_APPROVAL_FORBIDDEN/);

  // 2) Direct decideApproval rejects unverified actors AND removed 'human:test'
  assert.throws(() => decideApproval(db, pendingMerge.id, { decision: 'approve', verifiedActor: 'codex' }), (e) => e.code === 'HUMAN_AUTH_REQUIRED');
  assert.throws(() => decideApproval(db, pendingMerge.id, { decision: 'approve', verifiedActor: 'human:test' }), (e) => e.code === 'HUMAN_AUTH_REQUIRED');

  // 3) HTTP hardening: GET / leaks NO cookie/token, NO human-ui.token file, strict Origin + Sec-Fetch-Site + CSRF,
  //    one-time pairing code + Windows Hello UV presence check!
  let allowPresence = false;
  const { server, getPairingCode } = createHttpServer(db, cfg, {
    startLoop: false,
    verifyHumanPresence: async () => ({ available: true, verified: allowPresence, reason: allowPresence ? 'Verified' : 'Canceled' }),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const browserHdrs = { 'Content-Type': 'application/json', Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin', 'X-CollabHub-CSRF': '1' };
  try {
    // GET / MUST NOT set any cookie or leak token, and human-ui.token MUST NOT exist on disk
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('set-cookie'), null, 'GET / must never mint auth cookies');
    assert.equal(fs.existsSync(path.join(dir, 'human-ui.token')), false, 'human-ui.token file must never be written');

    // /api/gate without Origin or Sec-Fetch-Site MUST be 403
    const noOriginGate = await fetch(`${baseUrl}/api/gate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ action: 'external_send', target_id: 'chat1', payload: { text: 'ping' } }),
    });
    assert.equal(noOriginGate.status, 403);
    assert.equal((await noOriginGate.json()).code, 'ORIGIN_REQUIRED');

    for (const body of [
      { action: 'merge_worktree', repo_dir: repoDir, branch_name: wt.branch_name, base_ref: 'main' },
      { action: 'delete_dirty_worktree', repo_dir: repoDir, worktree_path: wt.worktree_path },
      { action: 'delete_branch', repo_dir: repoDir, branch_name: wt.branch_name },
      { action: 'external_send', target_id: 'chat1', payload: { text: 'ping' } },
    ]) {
      const res = await fetch(`${baseUrl}/api/gate`, { method: 'POST', headers: browserHdrs, body: JSON.stringify(body) });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'APPROVAL_REQUIRED');
    }

    // Reverse test (P0-A): no Origin + X-CollabHub-Human-Token header MUST be 403 ORIGIN_REQUIRED
    const curlBypass = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CollabHub-Human-Token': 'anything' },
      body: JSON.stringify({ approval_id: pendingMerge.id, decision: 'approve' }),
    });
    assert.equal(curlBypass.status, 403);
    assert.equal((await curlBypass.json()).code, 'ORIGIN_REQUIRED');

    // Missing Sec-Fetch-Site MUST be 403
    const noFetchSite = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ approval_id: pendingMerge.id, decision: 'approve' }),
    });
    assert.equal(noFetchSite.status, 403);
    assert.equal((await noFetchSite.json()).code, 'SEC_FETCH_SITE_REQUIRED');

    // Header-only token without paired cookie MUST be 403 HUMAN_AUTH_REQUIRED
    const unauthApr = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST', headers: { ...browserHdrs, 'X-CollabHub-Human-Token': 'forged' },
      body: JSON.stringify({ approval_id: pendingMerge.id, decision: 'approve' }),
    });
    assert.equal(unauthApr.status, 403);
    assert.equal((await unauthApr.json()).code, 'HUMAN_AUTH_REQUIRED');

    // One-time console pairing code exchanges ONCE for HttpOnly SameSite=Strict cookie; replay fails!
    const code = getPairingCode();
    assert.ok(code && code.includes('-'));
    const pairOk = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST', headers: browserHdrs, body: JSON.stringify({ code }),
    });
    assert.equal(pairOk.status, 200);
    const setCookie = pairOk.headers.get('set-cookie') || '';
    assert.match(setCookie, /ch_human_session=.*HttpOnly.*SameSite=Strict/i);
    const sessionCookie = setCookie.split(';')[0];

    const pairReplay = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST', headers: browserHdrs, body: JSON.stringify({ code }),
    });
    assert.equal(pairReplay.status, 403);
    assert.equal((await pairReplay.json()).code, 'INVALID_PAIRING_CODE');

    // Paired cookie + Windows Hello denied => 403 HUMAN_PRESENCE_FAILED
    const deniedPresence = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST', headers: { ...browserHdrs, Cookie: sessionCookie },
      body: JSON.stringify({ approval_id: pendingMerge.id, decision: 'approve' }),
    });
    assert.equal(deniedPresence.status, 403);
    assert.equal((await deniedPresence.json()).code, 'HUMAN_PRESENCE_FAILED');

    // Paired cookie + Windows Hello verified => 200 & stamps server-owned 'human:winhello'
    allowPresence = true;
    const okApr = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST', headers: { ...browserHdrs, Cookie: sessionCookie },
      body: JSON.stringify({ approval_id: pendingMerge.id, decision: 'approve' }),
    });
    assert.equal(okApr.status, 200);
    const aprJson = await okApr.json();
    assert.equal(aprJson.approval.decided_by, 'human:winhello');
  } finally {
    await new Promise((r) => server.close(r));
  }

  // 4) CLI approve decision is REMOVED (blocks PTY agent self-approval!) + CLI Tier-2 actions fail closed
  const cliBin = path.join(REPO_ROOT, 'bin', 'collab-hub.mjs');
  const cliEnv = { ...process.env, COLLAB_HUB_DB_PATH: dbPath, COLLAB_HUB_APP_ROOT: dir };
  for (const [argv, expectRe] of [
    [['approve', pendingMerge.id, '--decision', 'approve'], /CLI_APPROVAL_REMOVED/],
    [['merge', '--repo', repoDir, '--branch', wt.branch_name, '--base', 'main'], /APPROVAL_REQUIRED/],
    [['remove-worktree', '--repo', repoDir, '--path', wt.worktree_path, '--delete-branch', '--branch', wt.branch_name], /APPROVAL_REQUIRED/],
    [['external-send', '--target', 'chat1', '--message', 'hello'], /APPROVAL_REQUIRED/],
  ]) {
    let failed = false;
    try { execFileSync(process.execPath, [cliBin, ...argv], { env: cliEnv, encoding: 'utf8', windowsHide: true }); }
    catch (err) {
      failed = true;
      assert.match(String(err.stderr || ''), expectRe);
    }
    assert.equal(failed, true, `CLI ${argv[0]} must fail closed`);
  }

  // 5) P1-2 TOCTOU: pushing a new commit after approval invalidates payload_sha256!
  fs.writeFileSync(path.join(wt.worktree_path, 'sneaky.txt'), 'post-approval\n', 'utf8');
  execFileSync('git', ['add', 'sneaky.txt'], { cwd: wt.worktree_path, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'post-approval commit'], { cwd: wt.worktree_path, windowsHide: true });
  assert.throws(
    () => mergeWorktree(db, { repoDir, branchName: wt.branch_name, baseRef: 'main', approvalId: pendingMerge.id, cfg }),
    (e) => e.code === 'APPROVAL_PAYLOAD_MISMATCH',
    'New commit pushed after approval must be rejected by head_sha binding',
  );

  // 6) Fresh human approval for new HEAD succeeds, records merge audit, and blocks replay
  let freshId = null;
  try { mergeWorktree(db, { repoDir, branchName: wt.branch_name, baseRef: 'main', cfg }); }
  catch (e) { freshId = e.approval_id; }
  decideApproval(db, freshId, { decision: 'approve', verifiedActor: 'human:winhello' });
  const merged = mergeWorktree(db, { repoDir, branchName: wt.branch_name, baseRef: 'main', approvalId: freshId, cfg });
  assert.equal(merged.ok, true);
  assert.throws(() => mergeWorktree(db, { repoDir, branchName: wt.branch_name, baseRef: 'main', approvalId: freshId, cfg }), (e) => e.code === 'APPROVAL_NOT_APPROVED');
  assert.equal(verifyAuditChain(db).ok, true);

  // 7) Clean up check: removeWorktree rejects dirty + deleteBranch without separate approvals
  assert.throws(() => removeWorktree(db, { repoDir, worktreePath: wt.worktree_path, branchName: wt.branch_name, deleteBranch: true }), (e) => e.code === 'APPROVAL_REQUIRED');
  assert.throws(() => requireApproval(db, 'external_send', { targetId: 'p', payload: {} }), (e) => e.code === 'APPROVAL_REQUIRED');

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function decodeJsStringArray(src) {
  const items = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /[\s,]/.test(src[i])) i += 1;
    if (i >= src.length) break;
    const q = src[i];
    assert.ok(q === '\'' || q === '"', `Expected JS string literal in WIN_HELLO_PS at index ${i}`);
    i += 1;
    let val = '';
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') {
        i += 1;
        assert.ok(i < src.length, 'Unterminated escape in WIN_HELLO_PS');
        const esc = src[i];
        if (esc === 'n') val += '\n';
        else if (esc === 'r') val += '\r';
        else if (esc === 't') val += '\t';
        else val += esc;
      } else {
        val += src[i];
      }
      i += 1;
    }
    assert.equal(src[i], q, 'Unterminated JS string literal in WIN_HELLO_PS');
    i += 1;
    items.push(val);
  }
  return items;
}

test('Windows Hello PowerShell AsTask lookup resolves exact 1-param IAsyncOperation`1 overload', { skip: process.platform !== 'win32' }, () => {
  const gatesSrc = fs.readFileSync(path.join(REPO_ROOT, 'core', 'gates.mjs'), 'utf8');
  const arrayMatch = gatesSrc.match(/const WIN_HELLO_PS = \[([\s\S]*?)\]\.join\('; '\);/);
  assert.ok(arrayMatch, 'WIN_HELLO_PS array must exist in core/gates.mjs');

  const psLines = decodeJsStringArray(arrayMatch[1]);
  const winrtIdx = psLines.findIndex((line) => line.includes('UserConsentVerifier'));
  assert.ok(winrtIdx > 0, 'WIN_HELLO_PS must contain AsTask lookup lines before UserConsentVerifier');

  const lookupScript = psLines.slice(0, winrtIdx).join('; ');
  assert.doesNotMatch(lookupScript, /UserConsentVerifier|RequestVerificationAsync|CheckAvailabilityAsync/);

  const probeScript = `${lookupScript}; Write-Output ($m.Name + ":" + $m.IsGenericMethodDefinition + ":" + $m.GetParameters().Count + ":" + $m.GetParameters()[0].ParameterType.Name)`;
  const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probeScript], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(stdout.trim(), 'AsTask:True:1:IAsyncOperation`1');
});
