import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPO_ROOT, resolveRuntimeConfig } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';
import { decideApproval } from '../core/gates.mjs';
import { getToolPath, probeLocalSurfaces, verifyTools } from '../core/tools.mjs';
import { acquireMailFileLease, releaseMailFileLease } from '../adapters/mail.mjs';
import { createWorktree, mergeWorktree, previewMergeWithWeave } from '../adapters/vcs.mjs';
import { checkWriteHubFactLock, compressReadOnlyDiff, retrieveCavemanHandle, runFallowCheck, runSemCertify, runSemDiff } from '../adapters/diff.mjs';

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
  // P4-02: Always validate installed enabled tools (especially pinned fallow SHA-256) regardless of whether core binaries exist
  const fallow = report.tools.find((x) => x.name === 'fallow');
  if (fallow && fallow.enabled && fallow.status !== 'missing') {
    assert.equal(fallow.status, 'verified', `Installed fallow must pass verification: ${JSON.stringify(fallow)}`);
    if (process.platform === 'win32' || process.platform === 'linux') {
      assert.equal(fallow.sha256_match, true, `Installed fallow SHA-256 must match tools.json: ${JSON.stringify(fallow)}`);
    }
  }
  const failedPresent = report.tools.filter((x) => x.enabled && x.status === 'failed');
  assert.deepEqual(failedPresent, [], `Present enabled tools must pass verification: ${JSON.stringify(failedPresent)}`);
  const coreTools = report.tools.filter((x) => x.role === 'core' && x.enabled);
  const presentCore = coreTools.filter((x) => x.status !== 'missing');
  if (presentCore.length === 0) {
    t.skip('No core OSS binaries installed in this environment');
    return;
  }
  assert.equal(report.ok, true, `Expected all present core tools verified: ${JSON.stringify(report.tools)}`);
});

test('Weave PATH lookup rejects TeX Live WEAVE but keeps Ataraxy-compatible candidates', { skip: process.platform === 'win32' }, () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-weave-path-'));
  const previous = process.env.PATH;
  const override = process.env.COLLAB_HUB_TOOL_WEAVE_BIN;
  const bin = path.join(appRoot, 'weave');
  try {
    delete process.env.COLLAB_HUB_TOOL_WEAVE_BIN;
    process.env.PATH = appRoot;
    fs.writeFileSync(bin, "#!/bin/sh\necho 'WEAVE 4.5 (TeX Live 2025/dev/Debian)'\n", { mode: 0o755 });
    const cfg = { appRoot, dataDir: appRoot };
    assert.equal(getToolPath('weave', cfg), null);
    fs.writeFileSync(bin, "#!/bin/sh\necho 'weave 0.7.1'\n");
    assert.equal(getToolPath('weave', cfg), bin);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    if (override !== undefined) process.env.COLLAB_HUB_TOOL_WEAVE_BIN = override;
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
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

test('Real OSS binary: fallow-rs/fallow enforces 0 dead code and 0 clone groups on CollabHub itself', (t) => {
  const cfg = resolveRuntimeConfig();
  const fallowBin = getToolPath('fallow', cfg);
  if (!fallowBin) {
    if (process.env.CI) assert.fail('fallow binary must be installed on CI runners');
    t.skip('fallow binary not installed');
    return;
  }
  const res = runFallowCheck(REPO_ROOT, { cfg });
  assert.equal(res.tool, 'fallow');
  assert.equal(res.ok, true, `fallow check failed: ${res.error || ''}`);
  assert.ok(res.report && typeof res.report === 'object');
  const deadIssues = Number(res.report?.check?.summary?.total_issues ?? res.report?.check?.total_issues ?? -1);
  const cloneGroups = Number(res.report?.dupes?.stats?.clone_groups ?? -1);
  assert.equal(deadIssues, 0, `expected 0 dead-code issues, got ${deadIssues}`);
  assert.equal(cloneGroups, 0, `expected 0 clone groups, got ${cloneGroups}`);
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

test('Task 1: tools manifest rejects Commons-Clause, supports npm_cli/host_plugin optional slots, and probes oss_plugins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-tools-'));
  const badManifest = path.join(dir, 'bad-tools.json');
  fs.writeFileSync(badManifest, JSON.stringify({
    schema_version: 2,
    tools: [{ name: 'bad-switch', role: 'optional', kind: 'npm_cli', binary: 'bad-switch', version: '1.0.0', license: 'Apache-2.0 WITH Commons-Clause', upstream: 'https://example.invalid/bad' }],
  }), 'utf8');
  const badReport = verifyTools({ manifestPath: badManifest, writeStatus: false });
  assert.equal(badReport.license_violations, 1);
  assert.equal(badReport.ok, false);

  const okManifest = path.join(dir, 'ok-tools.json');
  fs.writeFileSync(okManifest, JSON.stringify({
    schema_version: 2,
    tools: [
      { name: 'opt-plugin', role: 'optional', kind: 'host_plugin', plugin_id: 'nonexistent-plugin@test', version: '1.0.0', license: 'Apache-2.0', upstream: 'https://example.invalid/p' },
      { name: 'opt-npm', role: 'optional', kind: 'npm_cli', binary: 'nonexistent-cli-xyz', version: '1.0.0', license: 'MIT', upstream: 'https://example.invalid/n' },
    ],
  }), 'utf8');
  const okReport = verifyTools({ manifestPath: okManifest, writeStatus: false });
  assert.equal(okReport.license_violations, 0);
  assert.equal(okReport.ok, true);
  assert.equal(okReport.tools[0].status, 'missing');
  assert.equal(okReport.tools[1].status, 'missing');

  const prevDisable = process.env.COLLAB_HUB_DISABLE_TOOLS;
  process.env.COLLAB_HUB_DISABLE_TOOLS = 'opt-plugin';
  try {
    const detReport = verifyTools({ manifestPath: okManifest, writeStatus: false });
    assert.equal(detReport.tools[0].status, 'detached');
    assert.equal(detReport.ok, true);
  } finally {
    if (prevDisable === undefined) delete process.env.COLLAB_HUB_DISABLE_TOOLS;
    else process.env.COLLAB_HUB_DISABLE_TOOLS = prevDisable;
  }

  const surfaces = probeLocalSurfaces(resolveRuntimeConfig());
  assert.ok(surfaces.oss_plugins && typeof surfaces.oss_plugins === 'object');
  for (const key of ['cc_safety_net', 'codex_plugin_cc', 'deliberation', 'codync', 'jules_extension']) {
    assert.ok(key in surfaces.oss_plugins, `missing oss_plugins.${key}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
