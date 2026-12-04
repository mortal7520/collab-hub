import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGitCatFileBatchSession } from '../src/git-plumbing.mjs';
import { runGitBatchRead, closeAllGitBatchSessions } from '../src/packs/git-plumbing/index.mjs';

test('git batch readers preserve mixed frames, pending requests, and idle restart', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'collab-git-frames-'));
  const session = createGitCatFileBatchSession(repo, { idleMs: 1 });
  try {
    const git = (args, input) => execFileSync('git', args, { cwd: repo, input, windowsHide: true, encoding: 'utf8' }).trim();
    git(['init', '--quiet']);
    const binary = Buffer.alloc(1024 * 1024 + 17);
    for (let i = 0; i < binary.length; i++) binary[i] = i % 256;
    const oid = git(['hash-object', '-w', '--stdin'], binary);
    const empty = git(['hash-object', '-w', '--stdin'], Buffer.alloc(0));
    const [info, big, missing, zero] = await Promise.all([
      session.readObject(oid, { infoOnly: true }), session.readObject(oid),
      session.readObject('missing with spaces'), session.readObject(empty),
    ]);
    assert.deepEqual(info, { missing: false, oid, size: binary.length, type: 'blob', content: null });
    assert.deepEqual(big.content, binary);
    assert.deepEqual(missing, { missing: true, oid: 'missing with spaces', type: null, size: 0, content: null });
    assert.deepEqual(zero.content, Buffer.alloc(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [again, bad] = await session.readManyBlobs([empty, '']);
    assert.deepEqual(again.content, Buffer.alloc(0));
    assert.match(bad.error, /empty/i);
    const pending = session.readObject(oid);
    session.close();
    await assert.rejects(pending, /closed/i);
    assert.equal((await session.readObject(empty)).size, 0);
    const pack = await runGitBatchRead({ repo_dir: repo, spec: empty });
    assert.deepEqual(pack, { ok: true, missing: false, oid: empty, type: 'blob', size: 0, text: '' });
  } finally {
    session.close();
    closeAllGitBatchSessions();
    await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
