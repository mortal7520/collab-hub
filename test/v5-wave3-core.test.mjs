import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeWorktreePreflightConflicts, forkFromTraceCheckpoint } from '../src/collab-v5.mjs';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { hubBus } from '../src/event-bus.mjs';
import { createWorktree } from '../src/worktree.mjs';
import { createWorktreeWatcher } from '../src/worktree-watcher.mjs';

function makeTempDir(prefix = 'collabhub-v5-w3-') {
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
  fs.writeFileSync(path.join(dir, 'src', 'core.mjs'), 'export function calc(x) {\n  return x * 2;\n}\n');
  fs.writeFileSync(path.join(dir, 'src', 'alpha.mjs'), 'export const alpha = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'beta.mjs'), 'export const beta = 2;\n');
  const opts = { cwd: dir, stdio: 'ignore', windowsHide: true };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'user.email', 'test@collab.local'], opts);
  execFileSync('git', ['config', 'user.name', 'Collab Tester'], opts);
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['commit', '-m', 'init'], opts);
}

function commitAll(cwd, msg) {
  const opts = { cwd, stdio: 'ignore', windowsHide: true };
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['commit', '-m', msg], opts);
}

test('v5 Wave 3: BG-6 speculative git merge-tree preflight, uncommitted overlap, fs.watch broadcaster & HTTP guards', async () => {
  const tmp = makeTempDir();
  const db = openHubDb(path.join(tmp.dir, 'hub.db'));
  const repoDir = path.join(tmp.ws, 'wave3-repo');
  initGitRepo(repoDir);

  let server = null;
  let watcher = null;
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 320);

    upsertMemberStatus(db, { member: 'codex', channel: 'codex-bridge', state: 'working', detail: 'wt a' });
    upsertMemberStatus(db, { member: 'claude', channel: 'claude-bridge', state: 'working', detail: 'wt b' });
    const now = new Date().toISOString();

    for (const [tid, member, title] of [
      ['t_w3_a', 'codex', 'Task A edit alpha'],
      ['t_w3_b', 'claude', 'Task B edit beta'],
    ]) {
      db.prepare(`
        INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
        VALUES (?, 'b_w3_1', ?, ?, 'implementer', 'bridge', ?, 'Work on repo', 'running', ?, ?)
      `).run(tid, repoDir, member, title, now, now);
    }

    const wtA = createWorktree(db, {
      taskId: 't_w3_a',
      repoDir,
      member: 'codex',
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
    });
    const wtB = createWorktree(db, {
      taskId: 't_w3_b',
      repoDir,
      member: 'claude',
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
    });

    // 1. Disjoint edits -> speculative merge-tree reports clean
    fs.writeFileSync(path.join(wtA.worktree_path, 'src', 'alpha.mjs'), 'export const alpha = 10;\n');
    commitAll(wtA.worktree_path, 'update alpha');
    fs.writeFileSync(path.join(wtB.worktree_path, 'src', 'beta.mjs'), 'export const beta = 20;\n');
    commitAll(wtB.worktree_path, 'update beta');

    const cleanRes = computeWorktreePreflightConflicts(db, { projectDir: repoDir });
    assert.equal(cleanRes.worktrees_checked, 2);
    assert.equal(cleanRes.pairs_checked, 1);
    assert.equal(cleanRes.status, 'clean');
    assert.equal(cleanRes.total_conflicts, 0);

    // 2. Conflicting commits on same line of src/core.mjs -> real 3-way merge_tree_conflict (without touching main!)
    const mainHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
    fs.writeFileSync(path.join(wtA.worktree_path, 'src', 'core.mjs'), 'export function calc(x) {\n  return x * 3;\n}\n');
    commitAll(wtA.worktree_path, 'triple calc in A');
    fs.writeFileSync(path.join(wtB.worktree_path, 'src', 'core.mjs'), 'export function calc(x) {\n  return x * 5;\n}\n');
    commitAll(wtB.worktree_path, '5x calc in B');

    const conflictRes = computeWorktreePreflightConflicts(db, { projectDir: repoDir });
    assert.equal(conflictRes.status, 'conflict');
    assert.equal(conflictRes.pair_conflicts.length, 1);
    assert.equal(conflictRes.pair_conflicts[0].kind, 'merge_tree_conflict');
    assert.ok(conflictRes.pair_conflicts[0].conflict_files.includes('src/core.mjs'));
    const mainHeadAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
    assert.equal(mainHeadAfter, mainHeadBefore, 'speculative preflight must never mutate main HEAD');

    // 3. Uncommitted overlap detection on disjoint committed history
    const wtC = createWorktree(db, {
      taskId: 't_w3_c',
      repoDir,
      member: 'agy',
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
    });
    fs.writeFileSync(path.join(wtA.worktree_path, 'src', 'shared_draft.mjs'), 'export const d = 1;\n');
    fs.writeFileSync(path.join(wtC.worktree_path, 'src', 'shared_draft.mjs'), 'export const d = 2;\n');
    const overlapRes = computeWorktreePreflightConflicts(db, { projectDir: repoDir });
    const uncommPair = overlapRes.pair_conflicts.find((p) => p.kind === 'uncommitted_overlap');
    assert.ok(uncommPair, 'expected uncommitted_overlap conflict between wtA and wtC');
    assert.ok(uncommPair.conflict_files.includes('src/shared_draft.mjs'));

    // 4. Live fs.watch broadcaster: ignores .git/ and debounces source edits into worktree.changed on hubBus
    const eventsBeforeCount = Number(db.prepare('SELECT COUNT(*) AS c FROM events').get().c || 0);
    const seen = [];
    const onEvt = (evt) => {
      if (evt?.type === 'worktree.changed') seen.push(evt);
    };
    hubBus.on('hub-event', onEvt);
    watcher = createWorktreeWatcher(db, { debounceMs: 40, reconcileIntervalMs: 60000 });
    const st = watcher.start();
    assert.equal(st.enabled, true);
    assert.ok(st.watched_count >= 2);

    // Private CLI intermediates and dependency caches are outside the project inventory.
    const scratch = fs.mkdtempSync(path.join(wtA.worktree_path, 'src', '.collabhub-tmp-'));
    fs.writeFileSync(path.join(scratch, 'generated.ts'), 'export const temporary = true;');
    fs.mkdirSync(path.join(wtA.worktree_path, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(wtA.worktree_path, 'node_modules', 'pkg', 'ignored.js'), 'ignored\n');
    fs.writeFileSync(path.join(wtA.worktree_path, 'src', 'scratch.tmp'), 'ignored\n');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(seen.length, 0, 'ignored node_modules and .tmp edits must not emit worktree.changed');

    // Edit real file inside wtA -> should emit worktree.changed with zero SQLite events bloat
    fs.writeFileSync(path.join(wtA.worktree_path, 'src', 'alpha.mjs'), 'export const alpha = 999;\n');
    fs.writeFileSync(path.join(wtA.worktree_path, 'src', '.collabhub-tmp-notes.md'), 'normal file');
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && seen.length === 0) {
      await new Promise((r) => setTimeout(r, 40));
    }
    hubBus.off('hub-event', onEvt);
    assert.ok(seen.length >= 1, 'expected worktree.changed event on hubBus after file edit');
    assert.equal(seen[0].task_id, 't_w3_a');
    assert.ok(seen[0].changed_files.some((f) => f.includes('alpha.mjs')));
    assert.ok(seen[0].changed_files.some((f) => f.includes('.collabhub-tmp-notes.md')));
    const eventsAfterCount = Number(db.prepare('SELECT COUNT(*) AS c FROM events').get().c || 0);
    assert.equal(eventsAfterCount, eventsBeforeCount, 'worktree.changed must stay in-memory and not bloat SQLite events');

    watcher.close();
    assert.equal(watcher.getStatus().enabled, false);
    assert.equal(watcher.getStatus().watched_count, 0);

    // 5. HTTP preflight GET/POST routes + CSRF guard
    server = createDashboardServer(db, {
      host: '127.0.0.1',
      port: 0,
      enableWorktreeWatcher: false,
      dispatchDeps: { workspaceRoot: tmp.ws, worktreeRoot: tmp.wts },
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const getRes = await fetch(`${base}/api/v5/worktrees/preflight?project_dir=${encodeURIComponent(repoDir)}`);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.status, 'conflict');

    const crossPost = await fetch(`${base}/api/v5/worktrees/preflight`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
        'X-CollabHub-CSRF': '1',
      },
      body: JSON.stringify({ project_dir: repoDir }),
    });
    assert.equal(crossPost.status, 403);

    const samePost = await fetch(`${base}/api/v5/worktrees/preflight`, {
      method: 'POST',
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
        'X-CollabHub-CSRF': '1',
      },
      body: JSON.stringify({ project_dir: repoDir }),
    });
    assert.equal(samePost.status, 200);
    const postBody = await samePost.json();
    assert.equal(postBody.status, 'conflict');
    assert.ok(postBody.pair_conflicts.some((c) => c.conflict_files.includes('src/core.mjs')));

    // 6. forkFromTraceCheckpoint partial failure cleans up hidden ref & orphan worktree
    assert.throws(
      () => forkFromTraceCheckpoint(db, {
        sourceTaskId: 't_w3_a',
        overrideMember: 'nonexistent_agent',
        workspaceRoot: tmp.ws,
        worktreeRoot: tmp.wts,
      }),
      /Unknown or disabled target agent/,
    );
    db.exec(`
      CREATE TRIGGER fail_fork_insert BEFORE INSERT ON tasks
      WHEN NEW.task_id LIKE 'fork_%'
      BEGIN
        SELECT RAISE(ABORT, 'injected_fork_tx_fail');
      END;
    `);
    assert.throws(
      () => forkFromTraceCheckpoint(db, {
        sourceTaskId: 't_w3_a',
        overridePrompt: 'Rollback test prompt',
        workspaceRoot: tmp.ws,
        worktreeRoot: tmp.wts,
      }),
      /injected_fork_tx_fail/,
    );
    db.exec('DROP TRIGGER IF EXISTS fail_fork_insert;');
    const leakedRefs = execFileSync('git', ['for-each-ref', 'refs/collabhub/checkpoints'], {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    assert.equal(leakedRefs, '', 'checkpoint ref must be rolled back on post-checkout SQLite failure');
    const leakedWts = db.prepare("SELECT task_id FROM worktrees WHERE task_id LIKE 'fork_%'").all();
    assert.equal(leakedWts.length, 0, 'orphan forked worktree DB rows must be rolled back');
  } finally {
    try { watcher?.close(); } catch {}
    if (server) {
      await server.shutdown({ drainMs: 500 });
    }
    db.close();
    tmp.cleanup();
  }
});
