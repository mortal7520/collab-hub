import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBlindReviewPacket } from '../adapters/diff.mjs';

function makeTempDir(prefix) {
  const sysTmp = os.tmpdir();
  if (process.platform === 'win32' && /(?:^|[\\/])sbx-[^\\/]+(?:[\\/]|$)/i.test(sysTmp)) {
    try {
      const cwd = process.cwd();
      fs.accessSync(cwd, fs.constants.W_OK);
      return fs.mkdtempSync(path.join(cwd, `.${prefix}`));
    } catch { /* fall back to os.tmpdir() */ }
  }
  return fs.mkdtempSync(path.join(sysTmp, prefix));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
}

function extractDiffSection(packet) {
  return packet.prompt.split('## Unified Diff\n')[1] || '';
}

test('adapters/diff.mjs reflects clipped large untracked file on packet.diff_truncated, excludes secrets/binaries, and never follows symlinks', () => {
  const tmpDir = makeTempDir('collab-diff-untracked-');
  const repoDir = path.join(tmpDir, 'repo');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  try {
    initGitRepo(repoDir);

    fs.writeFileSync(path.join(repoDir, 'src', 'small.mjs'), 'export const x = 1;\n', 'utf8');
    const smallPacket = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'small new file' });
    assert.equal(smallPacket.diff_truncated, false);
    assert.match(smallPacket.prompt, /src\/small\.mjs/);

    const largeLines = Array.from({ length: 180 }, (_, i) => `export const line_${i} = '${'a'.repeat(40)}';`).join('\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'large-new.mjs'), largeLines, 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=TOP_SECRET_ENV_VALUE_12345\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0x47, 0x00, 0x0a]));

    const outsideSecret = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SYMLINK_SECRET_99999\n', 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, path.join(repoDir, 'linked.txt'));
      symlinkCreated = true;
    } catch {
      try {
        fs.symlinkSync(outsideDir, path.join(repoDir, 'linked-dir'), 'junction');
        symlinkCreated = true;
      } catch { /* symlink unsupported in host env */ }
    }

    const largePacket = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'large new file' });
    assert.equal(largePacket.diff_truncated, true);
    const diffSection = extractDiffSection(largePacket);
    assert.ok(diffSection.length <= 12000);
    assert.match(diffSection, /\.\.\. \[untracked truncated: src\/large-new\.mjs\]/);
    assert.ok(!diffSection.includes('.env'));
    assert.ok(!largePacket.prompt.includes('TOP_SECRET_ENV_VALUE_12345'));
    assert.ok(!diffSection.includes('blob.bin'));
    if (symlinkCreated) {
      assert.ok(!largePacket.prompt.includes('OUTSIDE_SYMLINK_SECRET_99999'));
      assert.ok(!diffSection.includes('linked.txt'));
      assert.ok(!diffSection.includes('linked-dir'));
    }

    // Unreadable untracked file sets diff_truncated + incomplete marker; exhausted budget stops reading subsequent files
    const filler = Array.from({ length: 120 }, (_, i) => `export const v_${i} = '${'b'.repeat(40)}';`).join('\n');
    for (let k = 1; k <= 6; k += 1) {
      fs.writeFileSync(path.join(repoDir, 'src', `extra-${k}.mjs`), filler, 'utf8');
    }
    const unreadableFile = path.join(repoDir, 'src', 'a-unreadable.mjs');
    fs.writeFileSync(unreadableFile, 'export const blocked = true;\n', 'utf8');
    const openedPaths = [];
    const origOpenSync = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      const p = String(filePath);
      openedPaths.push(p);
      if (path.resolve(p) === path.resolve(unreadableFile)) {
        const e = new Error('EACCES: permission denied');
        e.code = 'EACCES';
        throw e;
      }
      return origOpenSync(filePath, ...rest);
    };
    try {
      const budgetPacket = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'budget & unreadable check' });
      assert.equal(budgetPacket.diff_truncated, true);
      const budgetDiff = extractDiffSection(budgetPacket);
      assert.ok(budgetDiff.length <= 12000);
      assert.match(budgetDiff, /\.\.\. \[untracked incomplete: 1 file\(s\) unreadable: src\/a-unreadable\.mjs\]/);
      assert.match(budgetDiff, /\.\.\. \[untracked truncated: \d+ file\(s\) omitted:/);
      assert.ok(!budgetDiff.includes('.env'));
      assert.ok(!openedPaths.some((p) => p.endsWith('extra-6.mjs')), 'must stop reading untracked files once budget is exhausted');
    } finally {
      fs.openSync = origOpenSync;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs preserves exact 4000 source chars before + prefixes and bounds file reads', () => {
  const tmpDir = makeTempDir('collab-diff-boundaries-');
  const repoDir = path.join(tmpDir, 'repo');
  try {
    initGitRepo(repoDir);
    const targetFile = path.join(repoDir, 'boundary.txt');
    const header = 'diff --git a/boundary.txt b/boundary.txt\nnew file\n--- /dev/null\n+++ b/boundary.txt\n';
    const marker = '\n... [untracked truncated: boundary.txt]';

    fs.writeFileSync(targetFile, 'a'.repeat(3999), 'utf8');
    const pkt3999 = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '3999 boundary' });
    assert.equal(pkt3999.diff_truncated, false);
    assert.equal(extractDiffSection(pkt3999), `${header}+${'a'.repeat(3999)}`);

    fs.writeFileSync(targetFile, 'b'.repeat(4000), 'utf8');
    const pkt4000 = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '4000 boundary' });
    assert.equal(pkt4000.diff_truncated, false);
    assert.equal(extractDiffSection(pkt4000), `${header}+${'b'.repeat(4000)}`);

    fs.writeFileSync(targetFile, `${'c'.repeat(4000)}X`, 'utf8');
    const pkt4001 = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '4001 boundary' });
    assert.equal(pkt4001.diff_truncated, true);
    assert.equal(extractDiffSection(pkt4001), `${header}+${'c'.repeat(4000)}${marker}`);

    fs.writeFileSync(targetFile, `${'d'.repeat(4000)}${'Y'.repeat(2000)}`, 'utf8');
    const pkt6000 = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '6000 boundary' });
    assert.equal(pkt6000.diff_truncated, true);
    assert.equal(extractDiffSection(pkt6000), `${header}+${'d'.repeat(4000)}${marker}`);

    const multiLine4000 = `${Array.from({ length: 100 }, () => 'm'.repeat(39)).join('\n')}\n`;
    assert.equal(multiLine4000.length, 4000);
    fs.writeFileSync(targetFile, multiLine4000, 'utf8');
    const pktMulti = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '4000 multiline' });
    assert.equal(pktMulti.diff_truncated, false);
    assert.equal(
      extractDiffSection(pktMulti),
      `${header}${multiLine4000.split('\n').map((l) => `+${l}`).join('\n')}`,
    );

    fs.writeFileSync(targetFile, `${'e'.repeat(4000)}${'Z'.repeat(20000)}`, 'utf8');
    const absTarget = path.resolve(targetFile);
    let trackedFd = -1;
    let maxReadBytes = 0;
    const origOpenSync = fs.openSync;
    const origReadSync = fs.readSync;
    fs.openSync = (filePath, ...rest) => {
      const fd = origOpenSync(filePath, ...rest);
      if (path.resolve(String(filePath)) === absTarget) trackedFd = fd;
      return fd;
    };
    fs.readSync = (fd, buffer, offset, length, position) => {
      if (fd === trackedFd) maxReadBytes = Math.max(maxReadBytes, Number(length || 0));
      return origReadSync(fd, buffer, offset, length, position);
    };
    try {
      const pktBounded = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'bounded read' });
      assert.equal(pktBounded.diff_truncated, true);
      assert.equal(extractDiffSection(pktBounded), `${header}+${'e'.repeat(4000)}${marker}`);
      assert.ok(maxReadBytes > 0 && maxReadBytes < 24000, `expected bounded read, got ${maxReadBytes}`);
    } finally {
      fs.openSync = origOpenSync;
      fs.readSync = origReadSync;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs enforces 12000 formatted budget across multiple files, omits late 8996-byte patch with visible marker, and caps summaries', () => {
  const tmpDir = makeTempDir('collab-diff-multifile-');
  const repoDir = path.join(tmpDir, 'repo');
  try {
    initGitRepo(repoDir);

    fs.writeFileSync(path.join(repoDir, '01-first.txt'), '1'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repoDir, '02-second.txt'), '2'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repoDir, '03-third.txt'), '3'.repeat(4000), 'utf8');
    const latePrefix = '@@ -1,1 +1,1 @@\nLATE_8996_PATCH_SENTINEL\n';
    const latePatch = `${latePrefix}${'p'.repeat(8996 - latePrefix.length)}`;
    assert.equal(Buffer.byteLength(latePatch, 'utf8'), 8996);
    fs.writeFileSync(path.join(repoDir, '04-late.patch'), latePatch, 'utf8');

    const openedPaths = [];
    const origOpenSync = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      openedPaths.push(String(filePath));
      return origOpenSync(filePath, ...rest);
    };
    let pkt;
    try {
      pkt = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'multi-file late 8996 patch omission' });
    } finally {
      fs.openSync = origOpenSync;
    }

    assert.equal(pkt.diff_truncated, true);
    const diff = extractDiffSection(pkt);
    assert.ok(diff.length <= 12000, `expected formatted untracked diff <= 12000, got ${diff.length}`);
    assert.ok(diff.includes(`+${'1'.repeat(4000)}`));
    assert.ok(diff.includes(`+${'2'.repeat(4000)}`));
    assert.ok(diff.includes('... [untracked truncated: 03-third.txt]'));
    assert.ok(!diff.includes('LATE_8996_PATCH_SENTINEL'));
    assert.ok(!diff.includes('diff --git a/04-late.patch'));
    assert.ok(!openedPaths.some((p) => p.endsWith('04-late.patch')), 'omitted late patch must not be opened');
    assert.match(diff, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: 04-late\.patch\]/);

    const unreadablePaths = new Set();
    for (let k = 1; k <= 4; k += 1) {
      const bad = path.join(repoDir, `00-unreadable-${k}-${'u'.repeat(55)}.txt`);
      fs.writeFileSync(bad, 'blocked\n', 'utf8');
      unreadablePaths.add(path.resolve(bad));
      const late = path.join(repoDir, `05-omitted-${k}-${'o'.repeat(55)}.txt`);
      fs.writeFileSync(late, 'omitted\n', 'utf8');
    }
    const origOpen2 = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      if (unreadablePaths.has(path.resolve(String(filePath)))) {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return origOpen2(filePath, ...rest);
    };
    try {
      const pkt2 = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'long failed and omitted summaries' });
      assert.equal(pkt2.diff_truncated, true);
      const diff2 = extractDiffSection(pkt2);
      assert.ok(diff2.length <= 12000, `expected combined summaries diff <= 12000, got ${diff2.length}`);
      assert.match(diff2, /\.\.\. \[untracked incomplete: 4 file\(s\) unreadable/);
      assert.match(diff2, /\.\.\. \[untracked truncated: 5 file\(s\) omitted/);
    } finally {
      fs.openSync = origOpen2;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs includes small files, leading double-dot filenames, and unusual filenames via git ls-files -z', () => {
  const tmpDir = makeTempDir('collab-diff-small-names-');
  const repoDir = path.join(tmpDir, 'repo');
  try {
    initGitRepo(repoDir);

    fs.writeFileSync(path.join(repoDir, '..notes.txt'), 'leading double dot note\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', '..nested.txt'), 'nested double dot note\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', "hello world [v1] 'note'.txt"), 'spaces and punctuation\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'café-notes.txt'), 'unicode filename content\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'empty.txt'), '', 'utf8');

    const pkt = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'small and unusual filenames' });
    assert.equal(pkt.diff_truncated, false);
    const diff = extractDiffSection(pkt);
    assert.ok(diff.length <= 12000);
    assert.ok(diff.includes('diff --git a/..notes.txt b/..notes.txt'));
    assert.ok(diff.includes('+leading double dot note'));
    assert.ok(diff.includes('diff --git a/src/..nested.txt b/src/..nested.txt'));
    assert.ok(diff.includes('+nested double dot note'));
    assert.ok(diff.includes("diff --git a/src/hello world [v1] 'note'.txt b/src/hello world [v1] 'note'.txt"));
    assert.ok(diff.includes('+spaces and punctuation'));
    assert.ok(diff.includes('diff --git a/src/café-notes.txt b/src/café-notes.txt'));
    assert.ok(diff.includes('+unicode filename content'));
    assert.ok(diff.includes('diff --git a/empty.txt b/empty.txt'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs enforces final maxDiffChars cap including markers for small limits and untracked patches behind >24000 tracked diffs', () => {
  const tmpDir = makeTempDir('collab-diff-final-cap-');
  const repoDir = path.join(tmpDir, 'repo');
  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'README.md'), `${'t'.repeat(25000)}\n`, 'utf8');
    const untrackedPatch = path.join(repoDir, 'late-untracked.patch');
    fs.writeFileSync(untrackedPatch, '@@ -0,0 +1,1 @@\n+UNTRACKED_BEHIND_LARGE_TRACKED_SENTINEL\n', 'utf8');

    const behindPkt = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'tracked > 24000 clips untracked' });
    assert.equal(behindPkt.diff_truncated, true);
    const behindDiff = extractDiffSection(behindPkt);
    assert.ok(behindDiff.length <= 24000, `expected final diff <= 24000, got ${behindDiff.length}`);
    assert.match(behindDiff, /\.\.\. \[truncated \d+ chars; untracked incomplete\]$/);
    assert.ok(!behindDiff.includes('UNTRACKED_BEHIND_LARGE_TRACKED_SENTINEL'));

    const cappedOverride = buildBlindReviewPacket({ repoDir, workingTree: true, maxDiffChars: 32000, spec: 'override > 24000 stays capped' });
    assert.equal(cappedOverride.diff_truncated, true);
    const cappedOverrideDiff = extractDiffSection(cappedOverride);
    assert.ok(cappedOverrideDiff.length <= 24000, `expected override diff <= 24000, got ${cappedOverrideDiff.length}`);
    assert.match(cappedOverrideDiff, /\.\.\. \[truncated \d+ chars; untracked incomplete\]$/);

    for (const limit of [1, 12, 22, 40, 80]) {
      const p = buildBlindReviewPacket({ repoDir, workingTree: true, maxDiffChars: limit, spec: `small limit ${limit} with untracked` });
      assert.equal(p.diff_truncated, true);
      const d = extractDiffSection(p);
      assert.ok(d.length > 0 && d.length <= limit, `expected diff length in 1..${limit}, got ${d.length}`);
      if (limit >= 22) assert.match(d, /untracked incomplete/i);
    }

    fs.rmSync(untrackedPatch);
    const trackedOnly = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'tracked > 24000 only' });
    assert.equal(trackedOnly.diff_truncated, true);
    const trackedOnlyDiff = extractDiffSection(trackedOnly);
    assert.ok(trackedOnlyDiff.length <= 24000, `expected tracked-only diff <= 24000, got ${trackedOnlyDiff.length}`);
    assert.match(trackedOnlyDiff, /\.\.\. \[truncated \d+ chars\]$/);
    assert.ok(!/untracked incomplete/i.test(trackedOnlyDiff));

    for (const limit of [1, 11, 20, 40]) {
      const p = buildBlindReviewPacket({ repoDir, workingTree: true, maxDiffChars: limit, spec: `small limit ${limit} tracked only` });
      assert.equal(p.diff_truncated, true);
      const d = extractDiffSection(p);
      assert.ok(d.length > 0 && d.length <= limit, `expected tracked-only diff length in 1..${limit}, got ${d.length}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs avoids early reserve false omission and classifies symlinks/secrets before counting uninspected paths', () => {
  const tmpDir = makeTempDir('collab-diff-no-early-reserve-');
  const repoDir = path.join(tmpDir, 'repo');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'c.txt'), 'c'.repeat(3600), 'utf8');
    const zBin = path.join(repoDir, 'z.bin');
    fs.writeFileSync(zBin, Buffer.from([0x41, 0x42, 0x00, 0x43]));

    const pktBin = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'a+b+c+z.bin fits without flag' });
    assert.equal(pktBin.diff_truncated, false);
    const diffBin = extractDiffSection(pktBin);
    assert.ok(diffBin.length <= 12000, `expected diff <= 12000, got ${diffBin.length}`);
    assert.ok(diffBin.includes(`+${'a'.repeat(4000)}`));
    assert.ok(diffBin.includes(`+${'b'.repeat(4000)}`));
    assert.ok(diffBin.includes(`+${'c'.repeat(3600)}`));
    assert.ok(!diffBin.includes('z.bin'));

    fs.rmSync(zBin);
    const yBin = path.join(repoDir, 'y.bin');
    const zTxt = path.join(repoDir, 'z.txt');
    fs.writeFileSync(path.join(repoDir, 'c.txt'), 'c'.repeat(3720), 'utf8');
    fs.writeFileSync(yBin, Buffer.from([0x41, 0x00]));
    fs.writeFileSync(zTxt, 'z', 'utf8');
    const pktTightFit = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '4000+4000+3720+1 and preceding NUL binary y.bin all fit' });
    assert.equal(pktTightFit.diff_truncated, false);
    const diffTightFit = extractDiffSection(pktTightFit);
    assert.ok(diffTightFit.length <= 12000, `expected tight-fit diff <= 12000, got ${diffTightFit.length}`);
    assert.ok(diffTightFit.includes('diff --git a/z.txt b/z.txt'));
    assert.ok(diffTightFit.includes('+z'));
    assert.ok(!diffTightFit.includes('y.bin'));

    fs.rmSync(yBin);
    fs.writeFileSync(zTxt, 'z'.repeat(50), 'utf8');
    const pktHonestOmit = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'non-fitting text chunk omitted honestly' });
    assert.equal(pktHonestOmit.diff_truncated, true);
    const diffHonestOmit = extractDiffSection(pktHonestOmit);
    assert.ok(diffHonestOmit.length <= 12000, `expected honest-omit diff <= 12000, got ${diffHonestOmit.length}`);
    assert.ok(!diffHonestOmit.includes('diff --git a/z.txt'));
    assert.match(diffHonestOmit, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: z\.txt\]/);
    fs.rmSync(zTxt);
    fs.writeFileSync(path.join(repoDir, 'c.txt'), 'c'.repeat(3600), 'utf8');
    const outsideSecret = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SYMLINK_SECRET\n', 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, path.join(repoDir, 'z-link.txt'));
      symlinkCreated = true;
    } catch {
      try {
        fs.symlinkSync(outsideDir, path.join(repoDir, 'z-link-dir'), 'junction');
        symlinkCreated = true;
      } catch { /* symlink unsupported in host env */ }
    }
    if (symlinkCreated) {
      const pktLink = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'a+b+c+symlink fits without flag' });
      assert.equal(pktLink.diff_truncated, false);
      const diffLink = extractDiffSection(pktLink);
      assert.ok(diffLink.length <= 12000, `expected diff <= 12000, got ${diffLink.length}`);
      assert.ok(diffLink.includes(`+${'c'.repeat(3600)}`));
      assert.ok(!diffLink.includes('z-link'));
    }

    fs.writeFileSync(path.join(repoDir, 'c.txt'), 'c'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'z-secret.key'), 'PRIVATE_KEY_SENTINEL\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'z-uninspected.bin'), Buffer.from([0x00, 0x01, 0x02]));
    const openedPaths = [];
    const origOpenSync = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      openedPaths.push(String(filePath));
      return origOpenSync(filePath, ...rest);
    };
    let pktPost;
    try {
      pktPost = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'post-exhaustion classification' });
    } finally {
      fs.openSync = origOpenSync;
    }
    assert.equal(pktPost.diff_truncated, true);
    const diffPost = extractDiffSection(pktPost);
    assert.ok(diffPost.length <= 12000, `expected diff <= 12000, got ${diffPost.length}`);
    assert.ok(diffPost.includes('... [untracked truncated: c.txt]'));
    assert.match(diffPost, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: z-uninspected\.bin\]/);
    assert.ok(!openedPaths.some((p) => p.endsWith('z-uninspected.bin')), 'must not read regular file after exhaustion');
    assert.ok(!diffPost.includes('z-secret.key'));
    assert.ok(!pktPost.prompt.includes('PRIVATE_KEY_SENTINEL'));
    if (symlinkCreated) assert.ok(!diffPost.includes('z-link'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs excludes binaries with NUL after 17024 bytes and omits >1 MiB, short-read, and >8 MiB cumulative files with incomplete markers', () => {
  const tmpDir = makeTempDir('collab-diff-binary-scan-');
  const repoDir = path.join(tmpDir, 'repo');
  try {
    initGitRepo(repoDir);

    const lateNul = path.join(repoDir, 'late-nul.bin');
    fs.writeFileSync(
      lateNul,
      Buffer.concat([Buffer.from(`LATE_NUL_PREFIX_SENTINEL\n${'x'.repeat(20000)}`), Buffer.from([0x00]), Buffer.from('tail')]),
    );
    const pktNul = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'late nul binary' });
    assert.equal(pktNul.diff_truncated, false);
    const diffNul = extractDiffSection(pktNul);
    assert.ok(!diffNul.includes('late-nul.bin'));
    assert.ok(!diffNul.includes('LATE_NUL_PREFIX_SENTINEL'));
    fs.rmSync(lateNul);

    const oversized = path.join(repoDir, 'oversized.txt');
    const small = path.join(repoDir, 'small.txt');
    fs.writeFileSync(oversized, `OVERSIZED_PREFIX_SENTINEL\n${'q'.repeat(1024 * 1024)}`, 'utf8');
    fs.writeFileSync(small, 'small ok\n', 'utf8');
    const openedOversized = [];
    const origOpen1 = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      openedOversized.push(String(filePath));
      return origOpen1(filePath, ...rest);
    };
    let pktBig;
    try {
      pktBig = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'oversized > 1 MiB' });
    } finally {
      fs.openSync = origOpen1;
    }
    assert.equal(pktBig.diff_truncated, true);
    const diffBig = extractDiffSection(pktBig);
    assert.ok(diffBig.length <= 12000, `expected diff <= 12000, got ${diffBig.length}`);
    assert.ok(!diffBig.includes('OVERSIZED_PREFIX_SENTINEL'));
    assert.match(diffBig, /\.\.\. \[untracked incomplete: 1 file\(s\) omitted \(unclassified\): oversized\.txt\]/);
    assert.ok(diffBig.includes('+small ok'));
    assert.ok(!openedOversized.some((p) => p.endsWith('oversized.txt')), 'must not open file exceeding 1 MiB scan limit');
    fs.rmSync(oversized);

    const shortFile = path.join(repoDir, 'short-read.txt');
    fs.writeFileSync(shortFile, `SHORT_READ_PREFIX_SENTINEL\n${'s'.repeat(4000)}`, 'utf8');
    const absShort = path.resolve(shortFile);
    let shortFd = -1;
    const origOpen2 = fs.openSync;
    const origRead2 = fs.readSync;
    fs.openSync = (filePath, ...rest) => {
      const fd = origOpen2(filePath, ...rest);
      if (path.resolve(String(filePath)) === absShort) shortFd = fd;
      else if (fd === shortFd) shortFd = -1;
      return fd;
    };
    fs.readSync = (fd, buffer, offset, length, position) => {
      if (fd === shortFd) return position === 0 ? origRead2(fd, buffer, offset, Math.min(length, 64), 0) : 0;
      return origRead2(fd, buffer, offset, length, position);
    };
    let pktShort;
    try {
      pktShort = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'short read' });
    } finally {
      fs.openSync = origOpen2;
      fs.readSync = origRead2;
    }
    assert.equal(pktShort.diff_truncated, true);
    const diffShort = extractDiffSection(pktShort);
    assert.ok(!diffShort.includes('SHORT_READ_PREFIX_SENTINEL'));
    assert.match(diffShort, /\.\.\. \[untracked incomplete: 1 file\(s\) omitted \(unclassified\): short-read\.txt\]/);
    assert.ok(diffShort.includes('+small ok'));
    fs.rmSync(shortFile);
    fs.rmSync(small);

    const oneMibBin = Buffer.alloc(1024 * 1024, 0x61);
    oneMibBin[oneMibBin.length - 1] = 0x00;
    for (let i = 1; i <= 8; i += 1) {
      fs.writeFileSync(path.join(repoDir, `0${i}-scan.bin`), oneMibBin);
    }
    fs.writeFileSync(path.join(repoDir, '09-after-8mib.txt'), 'AFTER_8MIB_SENTINEL\n', 'utf8');
    const openedAfter = [];
    const origOpen3 = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      openedAfter.push(String(filePath));
      return origOpen3(filePath, ...rest);
    };
    let pktCum;
    try {
      pktCum = buildBlindReviewPacket({ repoDir, workingTree: true, spec: '8 MiB cumulative scan limit' });
    } finally {
      fs.openSync = origOpen3;
    }
    assert.equal(pktCum.diff_truncated, true);
    const diffCum = extractDiffSection(pktCum);
    assert.ok(!diffCum.includes('AFTER_8MIB_SENTINEL'));
    assert.match(diffCum, /\.\.\. \[untracked incomplete: 1 file\(s\) omitted \(unclassified\): 09-after-8mib\.txt\]/);
    assert.ok(!openedAfter.some((p) => p.endsWith('09-after-8mib.txt')), 'must not open files once 8 MiB cumulative scan budget is exhausted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('adapters/diff.mjs stops opening after exact 12000 exhaustion, skips bodies when tracked fills limit, and keeps scanning after an oversized header', () => {
  const tmpDir = makeTempDir('collab-diff-exhaustion-edge-');
  const captureOpens = (fn) => {
    const opened = [];
    const origOpenSync = fs.openSync;
    fs.openSync = (filePath, ...rest) => {
      opened.push(path.resolve(String(filePath)));
      return origOpenSync(filePath, ...rest);
    };
    try {
      return { result: fn(), opened };
    } finally {
      fs.openSync = origOpenSync;
    }
  };
  try {
    // 1) Exact 12000 formatted exhaustion (4000 + 4000 + 3809 => 4063 + 1 + 4063 + 1 + 3872 = 12000)
    const repo1 = path.join(tmpDir, 'exact-12000');
    initGitRepo(repo1);
    const zExact = path.join(repo1, 'z.txt');
    fs.writeFileSync(path.join(repo1, 'a.txt'), 'a'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repo1, 'b.txt'), 'b'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3809), 'utf8');
    fs.writeFileSync(zExact, 'EXACT_12000_TAIL_SENTINEL', 'utf8');
    const exactRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: 'exact 12000 exhaustion' }));
    assert.equal(exactRun.result.diff_truncated, true);
    const diffExact = extractDiffSection(exactRun.result);
    assert.ok(diffExact.length <= 12000, `expected diff <= 12000, got ${diffExact.length}`);
    assert.ok(!exactRun.opened.includes(path.resolve(zExact)), 'must not open z.txt after exact 12000 exhaustion');
    assert.ok(!diffExact.includes('EXACT_12000_TAIL_SENTINEL'));
    assert.match(diffExact, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: z\.txt\]/);

    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3808), 'utf8');
    const nearExactRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: '11999 used skips z.txt open' }));
    assert.equal(nearExactRun.result.diff_truncated, true);
    const diffNearExact = extractDiffSection(nearExactRun.result);
    assert.ok(diffNearExact.length <= 12000, `expected diff <= 12000, got ${diffNearExact.length}`);
    assert.ok(!nearExactRun.opened.includes(path.resolve(zExact)), 'must not open z.txt when 11999 chars are already used');
    assert.ok(!diffNearExact.includes('EXACT_12000_TAIL_SENTINEL'));
    assert.match(diffNearExact, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: z\.txt\]/);

    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3745), 'utf8');
    fs.writeFileSync(zExact, Buffer.alloc(1048576, 97));
    const exact63LargeRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: '63 left skips 1 MiB z.txt open' }));
    assert.equal(exact63LargeRun.result.diff_truncated, true);
    const diffExact63Large = extractDiffSection(exact63LargeRun.result);
    assert.ok(diffExact63Large.length <= 12000, `expected diff <= 12000, got ${diffExact63Large.length}`);
    assert.ok(!exact63LargeRun.opened.includes(path.resolve(zExact)), 'must not open 1 MiB z.txt when only 63 chars remain');
    assert.match(diffExact63Large, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: z\.txt\]/);

    fs.writeFileSync(zExact, '', 'utf8');
    const exact63EmptyRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: '63 left fits empty z.txt at exact 12000' }));
    assert.equal(exact63EmptyRun.result.diff_truncated, false);
    const diffExact63Empty = extractDiffSection(exact63EmptyRun.result);
    assert.equal(diffExact63Empty.length, 12000);
    assert.ok(exact63EmptyRun.opened.includes(path.resolve(zExact)), 'must open empty z.txt when 63 chars fit exact 12000');
    assert.ok(diffExact63Empty.includes('diff --git a/z.txt b/z.txt'));

    const zzBin = path.join(repo1, 'zz.bin');
    const zzzBin = path.join(repo1, 'zzz.bin');
    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3720), 'utf8');
    fs.writeFileSync(zExact, 'z', 'utf8');
    fs.writeFileSync(zzBin, Buffer.from([0x41, 0x00]));
    fs.writeFileSync(zzzBin, Buffer.from([0x42, 0x00]));
    const trailingBinWithZRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: 'trailing NUL binaries after 3720+1 stay unopened' }));
    assert.equal(trailingBinWithZRun.result.diff_truncated, true);
    const diffTrailingBinWithZ = extractDiffSection(trailingBinWithZRun.result);
    assert.ok(diffTrailingBinWithZ.length <= 12000, `expected diff <= 12000, got ${diffTrailingBinWithZ.length}`);
    assert.ok(!trailingBinWithZRun.opened.includes(path.resolve(zzBin)), 'must not open zz.bin when remaining budget is below minimum entry size');
    assert.ok(!trailingBinWithZRun.opened.includes(path.resolve(zzzBin)), 'must not open zzz.bin after exhaustion');
    assert.match(diffTrailingBinWithZ, /\.\.\. \[untracked truncated: 3 file\(s\) omitted: z\.txt, zz\.bin, zzz\.bin\]/);

    fs.rmSync(zExact);
    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3807), 'utf8');
    const trailingBinNoZRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: 'trailing NUL binaries after 3807 stay unopened' }));
    assert.equal(trailingBinNoZRun.result.diff_truncated, true);
    const diffTrailingBinNoZ = extractDiffSection(trailingBinNoZRun.result);
    assert.ok(diffTrailingBinNoZ.length <= 12000, `expected diff <= 12000, got ${diffTrailingBinNoZ.length}`);
    assert.ok(!trailingBinNoZRun.opened.includes(path.resolve(zzBin)), 'must not open zz.bin when 11998 chars are already used');
    assert.ok(!trailingBinNoZRun.opened.includes(path.resolve(zzzBin)), 'must not open zzz.bin after exhaustion');
    assert.match(diffTrailingBinNoZ, /\.\.\. \[untracked truncated: 2 file\(s\) omitted: zz\.bin, zzz\.bin\]/);

    fs.rmSync(zzBin);
    fs.rmSync(zzzBin);
    fs.writeFileSync(zExact, 'EXACT_12000_TAIL_SENTINEL', 'utf8');

    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3749), 'utf8');
    fs.writeFileSync(path.join(repo1, 'd.txt'), Buffer.alloc(1048577, 0x64));
    const unclassifiedRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: 'reserved unclassified notice skips z.txt open' }));
    assert.equal(unclassifiedRun.result.diff_truncated, true);
    const diffUnclassified = extractDiffSection(unclassifiedRun.result);
    assert.ok(diffUnclassified.length <= 12000, `expected diff <= 12000, got ${diffUnclassified.length}`);
    assert.ok(!unclassifiedRun.opened.includes(path.resolve(zExact)), 'must not open z.txt when reserved unclassified notice leaves no remaining budget');
    assert.ok(!diffUnclassified.includes('EXACT_12000_TAIL_SENTINEL'));
    assert.match(diffUnclassified, /\.\.\. \[untracked incomplete: 1 file\(s\) omitted \(unclassified\): d\.txt\]/);
    assert.match(diffUnclassified, /\.\.\. \[untracked truncated: 1 file\(s\) omitted: z\.txt\]/);

    fs.rmSync(zExact);
    const longD = path.join(repo1, 'd'.repeat(180));
    const eFile = path.join(repo1, 'e.txt');
    const fFile = path.join(repo1, 'f.txt');
    fs.writeFileSync(path.join(repo1, 'c.txt'), 'c'.repeat(3567), 'utf8');
    fs.renameSync(path.join(repo1, 'd.txt'), longD);
    fs.writeFileSync(eFile, 'e', 'utf8');
    fs.writeFileSync(fFile, 'f', 'utf8');
    const guardRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo1, workingTree: true, spec: 'terminal exhaustion guard skips e.txt and f.txt' }));
    assert.equal(guardRun.result.diff_truncated, true);
    const diffGuard = extractDiffSection(guardRun.result);
    assert.ok(diffGuard.length <= 12000, `expected diff <= 12000, got ${diffGuard.length}`);
    assert.ok(!guardRun.opened.includes(path.resolve(eFile)), 'must not open e.txt after reserved unclassified notice exhausts budget');
    assert.ok(!guardRun.opened.includes(path.resolve(fFile)), 'must not open f.txt once terminal exhaustion guard is latched');

    const repoTight = path.join(tmpDir, 'tight-summary-fallback');
    initGitRepo(repoTight);
    fs.writeFileSync(path.join(repoTight, 'a.txt'), Buffer.alloc(1048577, 0x61));
    for (let i = 1; i <= 12; i += 1) {
      fs.writeFileSync(path.join(repoTight, `z-${String(i).padStart(2, '0')}.txt`), 'z', 'utf8');
    }
    const tightPkt = buildBlindReviewPacket({ repoDir: repoTight, workingTree: true, maxDiffChars: 54, spec: 'tight summary fallback' });
    assert.equal(tightPkt.diff_truncated, true);
    assert.equal(extractDiffSection(tightPkt), '... [untracked incomplete]');

    // 2) Tracked diff fills effective overall limit: enumerate candidates for explicit incomplete notice without opening bodies
    const repo2 = path.join(tmpDir, 'tracked-fills-limit');
    initGitRepo(repo2);
    const unopenedPatch = path.join(repo2, 'unopened.patch');
    fs.writeFileSync(path.join(repo2, 'README.md'), `${'t'.repeat(25000)}\n`, 'utf8');
    fs.writeFileSync(unopenedPatch, 'UNOPENED_BODY_SENTINEL\n', 'utf8');
    const filledRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo2, workingTree: true, spec: 'tracked > 24000 skips untracked open' }));
    assert.equal(filledRun.result.diff_truncated, true);
    const diffFilled = extractDiffSection(filledRun.result);
    assert.ok(diffFilled.length <= 24000, `expected diff <= 24000, got ${diffFilled.length}`);
    assert.ok(!filledRun.opened.includes(path.resolve(unopenedPatch)), 'must not open untracked body when tracked diff fills limit');
    assert.ok(!diffFilled.includes('UNOPENED_BODY_SENTINEL'));
    assert.match(diffFilled, /\.\.\. \[truncated \d+ chars; untracked incomplete\]$/);

    for (const limit of [1, 12, 22, 40, 80]) {
      const smallRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo2, workingTree: true, maxDiffChars: limit, spec: `small limit ${limit}` }));
      assert.equal(smallRun.result.diff_truncated, true);
      const d = extractDiffSection(smallRun.result);
      assert.ok(d.length > 0 && d.length <= limit, `expected diff length in 1..${limit}, got ${d.length}`);
      if (limit >= 22) assert.match(d, /untracked incomplete/i);
      assert.ok(!smallRun.opened.includes(path.resolve(unopenedPatch)), `must not open untracked body at limit ${limit}`);
    }

    fs.writeFileSync(path.join(repo2, 'README.md'), `${'t'.repeat(200)}\n`, 'utf8');
    const exactTrackedDiff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD'], { cwd: repo2, encoding: 'utf8', windowsHide: true });
    const exactTrackedLen = exactTrackedDiff.length;
    const eqRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo2, workingTree: true, maxDiffChars: exactTrackedLen, spec: 'tracked == limit' }));
    assert.equal(eqRun.result.diff_truncated, true);
    const diffEq = extractDiffSection(eqRun.result);
    assert.ok(diffEq.length <= exactTrackedLen, `expected diff <= ${exactTrackedLen}, got ${diffEq.length}`);
    assert.ok(!eqRun.opened.includes(path.resolve(unopenedPatch)), 'must not open untracked body when tracked diff equals limit');
    assert.match(diffEq, /\.\.\. \[truncated \d+ chars; untracked incomplete\]$/);

    for (const extra of [30, 50]) {
      const tightTrackedRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo2, workingTree: true, maxDiffChars: exactTrackedLen + extra, spec: `tracked + ${extra} preserves tracked diff without opening untracked` }));
      assert.equal(tightTrackedRun.result.diff_truncated, true);
      const diffTightTracked = extractDiffSection(tightTrackedRun.result);
      assert.ok(diffTightTracked.length <= exactTrackedLen + extra, `expected diff <= ${exactTrackedLen + extra}, got ${diffTightTracked.length}`);
      assert.ok(diffTightTracked.startsWith(`${exactTrackedDiff}\n`), `tracked diff must be preserved verbatim at tracked + ${extra}`);
      assert.match(diffTightTracked, /\[untracked incomplete\]$/);
      assert.ok(!tightTrackedRun.opened.includes(path.resolve(unopenedPatch)), `must not open untracked body at tracked + ${extra}`);
      assert.ok(!diffTightTracked.includes('UNOPENED_BODY_SENTINEL'));
    }

    const emptyA = path.join(repo2, 'a.txt');
    fs.writeFileSync(emptyA, '', 'utf8');
    const plus64Run = captureOpens(() => buildBlindReviewPacket({ repoDir: repo2, workingTree: true, maxDiffChars: exactTrackedLen + 64, spec: 'tracked + 64 opens empty a.txt only' }));
    assert.equal(plus64Run.result.diff_truncated, true);
    const diffPlus64 = extractDiffSection(plus64Run.result);
    assert.ok(diffPlus64.length <= exactTrackedLen + 64, `expected diff <= ${exactTrackedLen + 64}, got ${diffPlus64.length}`);
    assert.ok(plus64Run.opened.includes(path.resolve(emptyA)), 'must open empty a.txt when remaining budget fits one entry');
    assert.ok(!plus64Run.opened.includes(path.resolve(unopenedPatch)), 'must not open unopened.patch after empty a.txt fills remaining budget');
    assert.ok(!diffPlus64.includes('UNOPENED_BODY_SENTINEL'));

    fs.rmSync(emptyA);
    fs.rmSync(unopenedPatch);
    const repo2LongName = `d-${'x'.repeat(58)}.txt`;
    assert.equal(repo2LongName.length, 64);
    const repo2Z = path.join(repo2, 'z.txt');
    fs.writeFileSync(path.join(repo2, repo2LongName), 'LONG_REPO2_BODY_SENTINEL', 'utf8');
    fs.writeFileSync(repo2Z, 'x', 'utf8');
    const plus210Run = captureOpens(() => buildBlindReviewPacket({ repoDir: repo2, workingTree: true, maxDiffChars: exactTrackedLen + 210, spec: 'tracked + 210 skips oversized header and includes z.txt' }));
    assert.equal(plus210Run.result.diff_truncated, true);
    const diffPlus210 = extractDiffSection(plus210Run.result);
    assert.ok(diffPlus210.length <= exactTrackedLen + 210, `expected diff <= ${exactTrackedLen + 210}, got ${diffPlus210.length}`);
    assert.ok(plus210Run.opened.includes(path.resolve(repo2Z)), 'shorter z.txt must be opened and included under tracked + 210 budget');
    assert.ok(diffPlus210.includes('diff --git a/z.txt b/z.txt'));
    assert.ok(diffPlus210.includes('\n+x\n'));
    assert.ok(!diffPlus210.includes('LONG_REPO2_BODY_SENTINEL'));
    assert.ok(diffPlus210.includes(`... [untracked truncated: 1 file(s) omitted: ${repo2LongName}]`));

    // 3) Single oversized header does not set exhausted while shorter z.txt still fits with omission marker
    const repo3 = path.join(tmpDir, 'long-header-not-exhausted');
    initGitRepo(repo3);
    const longName = `d-${'x'.repeat(58)}.txt`;
    assert.equal(longName.length, 64);
    const zShort = path.join(repo3, 'z.txt');
    fs.writeFileSync(path.join(repo3, 'a.txt'), 'a'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repo3, 'b.txt'), 'b'.repeat(4000), 'utf8');
    fs.writeFileSync(path.join(repo3, 'c.txt'), 'c'.repeat(3600), 'utf8');
    fs.writeFileSync(path.join(repo3, longName), 'LONG_HEADER_BODY_SENTINEL', 'utf8');
    fs.writeFileSync(zShort, 'z', 'utf8');
    const longHdrRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo3, workingTree: true, spec: 'long header still allows shorter z.txt' }));
    assert.equal(longHdrRun.result.diff_truncated, true);
    const diffLongHdr = extractDiffSection(longHdrRun.result);
    assert.ok(diffLongHdr.length <= 12000, `expected diff <= 12000, got ${diffLongHdr.length}`);
    assert.ok(longHdrRun.opened.includes(path.resolve(zShort)), 'shorter z.txt must still be opened and included');
    assert.ok(diffLongHdr.includes('diff --git a/z.txt b/z.txt'));
    assert.ok(diffLongHdr.includes('\n+z\n'));
    assert.ok(!diffLongHdr.includes('LONG_HEADER_BODY_SENTINEL'));
    assert.ok(diffLongHdr.includes(`... [untracked truncated: 1 file(s) omitted: ${longName}]`));

    // 4) On POSIX, literal backslash filename and slash path render distinct headers via JSON.stringify without truncation
    if (process.platform !== 'win32') {
      const repo4 = path.join(tmpDir, 'posix-backslash');
      initGitRepo(repo4);
      const bsName = 'a\\b.txt';
      const slashName = 'a/b.txt';
      const escapedBs = JSON.stringify(bsName);
      fs.mkdirSync(path.join(repo4, 'a'), { recursive: true });
      fs.writeFileSync(path.join(repo4, bsName), 'backslash body\n', 'utf8');
      fs.writeFileSync(path.join(repo4, 'a', 'b.txt'), 'slash body\n', 'utf8');
      const bsRun = captureOpens(() => buildBlindReviewPacket({ repoDir: repo4, workingTree: true, spec: 'posix literal backslash and slash paths' }));
      assert.equal(bsRun.result.diff_truncated, false);
      const diffBs = extractDiffSection(bsRun.result);
      const bsHeader = `diff --git a/${escapedBs} b/${escapedBs}\nnew file\n--- /dev/null\n+++ b/${escapedBs}\n`;
      const slashHeader = `diff --git a/${slashName} b/${slashName}\nnew file\n--- /dev/null\n+++ b/${slashName}\n`;
      assert.notEqual(bsHeader, slashHeader);
      assert.ok(diffBs.includes(bsHeader));
      assert.ok(diffBs.includes(slashHeader));
      assert.ok(diffBs.includes('+backslash body'));
      assert.ok(diffBs.includes('+slash body'));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('GIT_TRACE preserves clean state and visible untracked text', () => {
  const tmpDir = makeTempDir('collab-diff-git-trace-');
  const repoDir = path.join(tmpDir, 'repo');
  const prevGitTrace = process.env.GIT_TRACE;
  try {
    initGitRepo(repoDir);
    process.env.GIT_TRACE = '1';

    const cleanPacket = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'clean repo under GIT_TRACE' });
    assert.equal(cleanPacket.diff_truncated, false);

    const filename = 'visible.txt';
    const content = 'visible untracked trace content';
    fs.writeFileSync(path.join(repoDir, filename), `${content}\n`, 'utf8');

    const untrackedPacket = buildBlindReviewPacket({ repoDir, workingTree: true, spec: 'untracked file under GIT_TRACE' });
    assert.equal(untrackedPacket.diff_truncated, false);
    assert.ok(untrackedPacket.stat.includes(filename));
    assert.ok(extractDiffSection(untrackedPacket).includes(`+${content}`));
  } finally {
    if (prevGitTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = prevGitTrace;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('compact omission preserves the only fitting file in either sort order', () => {
  for (const [shortName, longName] of [['a.txt', 'z'.repeat(80)], ['z.txt', 'a'.repeat(80)]]) {
    const tmpDir = makeTempDir('collab-diff-compact-omit-');
    const repoDir = path.join(tmpDir, 'repo');
    try {
      initGitRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, shortName), 'x', 'utf8');
      fs.writeFileSync(path.join(repoDir, longName), 'x', 'utf8');
      const packet = buildBlindReviewPacket({ repoDir, workingTree: true, maxDiffChars: 128, spec: `compact omission ${shortName}` });
      assert.equal(packet.diff_truncated, true);
      const diff = extractDiffSection(packet);
      assert.ok(diff.length <= 128, `expected diff <= 128, got ${diff.length}`);
      assert.ok(diff.includes(`diff --git a/${shortName} b/${shortName}`));
      assert.ok(diff.includes('\n+x\n'));
      assert.match(diff, /\.\.\. \[untracked truncated: 1 file\(s\) omitted/);

      fs.writeFileSync(path.join(repoDir, shortName), 'x'.repeat(4000), 'utf8');
      const clippedPacket = buildBlindReviewPacket({ repoDir, workingTree: true, maxDiffChars: 200, spec: `compact omission clipped ${shortName}` });
      assert.equal(clippedPacket.diff_truncated, true);
      const clippedDiff = extractDiffSection(clippedPacket);
      assert.ok(clippedDiff.length <= 200, `expected diff <= 200, got ${clippedDiff.length}`);
      assert.ok(clippedDiff.includes('x'.repeat(59)));
      assert.ok(clippedDiff.includes('[untracked incomplete]'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
    }
  }
});
