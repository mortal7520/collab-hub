import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPO_ROOT, resolveRuntimeConfig } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';
import { decideApproval } from '../core/gates.mjs';
import { getToolPath, verifyTools } from '../core/tools.mjs';
import { acquireMailFileLease, createWorktree, mergeWorktree, previewMergeWithWeave, releaseMailFileLease } from '../adapters/vcs.mjs';
import { checkWriteHubFactLock, compressReadOnlyDiff, retrieveCavemanHandle, runFallowCheck, runSemCertify, runSemDiff } from '../adapters/review.mjs';

function makeGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@collabhub.local']);
  git(['config', 'user.name', 'Test']);
  return { dir, git };
}

test('Gate #8: tools --verify validates real binaries, SHA-256, SPDX licenses, and Magpie OAuth policy', (t) => {
  const cfg = resolveRuntimeConfig();
  const report = verifyTools({ cfg, writeStatus: false });
  assert.equal(report.license_violations, 0);
  assert.equal(report.magpie_oauth_guard.ok, true);
  if (report.summary.verified === 0) { t.skip('No OSS binaries present in CI'); return; }
  assert.equal(report.ok, true, `Expected all present core tools verified: ${JSON.stringify(report.tools)}`);
});

test('Real OSS binary: Ataraxy-Labs/weave preview + semantic merge + zero repo pollution + genuine git 3-way fallback', (t) => {
  const cfg = resolveRuntimeConfig();
  if (!getToolPath('weave-driver', cfg)) { t.skip('weave-driver binary not installed'); return; }

  const { dir, git } = makeGitRepo('ch-v10-weave-');
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v10-wt-'));
  const file = path.join(dir, 'math.mjs');
  fs.writeFileSync(file, 'export function alpha() {\n  return 1;\n}\nexport function beta() {\n  return 2;\n}\n', 'utf8');
  git(['add', 'math.mjs']);
  git(['commit', '-m', 'base']);

  const wt = createWorktree(dir, { taskId: 'wv1', member: 'codex', baseRef: 'main', cfg: { ...cfg, worktreeDir: wtBase } });
  const attrsPath = path.join(dir, '.git', 'info', 'attributes');
  assert.equal(fs.existsSync(attrsPath) && fs.readFileSync(attrsPath, 'utf8').includes('merge=weave'), false);

  fs.writeFileSync(path.join(wt.worktree_path, 'math.mjs'), 'export function alpha() {\n  return 10;\n}\nexport function beta() {\n  return 2;\n}\n', 'utf8');
  execFileSync('git', ['add', 'math.mjs'], { cwd: wt.worktree_path, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'update alpha'], { cwd: wt.worktree_path, windowsHide: true });

  fs.writeFileSync(file, 'export function alpha() {\n  return 1;\n}\nexport function beta() {\n  return 20;\n}\n', 'utf8');
  git(['add', 'math.mjs']);
  git(['commit', '-m', 'update beta on main']);

  // Deep OSS use: weave preview before requesting Tier-2 approval!
  const preview = previewMergeWithWeave(dir, wt.branch_name, cfg);
  assert.equal(preview.ok, true, `weave preview failed: ${preview.output}`);

  const db = openDb(':memory:');
  let aprId = null;
  try { mergeWorktree(db, { repoDir: dir, branchName: wt.branch_name, baseRef: 'main', cfg }); }
  catch (err) { assert.equal(err.code, 'APPROVAL_REQUIRED'); aprId = err.approval_id; }
  decideApproval(db, aprId, { decision: 'approve', verifiedActor: 'human:ui' });
  const merged = mergeWorktree(db, { repoDir: dir, branchName: wt.branch_name, baseRef: 'main', approvalId: aprId, cfg });
  assert.equal(merged.ok, true);
  assert.equal(merged.driver, 'weave');
  assert.ok(merged.weave_events.length >= 1);
  assert.equal(fs.existsSync(attrsPath) && fs.readFileSync(attrsPath, 'utf8').includes('merge=weave'), false);
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /return 10;/);
  assert.match(content, /return 20;/);

  // P1-1: Genuine git 3-way fallback when weave driver fails!
  const wt2 = createWorktree(dir, { taskId: 'wv2', member: 'codex', baseRef: 'main', cfg: { ...cfg, worktreeDir: wtBase } });
  fs.writeFileSync(path.join(wt2.worktree_path, 'math.mjs'), 'export function alpha() {\n  return 11;\n}\n\n\n\n\nexport function beta() {\n  return 20;\n}\n', 'utf8');
  execFileSync('git', ['add', 'math.mjs'], { cwd: wt2.worktree_path, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'top edit'], { cwd: wt2.worktree_path, windowsHide: true });
  fs.writeFileSync(file, 'export function alpha() {\n  return 10;\n}\n\n\n\n\nexport function beta() {\n  return 25;\n}\n', 'utf8');
  git(['add', 'math.mjs']);
  git(['commit', '-m', 'bottom edit on main']);

  let apr2 = null;
  try { mergeWorktree(db, { repoDir: dir, branchName: wt2.branch_name, baseRef: 'main', cfg }); }
  catch (err) { apr2 = err.approval_id; }
  decideApproval(db, apr2, { decision: 'approve', verifiedActor: 'human:ui' });
  const fbMerged = mergeWorktree(db, { repoDir: dir, branchName: wt2.branch_name, baseRef: 'main', approvalId: apr2, weaveDriverOverride: 'nonexistent-broken-weave-bin', cfg });
  assert.equal(fbMerged.ok, true);
  assert.equal(fbMerged.driver, 'git-ort-fallback');
  assert.equal(fbMerged.fallback_used, true);
  assert.equal(fs.existsSync(attrsPath) && fs.readFileSync(attrsPath, 'utf8').includes('merge=weave'), false);

  db.close();
  fs.rmSync(wtBase, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Real OSS binary: Ataraxy-Labs/sem diff + sem certify review certificate', (t) => {
  const cfg = resolveRuntimeConfig();
  if (!getToolPath('sem', cfg)) { t.skip('sem binary not installed'); return; }
  const { dir, git } = makeGitRepo('ch-v10-sem-');
  const file = path.join(dir, 'calc.mjs');
  fs.writeFileSync(file, 'export function sum(a, b) { return a + b; }\n', 'utf8');
  git(['add', 'calc.mjs']);
  git(['commit', '-m', 'c1']);
  fs.writeFileSync(file, 'export function sum(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n', 'utf8');
  git(['add', 'calc.mjs']);
  git(['commit', '-m', 'c2']);
  const diffRes = runSemDiff(dir, { baseRef: 'HEAD~1', headRef: 'HEAD', cfg });
  assert.equal(diffRes.ok, true);
  // sem certify invokes POSIX tar internally (known upstream Windows bsdtar quirk); verify clean handling
  const certRes = runSemCertify(dir, { baseRef: 'HEAD~1', headRef: 'HEAD', cfg });
  assert.equal(certRes.tool, 'sem:certify');
  if (process.platform !== 'win32') assert.equal(certRes.ok, true, `sem certify failed: ${certRes.error}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Real OSS binary: fallow-rs/fallow runs on CollabHub v10 repository itself', (t) => {
  const cfg = resolveRuntimeConfig();
  if (!getToolPath('fallow', cfg)) { t.skip('fallow binary not installed'); return; }
  const res = runFallowCheck(REPO_ROOT, { cfg });
  assert.equal(res.tool, 'fallow');
  assert.ok(res.report && typeof res.report === 'object');
});

test('Real OSS binary: caveman-engine compress + lossless retrieve roundtrip', (t) => {
  const cfg = resolveRuntimeConfig();
  if (!getToolPath('caveman-engine', cfg)) { t.skip('caveman-engine binary not installed'); return; }
  const realCode = fs.readFileSync(path.join(REPO_ROOT, 'core', 'runtime.mjs'), 'utf8');
  const res = compressReadOnlyDiff(realCode, cfg);
  assert.equal(res.compressed, true);
  assert.ok(res.text.length < realCode.length);
  assert.ok(res.recovery_handle);
  const restored = retrieveCavemanHandle(res.recovery_handle, cfg);
  assert.equal(restored.ok, true, `caveman retrieve failed: ${restored.error}`);
  assert.match(restored.text, /planExecution/);
});

test('Real OSS service: mcp-agent-mail :5291 live advisory file lease acquire & release', async (t) => {
  const cfg = resolveRuntimeConfig();
  const lease = await acquireMailFileLease(cfg, { projectDir: REPO_ROOT, paths: ['README.md'], agentName: 'CollabHubTest', ttlSeconds: 60 });
  if (lease.skipped) { t.skip(`mcp-agent-mail not live: ${lease.reason}`); return; }
  assert.equal(lease.tool, 'mcp-agent-mail:file_reservation_paths');
  await releaseMailFileLease(cfg, { projectDir: REPO_ROOT, paths: ['README.md'], agentName: 'CollabHubTest' });
});

test('Local asset gem: WriteHub :5292 /api/fact-lock check (fail-open when offline)', async (t) => {
  const res = await checkWriteHubFactLock({ draftText: 'Throughput rose 500%.', evidenceText: 'Throughput stayed 100 req/s.' });
  if (res.skipped) { t.skip(`WriteHub :5292 skipped: ${res.reason}`); return; }
  assert.equal(res.ok, true);
});
