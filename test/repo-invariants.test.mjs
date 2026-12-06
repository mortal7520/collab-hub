/**
 * Executable Repository Invariant Gate (`test/repo-invariants.test.mjs`)
 *
 * Replaces prose rules from AGENTS.md, SPEC.md, ARCHITECTURE.md, DESIGN.md, WORKFLOW.md,
 * SECURITY.md, CONTRIBUTING.md, and PULL_REQUEST_TEMPLATE.md with deterministic tests.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION, getDbSchemaVersion, openHubDb } from '../src/db.mjs';
import { analyzeArchitectureHealth } from '../src/dual-graph.mjs';
import { ensureKernelPacksBooted, verifyDeclaredCapabilities } from '../src/kernel/index.mjs';
import { MCP_PROFILES, TOOLS } from '../src/mcp-catalog.mjs';
import { handleTokenRoi, hasTokenRoiTable } from '../src/packs/perf-optimizer/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', '.superpowers', 'node_modules', 'dist', 'vendor', 'excalidraw-assets', 'assets', 'inbox']);
const LOCAL_RUNTIME_MD = new Set(['COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md']);

function walkFiles(dir, filterFn, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, filterFn, acc);
    else if (ent.isFile() && filterFn(full, ent.name)) acc.push(full);
  }
  return acc;
}

const relOf = (p) => path.relative(REPO_ROOT, p).replaceAll('\\', '/');
const lineCount = (text) => text.split(/\r?\n/).length;

test('Invariant 1: modules.json is single immutable declarative spec matching disk packs and slots', () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8');
  const reg = JSON.parse(raw);
  assert.equal(reg.schema_version, 'collabhub-modules/v1');
  assert.equal(reg.modules.length, 16, 'expected 16 declared capability packs');
  assert.equal(Object.keys(reg.capability_slots || {}).length, 12, 'expected 12 declared capability slots');

  // Spec vs Status separation: never persist volatile health fields in tracked modules.json
  for (const volatileKey of ['observed_generation', 'last_checked_at', 'checked_at', 'conditions', 'probe_status']) {
    assert.equal(raw.includes(`"${volatileKey}"`), false, `modules.json must not contain volatile status key "${volatileKey}"`);
  }

  // Every pack directory on disk must be declared, and every declared entrypoint/required_file must exist
  const declaredIds = new Set(reg.modules.map((m) => m.id));
  const diskPackDirs = fs.readdirSync(path.join(REPO_ROOT, 'src', 'packs'), { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => d.name);
  assert.deepEqual([...diskPackDirs].sort(), [...declaredIds].sort(), 'disk src/packs/* must match modules.json exactly');

  for (const mod of reg.modules) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, mod.entrypoint)), `missing entrypoint ${mod.entrypoint}`);
    for (const reqFile of mod.required_files || []) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, reqFile)), `missing required_file ${reqFile}`);
    }
  }
  ensureKernelPacksBooted({ repoRoot: REPO_ROOT });
  const caps = verifyDeclaredCapabilities({ repoRoot: REPO_ROOT });
  assert.equal(caps.ok, true, `declared capabilities verification failed: ${JSON.stringify(caps)}`);
});

test('Invariant 2: <=400 LOC in kernel/packs, <=1500 LOC in src, zero cross-pack imports, zero silent catches in kernel/packs', () => {
  const srcFiles = walkFiles(path.join(REPO_ROOT, 'src'), (f) => /\.(mjs|js)$/.test(f));
  const packFiles = srcFiles.filter((f) => relOf(f).startsWith('src/packs/'));
  const kernelFiles = srcFiles.filter((f) => relOf(f).startsWith('src/kernel/'));
  const silentCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
  const crossPackRe = /(?:from\s+['"]|import\s*\(\s*['"])(?:\.\.\/(?!(?:\.\.\/|kernel\/))[^'"]+|(?:\.\.\/)+packs\/[^'"]+)['"]/;

  for (const f of srcFiles) {
    const rel = relOf(f);
    const txt = fs.readFileSync(f, 'utf8');
    const lines = lineCount(txt);
    assert.ok(lines <= 1500, `${rel} has ${lines} LOC (ceiling: 1500)`);
  }
  for (const f of [...kernelFiles, ...packFiles]) {
    const rel = relOf(f);
    const txt = fs.readFileSync(f, 'utf8');
    const lines = lineCount(txt);
    assert.ok(lines <= 400, `modular file ${rel} has ${lines} LOC (ceiling: 400)`);
    assert.equal(silentCatchRe.test(txt), false, `silent empty catch block found in ${rel}`);
  }
  for (const f of packFiles) {
    const rel = relOf(f);
    const txt = fs.readFileSync(f, 'utf8');
    assert.equal(crossPackRe.test(txt), false, `forbidden direct cross-pack import found in ${rel}`);
  }
});

test('Invariant 3: Zero circular static imports across src/, schema user_version === 320, MCP profiles 6/16/36/57', () => {
  const health = analyzeArchitectureHealth(null, { projectDir: REPO_ROOT, workspaceRoot: REPO_ROOT, maxFiles: 1000 });
  assert.equal(health.dependency_graph_truncated, false, 'architecture dependency graph must not silently truncate');
  assert.equal(health.circular_count, 0, `circular imports detected: ${JSON.stringify(health.circular_dependencies)}`);
  assert.equal(SCHEMA_VERSION, 320);
  const db = openHubDb(':memory:');
  try {
    assert.equal(getDbSchemaVersion(db), SCHEMA_VERSION);
    assert.equal(db.prepare('PRAGMA user_version;').get().user_version, SCHEMA_VERSION);
  } finally {
    db.close();
  }
  assert.equal(TOOLS.length, 57);
  assert.deepEqual(
    { micro: MCP_PROFILES.micro.length, core: MCP_PROFILES.core.length, cockpit: MCP_PROFILES.cockpit.length, full: TOOLS.length },
    { micro: 6, core: 16, cockpit: 36, full: 57 },
  );
});

test('Invariant 4: Zero runtime npm deps and zero forbidden copyleft/EPL licenses (incl. elkjs ban)', () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(Object.keys(rootPkg.dependencies || {}).length, 0, 'root package.json must have 0 runtime dependencies');
  assert.equal(Object.keys(rootPkg.optionalDependencies || {}).length, 0, 'root package.json must have 0 optionalDependencies');

  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
  const denyPrefixes = reg.license_policy?.forbidden_spdx_prefixes || ['GPL', 'AGPL', 'LGPL', 'SSPL', 'BUSL', 'EPL'];
  const isDenied = (lic) => denyPrefixes.some((p) => new RegExp(`(?:^|[^A-Z])${p}(?:[-\\s0-9.]|$)`, 'i').test(String(lic || '')));

  for (const mod of reg.modules) {
    assert.equal(isDenied(mod.upstream?.license), false, `forbidden license on module ${mod.id}: ${mod.upstream?.license}`);
  }

  const webPkgPath = path.join(REPO_ROOT, 'web', 'package.json');
  if (fs.existsSync(webPkgPath)) {
    const webPkg = JSON.parse(fs.readFileSync(webPkgPath, 'utf8'));
    const allWebDeps = { ...(webPkg.dependencies || {}), ...(webPkg.devDependencies || {}) };
    assert.equal(Object.hasOwn(allWebDeps, 'elkjs'), false, 'EPL-2.0 elkjs is permanently banned from web/package.json');
  }
  const webLockPath = path.join(REPO_ROOT, 'web', 'package-lock.json');
  if (fs.existsSync(webLockPath)) {
    const lock = JSON.parse(fs.readFileSync(webLockPath, 'utf8'));
    for (const [pkgPath, meta] of Object.entries(lock.packages || {})) {
      if (!pkgPath || !meta?.license) continue;
      assert.equal(isDenied(meta.license), false, `forbidden license in web/package-lock.json ${pkgPath}: ${meta.license}`);
    }
  }
});

test('Invariant 5: Static security lint (zero shell: true, zero personal paths or private IPs in code/tests)', () => {
  const codeFiles = [
    ...walkFiles(path.join(REPO_ROOT, 'src'), (f) => /\.(mjs|js|py)$/.test(f)),
    ...walkFiles(path.join(REPO_ROOT, 'bin'), (f) => /\.(mjs|js)$/.test(f)),
  ];
  const shellTrueRe = /\bshell\s*:\s*true\b/;
  for (const f of codeFiles) {
    const txt = fs.readFileSync(f, 'utf8');
    assert.equal(shellTrueRe.test(txt), false, `forbidden shell: true in ${relOf(f)}`);
  }

  const leakPatterns = [
    /C:\\Users\\qq237/i,
    /D:\\workspace\\collab-hub/i,
    /D:\\Apps\\CollabHub/i,
    /\/home\/mortal\b/i,
    /\b100\.(?:107\.154\.59|113\.28\.122|111\.144\.38)\b/,
  ];
  const checkFiles = [
    ...codeFiles,
    ...walkFiles(path.join(REPO_ROOT, 'web', 'src'), (f) => /\.(ts|tsx|css)$/.test(f)),
    ...walkFiles(path.join(REPO_ROOT, 'test'), (f) => /\.mjs$/.test(f) && path.basename(f) !== 'repo-invariants.test.mjs'),
    ...walkFiles(REPO_ROOT, (f) => /\.md$/i.test(f) && !LOCAL_RUNTIME_MD.has(path.basename(f))),
    path.join(REPO_ROOT, 'public', 'llms.txt'),
  ].filter((f) => fs.existsSync(f));
  for (const f of checkFiles) {
    const txt = fs.readFileSync(f, 'utf8');
    for (const re of leakPatterns) {
      assert.equal(re.test(txt), false, `personal path/IP leak (${re}) in ${relOf(f)}`);
    }
  }
});

test('Invariant 6: Copy hygiene, strict CSP, prefers-reduced-motion, anti-slop, and <=3.5 MiB bundle ceiling', () => {
  const hygieneFiles = [
    ...walkFiles(path.join(REPO_ROOT, 'src'), (f) => /\.(mjs|js)$/.test(f)),
    ...walkFiles(path.join(REPO_ROOT, 'bin'), (f) => /\.(mjs|js)$/.test(f)),
    ...walkFiles(path.join(REPO_ROOT, 'public'), (f) => /\.(js|css|html)$/.test(f)),
    ...walkFiles(path.join(REPO_ROOT, 'web', 'src'), (f) => /\.(ts|tsx|css)$/.test(f)),
  ];
  for (const f of hygieneFiles) {
    const rel = relOf(f);
    const txt = fs.readFileSync(f, 'utf8');
    assert.equal(txt.includes('\u00b7'), false, `forbidden U+00B7 middle dot in ${rel}`);
    assert.equal(txt.includes('\u30fb'), false, `forbidden U+30FB middle dot in ${rel}`);
  }

  // Strict CSP & reduced-motion enforcement
  const httpTxt = fs.readFileSync(path.join(REPO_ROOT, 'src', 'dashboard-http.mjs'), 'utf8');
  assert.ok(httpTxt.includes("default-src 'self'"), 'CSP must enforce default-src self');
  assert.ok(httpTxt.includes("frame-ancestors 'none'"), 'CSP must enforce frame-ancestors none');

  const webCss = fs.readFileSync(path.join(REPO_ROOT, 'web', 'src', 'styles', 'app.css'), 'utf8');
  assert.ok(webCss.includes('prefers-reduced-motion'), 'web/src/styles/app.css must honor prefers-reduced-motion');

  const webIndex = fs.readFileSync(path.join(REPO_ROOT, 'web', 'index.html'), 'utf8');
  assert.equal(/https?:\/\/(?:fonts\.googleapis|cdn\.|unpkg\.com|jsdelivr)/i.test(webIndex), false, 'web/index.html must not load external CDNs');

  // Bundle raw size ceiling <= 3.5 MiB & zero elkjs
  const distDir = path.join(REPO_ROOT, 'public', 'dist');
  if (fs.existsSync(distDir)) {
    let rawBytes = 0;
    const distFiles = [];
    const scanDist = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) scanDist(p);
        else if (e.isFile() && !/\.(br|gz|zst)$/i.test(e.name)) {
          distFiles.push(e.name);
          rawBytes += fs.statSync(p).size;
        }
      }
    };
    scanDist(distDir);
    assert.ok(rawBytes <= 3.5 * 1024 * 1024, `public/dist raw size ${(rawBytes / (1024 * 1024)).toFixed(2)} MiB exceeds 3.5 MiB ceiling`);
    assert.equal(distFiles.some((n) => /elkjs/i.test(n)), false, 'public/dist must not ship elkjs');
  }

  // Runtime public/llms.txt parity with package.json version & 6/16/36/57 profiles
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const llms = fs.readFileSync(path.join(REPO_ROOT, 'public', 'llms.txt'), 'utf8');
  assert.ok(llms.includes(`v${pkg.version}`), `public/llms.txt must reference v${pkg.version}`);
  assert.ok(llms.includes('micro') && llms.includes('57'), 'public/llms.txt must document micro..full (6/16/36/57) MCP profiles');
});

test('Invariant 7: Pruned agent-doc discipline, zero dead relative markdown links, and typed pack DB guards', () => {
  // Keep root AGENTS.md minimal (proven by 3x3 blinded ablation Condition C win)
  const agentsBytes = fs.statSync(path.join(REPO_ROOT, 'AGENTS.md')).size;
  assert.ok(agentsBytes <= 512, `AGENTS.md grew to ${agentsBytes} B (ceiling: 512 B; add executable tests/lints instead of prose)`);

  // Every relative ./ link in root markdown docs must resolve on disk
  for (const name of ['AGENTS.md', 'README.md', 'README.zh-CN.md']) {
    const p = path.join(REPO_ROOT, name);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    for (const m of text.matchAll(/(?:\]\(|href=")(\.\/[^)#"]+)/g)) {
      const target = path.resolve(REPO_ROOT, m[1]);
      assert.ok(fs.existsSync(target), `dead relative link ${m[1]} in ${name}`);
    }
  }

  // Typed pack DB guard & boolean table-existence predicate (prevents recurring ablation failure mode)
  assert.throws(() => handleTokenRoi({}), /db handle is required/);
  assert.throws(() => handleTokenRoi(), /db handle is required/);
  const db = openHubDb(':memory:');
  try {
    assert.strictEqual(hasTokenRoiTable(db), false);
  } finally {
    db.close();
  }
});
