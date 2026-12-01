import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { appendTaskLog } from '../src/executors.mjs';
import { buildGlanceState } from '../src/hud.mjs';
import { createWorktree } from '../src/worktree.mjs';

function makeTempDir(prefix = 'collabhub-v5-w2-') {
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
  fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const v = 1;\n');
  const opts = { cwd: dir, stdio: 'ignore', windowsHide: true };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'user.email', 'test@collab.local'], opts);
  execFileSync('git', ['config', 'user.name', 'Collab Tester'], opts);
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['commit', '-m', 'init'], opts);
}

test('v5 Wave 2: BG-2 structured steps, BG-4 causal checkpoint fork with hidden git ref, and BG-5 DAG cycles + ui-layout persistence', async () => {
  const tmp = makeTempDir();
  const db = openHubDb(path.join(tmp.dir, 'hub.db'));
  const repoDir = path.join(tmp.ws, 'wave2-repo');
  initGitRepo(repoDir);

  let server = null;
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 320);

    upsertMemberStatus(db, { member: 'codex', channel: 'codex-bridge', state: 'working', detail: 'running' });
    upsertMemberStatus(db, { member: 'claude', channel: 'claude-bridge', state: 'online', detail: 'ready' });
    const now = new Date().toISOString();

    for (const [tid, title, member, state] of [
      ['t_w2_a', 'Implement base module', 'codex', 'running'],
      ['t_w2_b', 'Verify downstream module', 'claude', 'created'],
    ]) {
      db.prepare(`
        INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
        VALUES (?, 'b_w2_1', ?, ?, 'implementer', 'bridge', ?, 'Work on repo', ?, ?, ?)
      `).run(tid, repoDir, member, title, state, now, now);
    }

    // BG-2: Structured step parser via appendTaskLog + hud step_pips
    appendTaskLog('t_w2_a', 'stdout', 'tool: search_code in src/index.mjs', db);
    appendTaskLog('t_w2_a', 'stdout', 'editing src/index.mjs with new exports', db);
    appendTaskLog('t_w2_a', 'stdout', '[verify] node --test test/app.test.mjs -> 4/4 passed', db);
    appendTaskLog('t_w2_a', 'stderr', 'AssertionError: edge case failed', db);

    const wt = createWorktree(db, {
      taskId: 't_w2_a',
      repoDir,
      member: 'codex',
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
    });
    fs.writeFileSync(path.join(wt.worktree_path, 'src', 'index.mjs'), 'export const v = 2;\nexport const extra = true;\n');
    const wtOpts = { cwd: wt.worktree_path, encoding: 'utf8', windowsHide: true };
    execFileSync('git', ['add', '-A'], wtOpts);
    execFileSync('git', ['commit', '-m', 'checkpoint v2'], wtOpts);
    const sourceHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], wtOpts).trim();

    const glance = buildGlanceState(db);
    const codexHerd = glance.herd.find((h) => h.member === 'codex');
    assert.ok(codexHerd);
    assert.equal(codexHerd.step_pips.source, 'task_steps');
    assert.equal(codexHerd.step_pips.total, 4);
    assert.equal(codexHerd.step_pips.done, 3);
    assert.equal(codexHerd.step_pips.errors, 1);

    server = createDashboardServer(db, {
      host: '127.0.0.1',
      port: 0,
      autoPoller: false,
      dispatchDeps: { workspaceRoot: tmp.ws, worktreeRoot: tmp.wts, extraRoots: [tmp.wts] },
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const postHeaders = {
      'Content-Type': 'application/json',
      'X-CollabHub-Csrf': '1',
      Origin: base,
    };

    // BG-2 HTTP check & topology telemetry
    const stepsRes = await fetch(`${base}/api/v5/tasks/steps?task_id=t_w2_a`);
    assert.equal(stepsRes.status, 200);
    const stepsJson = await stepsRes.json();
    assert.equal(stepsJson.steps.length, 4);
    assert.equal(stepsJson.steps[0].kind, 'tool_call');
    assert.equal(stepsJson.steps[1].kind, 'file_edit');
    assert.equal(stepsJson.steps[1].file_path, 'src/index.mjs');
    assert.equal(stepsJson.steps[2].kind, 'test_run');
    assert.equal(stepsJson.steps[3].status, 'error');

    const topoRes = await fetch(`${base}/api/v5/topology?project_dir=${encodeURIComponent(repoDir)}`);
    assert.equal(topoRes.status, 200);
    const topo = await topoRes.json();
    const taskANode = topo.nodes.find((n) => n.id === 'task:t_w2_a');
    assert.equal(taskANode.meta.steps_total, 4);
    assert.equal(taskANode.meta.steps_done, 3);
    assert.equal(taskANode.meta.steps_errors, 1);

    // BG-5: Persistent DAG edges + cycle rejection (409 DAG_CYCLE)
    const depOk = await fetch(`${base}/api/tasks/dependencies`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ task_id: 't_w2_b', depends_on: ['t_w2_a'] }),
    });
    assert.equal(depOk.status, 200);
    const depOkJson = await depOk.json();
    assert.deepEqual(depOkJson.depends_on, ['t_w2_a']);

    const depCycle = await fetch(`${base}/api/tasks/dependencies`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ task_id: 't_w2_a', depends_on: ['t_w2_b'] }),
    });
    assert.equal(depCycle.status, 409);
    const depCycleJson = await depCycle.json();
    assert.equal(depCycleJson.code, 'DAG_CYCLE');

    // BG-5: UI layout persistence + CSRF check on PUT
    const putNoCsrf = await fetch(`${base}/api/v5/ui-layout`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ scope: 'topology:global', layout: { pinnedNodes: { 'task:t_w2_a': { x: 120, y: 240 } } } }),
    });
    assert.equal(putNoCsrf.status, 403);

    const putOk = await fetch(`${base}/api/v5/ui-layout`, {
      method: 'PUT',
      headers: postHeaders,
      body: JSON.stringify({
        scope: 'topology:global',
        layout: { pinnedNodes: { 'task:t_w2_a': { x: 120, y: 240 } } },
      }),
    });
    assert.equal(putOk.status, 200);

    const getLayout = await fetch(`${base}/api/v5/ui-layout?scope=${encodeURIComponent('topology:global')}`);
    assert.equal(getLayout.status, 200);
    const layoutData = await getLayout.json();
    assert.deepEqual(layoutData.layout.pinnedNodes['task:t_w2_a'], { x: 120, y: 240 });

    // BG-4: Causal Checkpoint Fork -> hidden Git ref + parallel worktree + steering + task row
    const forkRes = await fetch(`${base}/api/v4/trace-replay/fork`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({
        source_task_id: 't_w2_a',
        from_step: 'step-2',
        override_member: 'claude',
        override_prompt: 'Counterfactual branch keeping v=2 safe',
        inject_steering: 'Ensure strict negative test coverage',
      }),
    });
    assert.equal(forkRes.status, 201);
    const forkJson = await forkRes.json();
    assert.ok(forkJson.task.task_id.startsWith('fork_'));
    assert.equal(forkJson.task.parent_task_id, 't_w2_a');
    assert.equal(forkJson.task.member, 'claude');
    assert.equal(forkJson.checkpoint_sha, sourceHeadSha);
    assert.equal(forkJson.checkpoint_ref, `refs/collabhub/checkpoints/${forkJson.task.task_id}`);
    assert.ok(forkJson.worktree && fs.existsSync(forkJson.worktree.worktree_path));
    assert.ok(fs.readFileSync(path.join(forkJson.worktree.worktree_path, 'src', 'index.mjs'), 'utf8').includes('export const extra = true'));
    assert.equal(forkJson.steering_note.instruction, 'Ensure strict negative test coverage');

    const refResolved = execFileSync('git', ['rev-parse', '--verify', forkJson.checkpoint_ref], {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    assert.equal(refResolved, sourceHeadSha);
  } finally {
    if (server) await server.shutdown();
    db.close();
    tmp.cleanup();
  }
});
