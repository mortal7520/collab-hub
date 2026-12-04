import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FORBIDDEN_LICENSE_RE = /^(?:GPL|AGPL|LGPL|SSPL|BUSL|EPL)(?:[-_.\s]|$)/i;
export const MIDDLE_DOT_RE = /[\u00B7\u30FB]/g;
export const MIDDLE_DOT_TEST_RE = /[\u00B7\u30FB]/;
export const RESTORE_JOURNAL_NONCE_RE = /^[a-f0-9]{12}$/;
const VALID_SIDECAR_SET = new Set(['-wal', '-shm', '-journal']);

const toggleAsciiCase = (s) => s.replace(/[A-Za-z]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
export function isDirectoryCaseInsensitive(dirPath) {
  let cur = resolveRealAncestor(path.resolve(dirPath || '.'));
  try { if (fs.existsSync(cur) && !fs.lstatSync(cur).isDirectory()) cur = path.dirname(cur); } catch (e) { void e; }
  while (true) {
    try {
      const st = fs.lstatSync(cur, { bigint: true });
      if (st.isDirectory()) {
        const names = fs.readdirSync(cur), nameSet = new Set(names);
        for (const name of names) {
          const tog = toggleAsciiCase(name); if (tog === name || nameSet.has(tog)) continue;
          const a = fs.lstatSync(path.join(cur, name), { bigint: true });
          try { const b = fs.lstatSync(path.join(cur, tog), { bigint: true }); return b.dev === a.dev && b.ino === a.ino; } catch (e) { void e; return false; }
        }
      }
      const parent = path.dirname(cur); if (parent === cur) return process.platform === 'win32';
      const pSt = fs.lstatSync(parent, { bigint: true }); if (pSt.dev !== st.dev) return process.platform === 'win32';
      cur = parent;
    } catch (err) { void err; return process.platform === 'win32'; }
  }
}
export function canonicalCasePath(targetPath) {
  const real = resolveRealAncestor(path.resolve(targetPath || '.')), root = path.parse(real).root, segs = []; let cur = real;
  while (cur !== root) {
    let parent = path.dirname(cur), probe = parent; const base = path.basename(cur);
    while (!fs.existsSync(probe)) { const up = path.dirname(probe); if (up === probe) break; probe = up; }
    segs.unshift(isDirectoryCaseInsensitive(probe) ? base.toLowerCase() : base);
    if (parent === cur) break; cur = parent;
  }
  return path.join(root, ...segs);
}
function pctDecode(text) {
  // SQLite preserves stray percent signs and decodes valid escapes as bytes of the UTF-8 filename.
  try { return decodeURIComponent(text.replace(/%(?![\da-f]{2})/gi, '%25')); }
  catch (cause) { throw new Error('INVALID_SQLITE_URI: path or parameter is not valid UTF-8', { cause }); }
}
export function parseSqliteTarget(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s === ':memory:') return { isMemory: true, backingPath: null, openSpec: s || ':memory:' };
  if (!s.startsWith('file:')) {
    if (s.includes('\0')) throw new Error('INVALID_SQLITE_URI: NUL byte forbidden');
    return { isMemory: false, backingPath: path.resolve(normalizeCrossOsPath(s)), openSpec: s };
  }
  if (/%00/i.test(s) || s.includes('\0')) throw new Error('INVALID_SQLITE_URI: encoded or literal NUL byte forbidden in SQLite URI');
  const noFrag = s.slice(5).split('#')[0], qIdx = noFrag.indexOf('?'), rawPath = qIdx >= 0 ? noFrag.slice(0, qIdx) : noFrag;
  let pathBody = rawPath;
  if (pathBody.startsWith('//')) {
    const slashIdx = pathBody.indexOf('/', 2), auth = slashIdx >= 0 ? pathBody.slice(2, slashIdx) : pathBody.slice(2);
    if (auth && auth.toLowerCase() !== 'localhost') throw new Error(`INVALID_SQLITE_URI: unsupported authority "${auth}"`);
    pathBody = slashIdx >= 0 ? pathBody.slice(slashIdx) : '';
  }
  const decodedPath = pctDecode(pathBody);
  let lastMode = null;
  if (qIdx >= 0) {
    for (const part of noFrag.slice(qIdx + 1).split('&')) {
      const eq = part.indexOf('='); if (eq < 0) continue;
      if (pctDecode(part.slice(0, eq)) === 'mode') lastMode = pctDecode(part.slice(eq + 1));
    }
  }
  if (decodedPath === ':memory:' || lastMode === 'memory') return { isMemory: true, backingPath: null, openSpec: s };
  const winPath = process.platform === 'win32' && /^\/[A-Za-z]:/.test(decodedPath) ? decodedPath.slice(1) : decodedPath;
  return { isMemory: false, backingPath: path.resolve(normalizeCrossOsPath(winPath)), openSpec: s };
}
export function isSqliteMemoryTarget(dbPath) { return parseSqliteTarget(dbPath).isMemory; }
export function listRestoreJournalEntries(targetDbPath) {
  const dir = path.dirname(targetDbPath), baseName = path.basename(targetDbPath), ci = isDirectoryCaseInsensitive(dir), out = [];
  const entries = new Set(fs.readdirSync(dir));
  for (const name of entries) {
    const idx = name.toLowerCase().lastIndexOf('.restore-journal.'); if (idx <= 0 || !name.toLowerCase().endsWith('.json')) continue;
    const candBase = name.slice(0, idx), tail = name.slice(idx), fullPath = path.join(dir, name);
    const caseAlias = ci && candBase.toLowerCase() === baseName.toLowerCase()
      && !(entries.has(candBase) && entries.has(baseName)) && !entries.has(baseName + tail);
    if (candBase !== baseName && !caseAlias) continue;
    const jm = /^\.restore-journal\.([a-f0-9]{12})\.json$/i.exec(tail);
    out.push({ name, fullPath, nonce: jm ? jm[1].toLowerCase() : null, validName: Boolean(jm), candBase });
  }
  return out;
}

export function validateRestoreJournalMetadata(rec, expectedNonce = null) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (rec.phase !== 'planned' && rec.phase !== 'swapping' && rec.phase !== 'verified' && rec.phase !== 'rolling_back') return false;
  if (typeof rec.nonce !== 'string' || !RESTORE_JOURNAL_NONCE_RE.test(rec.nonce) || (expectedNonce !== null && rec.nonce !== expectedNonce)) return false;
  if (!Number.isInteger(rec.pid) || rec.pid <= 0 || typeof rec.targetExistedInitially !== 'boolean') return false;
  if (rec.originalSidecars !== undefined && (!Array.isArray(rec.originalSidecars) || rec.originalSidecars.some((s) => typeof s !== 'string' || !VALID_SIDECAR_SET.has(s)))) return false;
  return true;
}
export function sha256Hex(input) { return createHash('sha256').update(Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8')).digest('hex'); }
export function resolveRealAncestor(targetPath) {
  let cur = path.resolve(targetPath || '.'); const tail = [];
  while (!fs.existsSync(cur)) { const parent = path.dirname(cur); if (parent === cur) break; tail.unshift(path.basename(cur)); cur = parent; }
  const realBase = fs.existsSync(cur) ? (fs.realpathSync.native || fs.realpathSync)(cur) : cur;
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

function cmpOsPath(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

export function assertPathNotManifestAlias(targetPath, manifestPath, label = 'output path') {
  if (!targetPath || !manifestPath) return;
  const absTarget = path.resolve(targetPath);
  const absManifest = path.resolve(manifestPath);
  const realTarget = cmpOsPath(resolveRealAncestor(absTarget));
  const realManifest = cmpOsPath(resolveRealAncestor(absManifest));
  if (realTarget === realManifest) {
    throw new Error(`Invalid ${label}: destination aliases immutable manifest "${manifestPath}"`);
  }
  if (fs.existsSync(absTarget) && fs.existsSync(absManifest)) {
    try {
      const stT = fs.statSync(absTarget, { bigint: true });
      const stM = fs.statSync(absManifest, { bigint: true });
      if (stT.dev === stM.dev && stT.ino === stM.ino && stT.ino !== 0n) {
        throw new Error(`Invalid ${label}: destination hard-links immutable manifest "${manifestPath}"`);
      }
    } catch (err) {
      if (String(err?.message || '').includes('immutable manifest')) throw err;
    }
  }
}

export function assertContainedRelPath(baseRoot, relPath, label = 'path') {
  const raw = String(relPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error(`Invalid ${label}: path must be a non-empty string`);
  }
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error(`Invalid ${label} "${raw}": must be relative, not absolute`);
  }
  const norm = raw.replaceAll('\\', '/');
  if (norm.split('/').some((seg) => seg === '..')) {
    throw new Error(`Invalid ${label} "${raw}": parent traversal ("..") is forbidden`);
  }
  const rootAbs = path.resolve(baseRoot || '.');
  const resolved = path.resolve(rootAbs, norm);
  const rootCmp = cmpOsPath(rootAbs);
  const resCmp = cmpOsPath(resolved);
  if (resCmp !== rootCmp && !resCmp.startsWith(`${rootCmp}${path.sep}`)) {
    throw new Error(`Invalid ${label} "${raw}": escapes root "${rootAbs}"`);
  }
  const realRoot = cmpOsPath(resolveRealAncestor(rootAbs));
  const realResolved = cmpOsPath(resolveRealAncestor(resolved));
  if (realResolved !== realRoot && !realResolved.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Invalid ${label} "${raw}": canonical ancestor escapes root "${rootAbs}"`);
  }
  return resolved;
}

export function hasLoneSurrogate(str) {
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

export function truncateUtf16Safe(str, maxUnits = 4096) {
  const s = String(str ?? '');
  if (s.length <= maxUnits) return s;
  let cut = Math.max(0, Math.trunc(maxUnits));
  if (cut > 0) {
    const lastCode = s.charCodeAt(cut - 1);
    if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
      cut -= 1;
    }
  }
  return s.slice(0, cut);
}

/**
 * RFC-8785 deterministic JSON Canonicalization Scheme (JCS) serializer.
 */
export function pathEntryExistsOrSymlink(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    if (process.platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
        const closeIdx = stat.lastIndexOf(')');
        if (closeIdx >= 0) {
          const st = stat.slice(closeIdx + 1).trim().charAt(0);
          if (st === 'Z' || st === 'X') return false;
        }
      } catch (pErr) { void pErr; }
    }
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function normalizeCrossOsPath(p) {
  if (!p || typeof p !== 'string') return p;
  if (process.platform !== 'win32') {
    const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
    if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}`;
  }
  return p;
}

export function sameFileIdentity(pathA, pathB) {
  if (!pathA || !pathB) return false;
  const stat = (p) => fs.statSync(p, { bigint: true, throwIfNoEntry: false });
  const a = stat(pathA), b = stat(pathB);
  if (a && b && a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
  if (a && b) return resolveRealAncestor(pathA) === resolveRealAncestor(pathB);
  return canonicalCasePath(pathA) === canonicalCasePath(pathB);
}
export function fsyncFile(filePath) {
  const fd = fs.openSync(filePath, process.platform === 'win32' ? 'r+' : 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function writeJsonAtomicDurable(filePath, obj, { strictDirSync = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  let createdTmp = false, renamed = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600); createdTmp = true;
    try { fs.writeFileSync(fd, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmpPath, filePath); renamed = true;
    fsyncParentDirBestEffort(filePath, { strict: strictDirSync });
  } catch (wErr) { if (renamed) wErr.published = true; if (createdTmp) { try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (uErr) { void uErr; } } throw wErr; }
}

const UNSUPPORTED_DIR_FSYNC_ERRS = new Set(['EINVAL', 'EBADF', 'EISDIR', 'EPERM', 'EROFS', 'ENOTSUP', 'EOPNOTSUPP']);
export function fsyncParentDirBestEffort(filePath, { strict = false } = {}) {
  if (process.platform === 'win32') {
    if (strict) throw Object.assign(new Error('Directory fsync is unavailable on Windows'), { code: 'ENOTSUP' });
    return false;
  }
  try { const dfd = fs.openSync(path.dirname(path.resolve(filePath)), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } return true; }
  catch (err) { if (!strict && UNSUPPORTED_DIR_FSYNC_ERRS.has(err?.code)) return false; throw err; }
}

export function jcsStringify(value, _seen = new WeakSet(), _depth = 0) {
  if (_depth > 64) throw new Error('JCS serialization exceeded maximum nesting depth (64)');
  if (value === undefined) throw new TypeError('JCS serialization does not support undefined values');
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('JCS serialization does not support non-finite numbers (NaN/Infinity)');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'bigint') throw new TypeError('JCS serialization does not support BigInt values (RFC-8785)');
  if (typeof value === 'string') {
    if (hasLoneSurrogate(value)) throw new TypeError('JCS serialization does not support lone UTF-16 surrogates');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') throw new TypeError(`JCS serialization does not support value type "${typeof value}"`);
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object BigInt]' || tag === '[object Symbol]' || tag === '[object Number]' || tag === '[object String]' || tag === '[object Boolean]') {
    throw new TypeError(`JCS serialization does not support boxed primitive "${tag}"`);
  }
  if (typeof value.toJSON === 'function') return jcsStringify(value.toJSON(), _seen, _depth + 1);
  if (_seen.has(value)) throw new Error('JCS serialization detected circular object reference');
  _seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) throw new TypeError('JCS serialization does not support sparse arrays');
        const el = value[i];
        if (el === undefined || typeof el === 'function' || typeof el === 'symbol') throw new TypeError(`JCS serialization does not support "${typeof el}" inside arrays`);
        items.push(jcsStringify(el, _seen, _depth + 1));
      }
      return `[${items.join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (hasLoneSurrogate(k)) throw new TypeError('JCS serialization does not support lone UTF-16 surrogates in object keys');
      const v = value[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${JSON.stringify(k)}:${jcsStringify(v, _seen, _depth + 1)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    _seen.delete(value);
  }
}

export function validateModuleManifest(manifest, { repoRoot = null } = {}) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Invalid modules.json: root must be a JSON object');
  if (manifest.schema_version !== 'collabhub-modules/v1') throw new Error(`Unsupported modules.json schema_version: ${manifest.schema_version}`);
  if (!Array.isArray(manifest.modules) || manifest.modules.length === 0) throw new Error('Invalid modules.json: modules[] must be a non-empty array');
  if (!manifest.capability_slots || typeof manifest.capability_slots !== 'object') throw new Error('Invalid modules.json: capability_slots must be an object');

  const effectiveRoot = repoRoot ? path.resolve(repoRoot) : process.cwd();
  const manifestAbs = path.join(effectiveRoot, 'modules.json');
  if (manifest.constraints?.status_output_rel) {
    assertPathNotManifestAlias(assertContainedRelPath(effectiveRoot, manifest.constraints.status_output_rel, 'constraints.status_output_rel'), manifestAbs, 'constraints.status_output_rel');
  }
  if (manifest.constraints?.changelog_output_rel) {
    assertPathNotManifestAlias(assertContainedRelPath(effectiveRoot, manifest.constraints.changelog_output_rel, 'constraints.changelog_output_rel'), manifestAbs, 'constraints.changelog_output_rel');
  }

  const rawAllowed = manifest.license_policy?.allowed_spdx;
  if (!Array.isArray(rawAllowed) || rawAllowed.length === 0) throw new Error('Invalid modules.json: license_policy.allowed_spdx must be a non-empty array');
  const allowedSpdx = new Set();
  for (const entry of rawAllowed) {
    const clean = String(entry ?? '').trim();
    if (!clean || FORBIDDEN_LICENSE_RE.test(clean)) throw new Error(`Invalid license_policy.allowed_spdx entry "${clean}"`);
    allowedSpdx.add(clean);
  }

  const seenIds = new Set();
  for (const mod of manifest.modules) {
    const id = String(mod?.id || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(id)) throw new Error(`Invalid module id in modules.json: "${id}"`);
    if (seenIds.has(id)) throw new Error(`Duplicate module id in modules.json: "${id}"`);
    seenIds.add(id);
    if (!mod.entrypoint || typeof mod.entrypoint !== 'string') throw new Error(`Module "${id}" missing entrypoint`);
    assertContainedRelPath(effectiveRoot, mod.entrypoint, `module(${id}).entrypoint`);
    if (!mod.verify_cmd || !mod.rollback_cmd || !mod.kill_switch) throw new Error(`Module "${id}" missing verify_cmd, rollback_cmd, or kill_switch`);
    const lic = String(mod?.upstream?.license || '').trim();
    if (!lic || FORBIDDEN_LICENSE_RE.test(lic)) throw new Error(`Module "${id}" carries forbidden or missing license "${lic}" (GPL/AGPL/SSPL/BUSL/EPL strictly prohibited)`);
    if (!allowedSpdx.has(lic)) throw new Error(`Module "${id}" license "${lic}" is not in license_policy.allowed_spdx`);
  }
  if (manifest.kernel_bridges !== undefined) {
    if (!manifest.kernel_bridges || typeof manifest.kernel_bridges !== 'object' || Array.isArray(manifest.kernel_bridges)) {
      throw new Error('Invalid modules.json: kernel_bridges must be a plain object');
    }
    const seenBridges = new Set();
    for (const [bId, bMeta] of Object.entries(manifest.kernel_bridges)) {
      const cleanBid = String(bId || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(cleanBid)) throw new Error(`Invalid kernel bridge id in modules.json: "${bId}"`);
      if (seenIds.has(cleanBid) || seenBridges.has(cleanBid)) throw new Error(`Duplicate kernel bridge id "${cleanBid}" collides with existing pack or bridge`);
      seenBridges.add(cleanBid);
      if (!bMeta || typeof bMeta !== 'object' || typeof bMeta.entrypoint !== 'string' || !bMeta.entrypoint.trim()) throw new Error(`Kernel bridge "${bId}" missing entrypoint`);
      assertContainedRelPath(effectiveRoot, bMeta.entrypoint, `kernel_bridge(${bId}).entrypoint`);
      if (!Array.isArray(bMeta.capabilities) || bMeta.capabilities.length === 0 || bMeta.capabilities.some((c) => typeof c !== 'string' || !c.trim())) {
        throw new Error(`Kernel bridge "${bId}" must declare non-empty string capabilities[]`);
      }
    }
  }
  return manifest;
}

function parseCsvSet(raw) { const out = new Set(); for (const p of String(raw || '').split(',')) { const c = p.trim().toLowerCase(); if (c) out.add(c); } return out; }
function parseSlotOverrideMap(raw) { const out = {}; for (const pair of String(raw || '').split(',')) { const eq = pair.indexOf('='); if (eq <= 0) continue; const k = pair.slice(0, eq).trim(), v = pair.slice(eq + 1).trim(); if (k && v) out[k] = v; } return out; }
export function parseStrictModuleOverridesJson(rawText, ovPath = 'module-overrides.json') {
  let parsed; try { parsed = JSON.parse(rawText); } catch (e) { throw new Error(`MODULE_OVERRIDES_UNREADABLE: corrupt JSON in "${ovPath}" (${e.message})`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`MODULE_OVERRIDES_UNREADABLE: "${ovPath}" must contain a JSON object`);
  const modules = {}, slots = {};
  if (parsed.modules !== undefined) {
    if (!parsed.modules || typeof parsed.modules !== 'object' || Array.isArray(parsed.modules)) throw new Error(`MODULE_OVERRIDES_UNREADABLE: "${ovPath}".modules must be a plain object`);
    for (const [k, v] of Object.entries(parsed.modules)) { if (typeof v !== 'boolean') throw new Error(`MODULE_OVERRIDES_UNREADABLE: module override "${k}" must be a strict boolean`); modules[k] = v; }
  }
  if (parsed.slots !== undefined) {
    if (!parsed.slots || typeof parsed.slots !== 'object' || Array.isArray(parsed.slots)) throw new Error(`MODULE_OVERRIDES_UNREADABLE: "${ovPath}".slots must be a plain object`);
    for (const [k, v] of Object.entries(parsed.slots)) { if (typeof v !== 'string' || !v.trim()) throw new Error(`MODULE_OVERRIDES_UNREADABLE: slot override "${k}" must be a non-empty string`); slots[k] = v.trim(); }
  }
  return { modules, slots };
}
export function loadLocalModuleOverridesWithDigest({ appRoot = null, env = process.env } = {}) {
  let fileOverrides = { modules: {}, slots: {} }, overridesSha256 = 'none';
  if (appRoot) {
    const ovPath = path.join(appRoot, 'local', 'module-overrides.json'); let rawBuf = null;
    try { rawBuf = fs.readFileSync(ovPath); } catch (err) { if (err?.code !== 'ENOENT') throw new Error(`MODULE_OVERRIDES_UNREADABLE: failed reading "${ovPath}" (${err.message})`); }
    if (rawBuf !== null) { overridesSha256 = sha256Hex(rawBuf); fileOverrides = parseStrictModuleOverridesJson(rawBuf.toString('utf8'), ovPath); }
  }
  return {
    overrides: { fileModules: fileOverrides.modules, fileSlots: fileOverrides.slots, envDisabled: parseCsvSet(env?.COLLAB_HUB_DISABLE_MODULES), envEnableOnly: parseCsvSet(env?.COLLAB_HUB_ENABLE_ONLY), envSlotPairs: parseSlotOverrideMap(env?.COLLAB_HUB_PROVIDER_OVERRIDES), rawEnv: env || {} },
    overridesSha256,
  };
}
export function loadLocalModuleOverrides(opts = {}) { return loadLocalModuleOverridesWithDigest(opts).overrides; }
