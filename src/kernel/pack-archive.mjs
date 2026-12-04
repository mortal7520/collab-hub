import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  FORBIDDEN_LICENSE_RE,
  MIDDLE_DOT_RE,
  assertContainedRelPath,
  assertPathNotManifestAlias,
  fsyncParentDirBestEffort,
  jcsStringify,
  pathEntryExistsOrSymlink,
  resolveRealAncestor,
  sha256Hex,
} from './contracts.mjs';
import { loadModuleRegistry, resolveModuleStates, resolveRepoRoot } from './registry-loader.mjs';
import { detectPackImportViolations, packDependencyChecker } from './pack-imports.mjs';

export { detectPackImportViolations };

export const FIXED_BUNDLE_EPOCH = '2026-01-01T00:00:00.000Z';

export function resolveInstalledBundlePath(dataDir) {
  if (!dataDir) return null;
  const p = path.join(path.resolve(dataDir), 'bundles', 'packs.chpack.json');
  return fs.existsSync(p) ? p : null;
}

function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function countSourceLines(lfText) {
  if (!lfText) return 0;
  const trimmedEnd = lfText.endsWith('\n') ? lfText.slice(0, -1) : lfText;
  return trimmedEnd ? trimmedEnd.split('\n').length : 0;
}

const PACK_SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx|json)$/i;

function validPackFile(file, id) {
  return typeof file === 'string' && file.startsWith('src/packs/' + id + '/') && PACK_SOURCE_EXT.test(file) &&
    !file.includes('\\') && !file.includes('\0') && file.split('/').every(part => part && part !== '.' && part !== '..');
}

function requiredPackFiles(mod) {
  const files = mod.required_files === undefined ? [] : mod.required_files;
  if (!Array.isArray(files) || !files.every(file => validPackFile(file, mod.id))) {
    throw new Error('Invalid required_files declaration for ' + mod.id);
  }
  return files;
}

function listPackHelpers(root, mod) {
  const pack = `src/packs/${mod.id}/`;
  const entry = mod.entrypoint.replaceAll('\\', '/');
  if (!entry.startsWith(pack)) return [];
  return listSourceFiles(root, pack).filter(file => file !== entry);
}

function listSourceFiles(root, pack) {
  const dir = assertContainedRelPath(root, pack, 'pack directory');
  const st = pathEntryExistsOrSymlink(dir);
  if (!st) return [];
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Invalid pack directory: ${pack}`);
  const files = [];
  function visit(prefix) {
    for (const item of fs.readdirSync(assertContainedRelPath(root, prefix), { withFileTypes: true })) {
      const rel = prefix + item.name;
      if (item.isSymbolicLink()) throw new Error(`Symlinked pack member: ${rel}`);
      if (item.isDirectory()) visit(rel + '/');
      else if (PACK_SOURCE_EXT.test(rel)) {
        if (!item.isFile()) throw new Error(`Invalid pack source: ${rel}`);
        files.push(rel);
      }
    }
  }
  visit(pack);
  return files.sort();
}

function readSource(root, file, entrypoint) {
  const target = assertContainedRelPath(root, file, 'pack source');
  const stat = pathEntryExistsOrSymlink(target);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  const raw = fs.readFileSync(target);
  const text = raw.toString('utf8');
  if (!raw.equals(Buffer.from(text, 'utf8'))) throw new Error(`Invalid UTF-8 pack source: ${file}`);
  return entrypoint ? normalizeLf(text) : text;
}

function readPackSources(root, files, entrypoint) {
  const sources = new Map();
  for (const file of files) {
    const source = readSource(root, file, file === entrypoint);
    if (source !== null) sources.set(file, source);
  }
  return sources;
}

// The host supplies the kernel. Only locally enumerated package manifests
// need content for CommonJS directory resolution.
function kernelInventory(root) {
  return new Map(listSourceFiles(root, 'src/kernel/').map(file => [
    file, file.endsWith('/package.json') ? readSource(root, file, false) : null,
  ]));
}

function sourceRecord(source) {
  return { lines: countSourceLines(normalizeLf(source)), bytes: Buffer.byteLength(source), sha256: sha256Hex(source), source };
}

export function packModulesBundle({ repoRoot = null, outPath } = {}) {
  const root = resolveRepoRoot(repoRoot);
  const reg = loadModuleRegistry({ repoRoot: root });
  if (!outPath) throw new Error('outPath is required for packModulesBundle');
  const outAbs = path.resolve(outPath);
  const outLstat = pathEntryExistsOrSymlink(outAbs);
  if (outLstat && outLstat.isSymbolicLink()) {
    throw new Error(`Invalid outPath: symbolic link destination is forbidden ("${outAbs}")`);
  }
  assertPathNotManifestAlias(outAbs, reg._manifest_path, 'outPath');
  const realOut = resolveRealAncestor(outAbs);
  const realSrc = resolveRealAncestor(path.join(root, 'src'));
  const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (cmp(realOut) === cmp(realSrc) || cmp(realOut).startsWith(`${cmp(realSrc)}${path.sep}`)) {
    throw new Error('Invalid outPath: cannot write bundle inside tracked src/ directory');
  }

  const entries = [];
  const kernelFiles = kernelInventory(root);
  for (const mod of [...reg.modules].sort((a, b) => a.id.localeCompare(b.id))) {
    const entrypoint = mod.entrypoint.replaceAll('\\', '/');
    const helpers = listPackHelpers(root, mod);
    const members = new Set([entrypoint, ...helpers]);
    const sources = readPackSources(root, members, entrypoint);
    for (const file of requiredPackFiles(mod)) {
      if (!sources.has(file)) throw new Error('Missing required pack file: ' + file);
    }
    const missingImports = packDependencyChecker(mod.id, sources, file => sources.get(file), kernelFiles);
    function packedSource(file) {
      const source = sources.get(file);
      if (source === undefined) throw new Error(`Cannot pack missing or symlinked module source: ${file}`);
      const missing = missingImports(file, source);
      if (missing.length) throw new Error(`Missing pack dependency in ${file}: ${missing.join(', ')}`);
      return sourceRecord(source);
    }
    entries.push({
      id: mod.id, entrypoint, license: mod.upstream.license, ...packedSource(entrypoint),
      ...(helpers.length ? { files: helpers.map(file => ({ path: file, ...packedSource(file) })) } : {}),
    });
  }

  const bundlePayload = {
    format: entries.some(e => e.files) ? 'collabhub-chpack/v2' : 'collabhub-chpack/v1',
    fixed_epoch: FIXED_BUNDLE_EPOCH,
    spec_generation: reg.generation,
    spec_sha256: reg._spec_sha256,
    module_count: entries.length,
    entries,
  };
  const bundleSha256 = sha256Hex(jcsStringify(bundlePayload));
  const finalDoc = { ...bundlePayload, bundle_sha256: bundleSha256 };

  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const tmpAbs = `${outAbs}.tmp.${process.pid}.${randomUUID().replaceAll('-', '').slice(0, 8)}`;
  let createdTmp = false;
  try {
    const fd = fs.openSync(tmpAbs, 'wx', 0o600);
    createdTmp = true;
    try { fs.writeFileSync(fd, `${JSON.stringify(finalDoc, null, 2)}\n`, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmpAbs, outAbs);
    fsyncParentDirBestEffort(outAbs);
  } catch (pubErr) {
    if (createdTmp) { try { if (fs.existsSync(tmpAbs)) fs.unlinkSync(tmpAbs); } catch (uErr) { void uErr; } }
    throw pubErr;
  }
  return { ok: true, bundle_path: outAbs, module_count: entries.length, bundle_sha256: bundleSha256 };
}

export function verifyModulesBundle({ repoRoot = null, appRoot = null, env = process.env, bundlePath = null } = {}) {
  const root = resolveRepoRoot(repoRoot);
  const reg = loadModuleRegistry({ repoRoot: root });
  const states = resolveModuleStates({ repoRoot: root, appRoot, env });
  const maxLoc = Number(reg?.constraints?.max_pack_file_loc || 400);
  const allowedSpdx = new Set(reg.license_policy.allowed_spdx);
  const packsRoot = path.join(root, 'src', 'packs');
  const kernelFiles = kernelInventory(root);

  let middleDotViolations = 0;
  const licenseViolations = [], locViolations = [], crossPackViolations = [], hashMismatches = [];

  let bundleDoc = null;
  if (bundlePath) {
    bundleDoc = JSON.parse(fs.readFileSync(path.resolve(bundlePath), 'utf8'));
    if (!bundleDoc || typeof bundleDoc !== 'object' || Array.isArray(bundleDoc)) throw new Error('Invalid bundle document: expected JSON object');
    const { bundle_sha256: expectedSha, ...rest } = bundleDoc;
    const actualSha = sha256Hex(jcsStringify(rest));
    if (actualSha !== expectedSha) throw new Error(`Bundle integrity mismatch: expected ${expectedSha}, got ${actualSha}`);
    if (!['collabhub-chpack/v1', 'collabhub-chpack/v2'].includes(bundleDoc.format)) hashMismatches.push({ id: 'manifest', error: 'unsupported_bundle_format' });
    if (bundleDoc.spec_sha256 !== reg._spec_sha256) hashMismatches.push({ id: 'manifest', error: 'spec_sha256_mismatch', expected: reg._spec_sha256, actual: bundleDoc.spec_sha256 || null });
    if (bundleDoc.spec_generation !== reg.generation) hashMismatches.push({ id: 'manifest', error: 'spec_generation_mismatch', expected: reg.generation, actual: bundleDoc.spec_generation });
    if (!Array.isArray(bundleDoc.entries) || bundleDoc.module_count !== bundleDoc.entries.length) hashMismatches.push({ id: 'manifest', error: 'bundle_module_count_mismatch' });
  }
  const bundleMap = new Map();
  if (bundleDoc && Array.isArray(bundleDoc.entries)) {
    for (const e of bundleDoc.entries) {
      if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id.trim()) {
        hashMismatches.push({ id: 'manifest', error: 'invalid_bundle_entry' }); continue;
      }
      if (bundleMap.has(e.id)) hashMismatches.push({ id: e.id, error: 'duplicate_bundle_entry' });
      else bundleMap.set(e.id, e);
    }
    const manifestIds = new Set(reg.modules.map((m) => m.id));
    for (const bundledId of bundleMap.keys()) if (!manifestIds.has(bundledId)) hashMismatches.push({ id: bundledId, error: 'unexpected_extra_bundle_entry' });
  }

  for (const mod of states) {
    const lic = String(mod?.upstream?.license || '').trim();
    if (!lic || FORBIDDEN_LICENSE_RE.test(lic) || !allowedSpdx.has(lic)) licenseViolations.push({ id: mod.id, license: lic });
    const entrypoint = mod.entrypoint.replaceAll('\\', '/');
    const helpers = listPackHelpers(root, mod);
    const diskFiles = new Set([entrypoint, ...helpers]);
    const entryOnDisk = pathEntryExistsOrSymlink(assertContainedRelPath(root, entrypoint));
    const archived = new Map();
    const entry = bundleMap.get(mod.id);
    const mismatch = (file, error, detail = {}) => hashMismatches.push({ id: mod.id, file, error, ...detail });
    if (entry) {
      archived.set(entrypoint, entry);
      if (entry.entrypoint !== entrypoint) mismatch(entrypoint, 'bundle_entrypoint_mismatch');
      if (entry.license !== lic) mismatch(entrypoint, 'bundle_metadata_mismatch');
      if (entry.files !== undefined && (bundleDoc.format !== 'collabhub-chpack/v2' || !Array.isArray(entry.files))) mismatch(entrypoint, 'invalid_bundle_files');
      for (const helper of Array.isArray(entry.files) ? entry.files : []) {
        const file = helper?.path;
        if (!validPackFile(file, mod.id) || archived.has(file)) {
          mismatch(entrypoint, 'invalid_bundle_file'); continue;
        }
        archived.set(file, helper);
      }
    } else if (bundleDoc) mismatch(entrypoint, 'missing_from_bundle');

    const diskSources = readPackSources(root, diskFiles, entrypoint);
    const diskImports = packDependencyChecker(mod.id, diskSources, file => diskSources.get(file), kernelFiles);
    const bundleImports = packDependencyChecker(mod.id, archived, file => archived.get(file)?.source, kernelFiles);
    for (const file of new Set([...diskFiles, ...archived.keys(), ...requiredPackFiles(mod)])) {
      // Archive filenames never drive disk reads; only the manifest and filesystem enumeration do.
      const disk = diskSources.get(file) ?? null;
      const record = archived.get(file);
      if (disk === null && (mod.effective_enabled || (file !== entrypoint && entryOnDisk))) mismatch(file, file === entrypoint ? 'missing_entrypoint' : 'missing_pack_file');
      if (entry && !record) mismatch(file, 'missing_from_bundle');
      function audit(text, source = null) {
        const extra = source ? { source } : {};
        for (const target of (source ? bundleImports : diskImports)(file, text)) {
          mismatch(file, 'missing_import_target', { target, ...extra });
        }
        const lines = countSourceLines(normalizeLf(text));
        if (lines > maxLoc) locViolations.push({ id: mod.id, file, lines, max: maxLoc, ...extra });
        middleDotViolations += (text.match(MIDDLE_DOT_RE) || []).length;
        if (!file.endsWith('.json')) {
          for (const target of detectPackImportViolations(path.resolve(root, file), text, packsRoot, mod.id)) {
            crossPackViolations.push({ from_pack: mod.id, target_pack: target, ...extra });
          }
        }
      }
      if (disk !== null) audit(disk);
      if (!record) continue;
      if (typeof record.source !== 'string') { mismatch(file, 'embedded_source_sha_mismatch'); continue; }
      const embedded = file === entrypoint ? normalizeLf(record.source) : record.source;
      const meta = sourceRecord(embedded);
      if (meta.sha256 !== record.sha256) mismatch(file, 'embedded_source_sha_mismatch', { expected: record.sha256, actual: meta.sha256 });
      if (meta.lines !== record.lines || meta.bytes !== record.bytes) mismatch(file, 'bundle_metadata_mismatch');
      if (disk !== embedded) {
        audit(embedded, 'bundle');
        if (disk !== null) mismatch(file, 'disk_source_mismatch', { expected: record.sha256, actual: sha256Hex(disk) });
      }
    }
  }

  const ok = middleDotViolations === 0 && licenseViolations.length === 0 && locViolations.length === 0 && crossPackViolations.length === 0 && hashMismatches.length === 0;
  return {
    ok,
    checked_modules: reg.modules.length,
    bundle_verified: Boolean(bundleDoc) && ok,
    middle_dot_violations: middleDotViolations,
    license_violations: licenseViolations,
    loc_violations: locViolations,
    cross_pack_violations: crossPackViolations,
    hash_mismatches: hashMismatches,
  };
}
