import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runBlindReview } from '../adapters/review.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { openDb } from '../core/db.mjs';
import { runDelegatePipeline } from '../core/workflow.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

const large = 'changed line\n'.repeat(2500);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '.ch-intake-'));
  const db = openDb(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repoDir, 'data.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const cfg = { appRoot: root, dataDir: root, worktreeDir: path.join(root, 'wt') };
  return { db, git, repoDir, cfg };
}

function assertIncomplete(result) {
  assert.equal(result.ok, false);
  assert.equal(result.diff_truncated, true);
  assert.equal(result.review_status, 'incomplete');
  assert.equal(result.error_code, 'REVIEW_SCOPE_INCOMPLETE');
  assert.equal(result.executed, false);
  assert.equal(result.packet.diff_truncated, true);
  assert.equal(result.review_text, undefined);
  assert.equal(result.pending_remote, undefined);
  assert.equal(result.external_id, undefined);
}

test('CLI and MCP expose incomplete previews and execution stops before any reviewer call', async (t) => {
  const { db, git, repoDir, cfg } = fixture(t);
  git('checkout', '-q', '-b', 'collab/codex/intake');
  fs.writeFileSync(path.join(repoDir, 'data.txt'), large);
  git('commit', '-am', 'large change');
  const cli = await runDbCommand(db, 'review', null, { repo: repoDir, reviewer: 'claude' }, cfg);
  const mcp = await handleMcpJsonRpc(db, {
    id: 1, method: 'tools/call', params: {
      name: 'collab_review', arguments: { repo_dir: repoDir, reviewer_member: 'claude' },
    },
  }, cfg);
  assertIncomplete(cli);
  assertIncomplete(mcp.result.structuredContent);
  for (const response of [{ ok: true, text: 'PASS' }, { pending_remote: true, external_id: 'remote' }]) {
    const testExecutor = t.mock.fn(async () => response);
    const result = await runBlindReview(db, { repoDir, cfg, reviewerMember: 'claude', execute: true, testExecutor });
    assert.equal(testExecutor.mock.callCount(), 0);
    assertIncomplete(result);
    assert.equal(result.verified_commit_author, true);
    assert.equal(result.author_source, 'collab_branch');
    assert.notEqual(result.author_family, result.reviewer_family);
  }
});

test('working tree preserves host attribution and distinguishes pending, executed and clipped untracked files', async (t) => {
  const { db, repoDir, cfg } = fixture(t);
  const prior = process.env.CLAUDECODE;
  process.env.CLAUDECODE = '1';
  t.after(() => {
    if (prior === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prior;
  });
  const opts = { repoDir, cfg, workingTree: true, reviewerMember: 'codex' };
  const run = (turn) => runBlindReview(db, { ...opts, execute: !!turn, testExecutor: async () => turn });
  await assert.rejects(runBlindReview(db, { ...opts, reviewerMember: 'claude' }), { code: 'SAME_FAMILY_REVIEW_FORBIDDEN' });
  const file = path.join(repoDir, 'extra.txt');
  fs.writeFileSync(file, 'small\n');
  const preview = await run();
  assert.equal(preview.review_status, 'prepared');
  assert.equal(preview.diff_truncated, false);
  assert.equal(preview.executed, false);
  const pending = await run({ pending_remote: true, external_id: 'remote' });
  assert.equal(pending.review_status, 'pending');
  assert.equal(pending.diff_truncated, false);
  assert.equal(pending.ok, false);
  assert.equal(pending.external_id, 'remote');
  const done = await run({ ok: true, text: 'REJECT' });
  assert.equal(done.review_status, 'executed');
  assert.equal(done.diff_truncated, false);
  assert.equal(done.ok, true);
  fs.writeFileSync(file, 'x'.repeat(4001));
  assertIncomplete(await run());
  const testExecutor = t.mock.fn(async () => ({ ok: true, text: 'PASS' }));
  const clipped = await runBlindReview(db, { ...opts, execute: true, testExecutor });
  assert.equal(testExecutor.mock.callCount(), 0);
  assertIncomplete(clipped);
  assert.equal(clipped.author_source, 'working_tree_host');
  assert.equal(clipped.verified_commit_author, false);
});

test('delegate blocks incomplete pinned branches before review dispatch', async (t) => {
  const { db, repoDir, cfg } = fixture(t);
  for (const executeReview of [false, true]) {
    const reviewer = t.mock.fn(async () => ({ ok: true, text: 'PASS' }));
    const result = await runDelegatePipeline(db, {
      repoDir, cfg, member: 'codex', reviewerMember: 'claude', prompt: 'update data', executeReview,
      testExecutor: async (_agent, { intent, cwd }) => {
        if (intent === 'review') return reviewer();
        fs.writeFileSync(path.join(cwd, 'data.txt'), large);
        return { ok: true, text: 'updated' };
      },
    });
    assert.equal(result.implementation_completed, true);
    assert.equal(result.ok, false);
    assert.equal(result.review_status, 'incomplete');
    assert.equal(result.merge_ready, false);
    assert.equal(result.merge_status, 'blocked');
    assert.equal(result.review.status, 'incomplete');
    assert.equal(result.review.author_source, 'task_db');
    assert.equal(reviewer.mock.callCount(), 0);
    assertIncomplete(result.review);
  }
});

test('delegate keeps implementation prompts private and passes only explicit review specs', async (t) => {
  const { db, repoDir, cfg } = fixture(t);
  const prompt = 'AUTHOR_ONLY update data';
  for (const spec of [undefined, 'Confirm the new data value']) {
    let implementation;
    let review;
    const result = await runDelegatePipeline(db, {
      repoDir, cfg, member: 'codex', reviewerMember: 'claude', prompt, spec, executeReview: true,
      testExecutor: async (_agent, opts) => {
        if (opts.intent === 'review') review = opts.prompt;
        else {
          implementation = opts.prompt;
          fs.writeFileSync(path.join(opts.cwd, 'data.txt'), 'updated\n');
        }
        return { ok: true, text: 'done' };
      },
    });
    assert.equal(result.review_status, 'executed');
    assert.equal(implementation, prompt);
    assert.doesNotMatch(review, /AUTHOR_ONLY/);
    assert.ok(review.includes(spec || '(no spec provided)'));
  }
});
