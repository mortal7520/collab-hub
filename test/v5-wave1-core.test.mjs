import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApprovalRequest } from '../src/approval-gates.mjs';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { createWorktree } from '../src/worktree.mjs';

function makeTempDir(prefix = 'collabhub-v5-w1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ws = path.join(dir, 'ws');
  const wts = path.join(dir, 'worktrees');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(wts, { recursive: true });
  return {
    dir,
    ws,
    wts,
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

function initGitRepo(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo Repo\n');
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export function sum(a, b) {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(dir, 'test', 'app.test.mjs'), 'import assert from "node:assert/strict";\nimport { sum } from "../src/app.mjs";\nassert.equal(sum(1, 2), 3);\n');
  const opts = { cwd: dir, stdio: 'ignore', windowsHide: true };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'user.email', 'test@collab.local'], opts);
  execFileSync('git', ['config', 'user.name', 'Collab Tester'], opts);
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['commit', '-m', 'init'], opts);
}

test('v5 Wave 1: BG-7 DNS-rebinding/Origin guards, BG-1 unified topology & SSE hello cursor, BG-3 decoupled worktree diff & review closure', async () => {
  const tmp = makeTempDir();
  const db = openHubDb(':memory:');
  const repoDir = path.join(tmp.ws, 'alpha-repo');
  initGitRepo(repoDir);

  let server = null;
  try {
    upsertMemberStatus(db, { member: 'codex', channel: 'codex-bridge', state: 'online', detail: 'ready' });
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('t_v5_wt_1', 'b_v5_1', repoDir, 'codex', 'implementer', 'codex-bridge', 'Add multiply helper cleanly', 'Export mul(a, b)', 'running', now, now);
    db.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)').run(
      't_v5_wt_1', 'stdout', 'Editing src/app.mjs', now,
    );
    createApprovalRequest(db, {
      approvalId: 'apr_v5_1',
      actionType: 'task_dispatch',
      member: 'codex',
      projectDir: repoDir,
      batchId: 'b_v5_1',
      summary: 'Confirm staging deployment test',
      payload: { task_id: 't_v5_wt_1' },
      riskLevel: 'high',
    });

    const wt = createWorktree(db, {
      taskId: 't_v5_wt_1',
      repoDir,
      member: 'codex',
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
    });
    assert.equal(fs.existsSync(wt.worktree_path), true);

    // 1. Committed change in src/ + uncommitted change in test/ + untracked README.md delta
    fs.writeFileSync(path.join(wt.worktree_path, 'src', 'app.mjs'), 'export function sum(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n');
    const wtOpts = { cwd: wt.worktree_path, stdio: 'ignore', windowsHide: true };
    execFileSync('git', ['add', 'src/app.mjs'], wtOpts);
    execFileSync('git', ['commit', '-m', 'add mul'], wtOpts);
    fs.writeFileSync(
      path.join(wt.worktree_path, 'test', 'app.test.mjs'),
      'import assert from "node:assert/strict";\nimport test from "node:test";\ntest.skip("temporarily skipped", () => { assert.equal(1, 1); });\n',
    );
    fs.writeFileSync(path.join(wt.worktree_path, 'NOTES.md'), '# Uncommitted Notes\n');

    server = createDashboardServer(db, {
      host: '127.0.0.1',
      port: 0,
      autoPoller: false,
      dispatchDeps: { workspaceRoot: tmp.ws, worktreeRoot: tmp.wts, extraRoots: [tmp.wts] },
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    // BG-7 Host 421 & cross-origin GET/SSE 403
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/v5/topology', headers: { Host: `evil.example:${port}` } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 421);

    const crossOriginGet = await fetch(`http://127.0.0.1:${port}/api/v5/topology`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossOriginGet.status, 403);

    const crossSiteSecFetch = await fetch(`http://127.0.0.1:${port}/api/events/stream`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteSecFetch.status, 403);

    const sameOriginGet = await fetch(`http://127.0.0.1:${port}/api/v5/topology?project_dir=${encodeURIComponent(repoDir)}`, {
      headers: { Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(sameOriginGet.status, 200);
    const topo = await sameOriginGet.json();
    assert.match(topo.cursor, /^e\d+-l\d+$/);
    assert.ok(topo.nodes.some((n) => n.kind === 'agent' && n.id === 'agent:codex'));
    assert.ok(topo.nodes.some((n) => n.kind === 'task' && n.id === 'task:t_v5_wt_1' && n.meta.log_count === 1));
    assert.ok(topo.nodes.some((n) => n.kind === 'worktree' && n.id === 'worktree:t_v5_wt_1'));
    assert.ok(topo.nodes.some((n) => n.kind === 'gate'));
    assert.ok(topo.edges.some((e) => e.kind === 'assigned_to'));
    assert.ok(topo.edges.some((e) => e.kind === 'edits_worktree'));

    // SSE hello cursor frame verification
    const sseText = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events/stream', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        assert.equal(res.statusCode, 200);
        let buf = '';
        res.on('data', (c) => {
          buf += c.toString('utf8');
          if (buf.includes('"type":"connected"') && buf.includes('"type":"hello"')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      setTimeout(() => { req.destroy(); reject(new Error('SSE hello timeout')); }, 3000);
    });
    assert.match(sseText, /"type":"hello"/);

    // BG-3 Read-only manifest must NOT set reviewed_head_sha, must rank risk high -> medium -> low, and auto-detect tampering
    const manRes = await fetch(`http://127.0.0.1:${port}/api/v5/worktrees/diff?task_id=t_v5_wt_1`);
    assert.equal(manRes.status, 200);
    const man = await manRes.json();
    assert.equal(man.review_status, 'unreviewed');
    assert.equal(man.reviewed_head_sha, null);
    assert.equal(man.files_count, 3);
    assert.equal(man.files[0].path, 'test/app.test.mjs');
    assert.equal(man.files[0].risk, 'high');
    assert.equal(man.files[1].path, 'src/app.mjs');
    assert.equal(man.files[1].risk, 'medium');
    assert.equal(man.files[2].path, 'NOTES.md');
    assert.equal(man.files[2].risk, 'low');
    assert.equal(man.tamper_scan.tampered, true);
    assert.ok(man.tamper_scan.findings.some((f) => f.rule === 'skipped_test_added'));

    // BG-3 Traversal block
    const travRes = await fetch(`http://127.0.0.1:${port}/api/v5/worktrees/file-diff?task_id=t_v5_wt_1&path=${encodeURIComponent('../../package.json')}`);
    assert.equal(travRes.status, 400);

    // BG-3 File diff + inline comment + review sign-off + clean merge
    const fileRes = await fetch(`http://127.0.0.1:${port}/api/v5/worktrees/file-diff?task_id=t_v5_wt_1&path=${encodeURIComponent('test/app.test.mjs')}`);
    assert.equal(fileRes.status, 200);
    const fDiff = await fileRes.json();
    assert.match(fDiff.oldContent, /assert\.equal\(sum\(1, 2\), 3\)/);
    assert.match(fDiff.newContent, /test\.skip/);
    assert.match(fDiff.patch, /@@/);

    const hdrs = { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1', Origin: `http://127.0.0.1:${port}` };
    const addCmt = await fetch(`http://127.0.0.1:${port}/api/worktrees/comments/add`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ task_id: 't_v5_wt_1', file_path: 'test/app.test.mjs', line_no: 3, body: 'Remove test.skip and restore sum assertion' }),
    });
    assert.equal(addCmt.status, 200);

    const manAfterCmt = await fetch(`http://127.0.0.1:${port}/api/v5/worktrees/diff?task_id=t_v5_wt_1`).then((r) => r.json());
    assert.equal(manAfterCmt.files[0].open_comments, 1);
    assert.equal(manAfterCmt.review_status, 'unreviewed');

    // Cleanly fix & commit test file + notes, then explicit POST /api/worktrees/review -> merge
    fs.writeFileSync(
      path.join(wt.worktree_path, 'test', 'app.test.mjs'),
      'import assert from "node:assert/strict";\nimport { sum, mul } from "../src/app.mjs";\nassert.equal(sum(1, 2), 3);\nassert.equal(mul(3, 4), 12);\n',
    );
    execFileSync('git', ['add', '-A'], wtOpts);
    execFileSync('git', ['commit', '-m', 'restore tests cleanly'], wtOpts);

    const revRes = await fetch(`http://127.0.0.1:${port}/api/worktrees/review`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ task_id: 't_v5_wt_1' }),
    });
    assert.equal(revRes.status, 200);

    const manReviewed = await fetch(`http://127.0.0.1:${port}/api/v5/worktrees/diff?task_id=t_v5_wt_1`).then((r) => r.json());
    assert.equal(manReviewed.review_status, 'reviewed_current');
    assert.equal(manReviewed.tamper_scan.tampered, false);

    const mergeRes = await fetch(`http://127.0.0.1:${port}/api/worktrees/merge`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ task_id: 't_v5_wt_1', confirmed: true, cleanup: true }),
    });
    assert.equal(mergeRes.status, 200);
    const merged = await mergeRes.json();
    assert.equal(merged.merged, true);
  } finally {
    if (server) await server.shutdown();
    db.close();
    tmp.cleanup();
  }
});
