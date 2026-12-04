import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  assertContainedRelPath,
  assertPathNotManifestAlias,
  canonicalCasePath,
  fsyncParentDirBestEffort,
  isDirectoryCaseInsensitive,
  isPidAlive,
  jcsStringify,
  loadLocalModuleOverrides,
  parseStrictModuleOverridesJson,
  pathEntryExistsOrSymlink,
  resolveRealAncestor,
  sameFileIdentity,
  sha256Hex,
  validateModuleManifest,
  writeJsonAtomicDurable,
} from './contracts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_CACHE = new Map();
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const k of Object.keys(value)) deepFreeze(value[k]);
  return value;
}

const HELD_KERNEL_LOCKS = new Map();
const TOKEN_TO_LOCK_KEY = new Map();
function canonicalLockKey(lockPath) {
  return canonicalCasePath(lockPath);
}
function resolveKernelLockDir() {
  const uid = process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
  const tag = uid !== null ? String(uid) : 'win';
  const cands = process.platform === 'win32'
    ? [process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp', 'collab-hub-klocks') : null, path.join(os.tmpdir(), 'collab-hub-klocks')]
    : [path.join('/tmp', `collab-hub-klocks-${tag}`), path.join(os.tmpdir(), `collab-hub-klocks-${tag}`)];
  for (const dir of cands.filter(Boolean)) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      let st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (uid !== null) {
        if (st.uid !== uid) continue;
        if ((st.mode & 0o077) !== 0) { fs.chmodSync(dir, 0o700); st = fs.lstatSync(dir); }
        if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) continue;
      }
      return dir;
    } catch (e) { void e; }
  }
  throw new Error('KERNEL_LOCK_DIR_UNSAFE: unable to secure owner-only 0700 kernel lock directory');
}
function isLockBusyError(err) {
  const c = Number(err?.errcode);
  if (Number.isInteger(c) && c > 0 && ((c & 0xff) === 5 || (c & 0xff) === 6)) return true;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|EBUSY|EAGAIN/i.test(String(err?.message || err?.code || ''));
}
function closeKernelLockDb(kdb) {
  if (!kdb) return;
  try { kdb.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
  try { kdb.close(); } catch (cErr) { void cErr; }
}
function writeLockMetadataFile(lockPath, token) {
  const fd = fs.openSync(lockPath, 'wx', 0o600);
  try { fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, ts: Date.now() })); fs.fsyncSync(fd); }
  catch (pubErr) { try { fs.closeSync(fd); } catch (cErr) { void cErr; } try { fs.unlinkSync(lockPath); } catch (uErr) { void uErr; } throw pubErr; }
  fs.closeSync(fd);
}
function tryRemoveOrMarkReleased(lockPath, token) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (!fs.existsSync(lockPath)) return true;
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (parsed?.token !== token) return true;
      fs.unlinkSync(lockPath);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return true;
      if (attempt < 2) Atomics.wait(SLEEP_ARR, 0, 0, 5);
    }
  }
  try {
    if (!fs.existsSync(lockPath)) return true;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (parsed?.token !== token) return true;
    writeJsonAtomicDurable(lockPath, { token, pid: 0, released: true, ts: 0 });
    return true;
  } catch (wErr) { void wErr; return false; }
}

export function acquireExclusiveLock(lockPath, timeoutMs = 2000) {
  const token = randomUUID(), effTimeout = Math.max(0, Number(timeoutMs) || 0), deadline = Date.now() + effTimeout;
  const canonKey = canonicalLockKey(lockPath);
  const klockPath = path.join(resolveKernelLockDir(), `${sha256Hex(canonKey).slice(0, 32)}.klock`);
  while (true) {
    const existingHeld = HELD_KERNEL_LOCKS.get(canonKey);
    if (existingHeld) {
      if (existingHeld.releasePending && tryRemoveOrMarkReleased(existingHeld.lockPath, existingHeld.token)) {
        HELD_KERNEL_LOCKS.delete(canonKey);
        TOKEN_TO_LOCK_KEY.delete(existingHeld.token);
        closeKernelLockDb(existingHeld.kdb);
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring lock "${lockPath}"`);
      Atomics.wait(SLEEP_ARR, 0, 0, Math.min(15, Math.max(1, deadline - Date.now())));
      continue;
    }
    let kdb = null;
    try {
      kdb = new DatabaseSync(klockPath, { timeout: 0 });
      kdb.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    } catch (kErr) {
      closeKernelLockDb(kdb);
      if (isLockBusyError(kErr)) {
        if (Date.now() >= deadline) throw new Error(`Timed out acquiring lock "${lockPath}"`);
        Atomics.wait(SLEEP_ARR, 0, 0, Math.min(15, Math.max(1, deadline - Date.now())));
        continue;
      }
      throw kErr;
    }
    let keepLock = false;
    try {
      if (fs.existsSync(lockPath)) {
        const st = fs.statSync(lockPath);
        let meta = null;
        try { meta = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (pErr) { void pErr; }
        const pid = Number(meta?.pid), hasValidPid = Number.isInteger(pid) && pid > 0;
        const externalLiveOrFresh = meta?.released === true
          ? false
          : (hasValidPid ? isPidAlive(pid) : (Date.now() - st.mtimeMs) <= 30_000);
        if (externalLiveOrFresh) {
          closeKernelLockDb(kdb); kdb = null;
          if (Date.now() >= deadline) throw new Error(`Timed out acquiring lock "${lockPath}"`);
          Atomics.wait(SLEEP_ARR, 0, 0, Math.min(15, Math.max(1, deadline - Date.now())));
          continue;
        }
        try { fs.unlinkSync(lockPath); } catch (uErr) {
          if (uErr?.code !== 'ENOENT') {
            try { writeJsonAtomicDurable(lockPath, { token, pid: process.pid, ts: Date.now() }); }
            catch (wErr) { tryRemoveOrMarkReleased(lockPath, token); throw wErr; }
            HELD_KERNEL_LOCKS.set(canonKey, { token, kdb, lockPath, releasePending: false });
            TOKEN_TO_LOCK_KEY.set(token, canonKey);
            keepLock = true;
            return token;
          }
        }
      }
      writeLockMetadataFile(lockPath, token);
      HELD_KERNEL_LOCKS.set(canonKey, { token, kdb, lockPath, releasePending: false });
      TOKEN_TO_LOCK_KEY.set(token, canonKey);
      keepLock = true;
      return token;
    } finally {
      if (!keepLock) closeKernelLockDb(kdb);
    }
  }
}

export function releaseOwnedLock(lockPath, token) {
  const canonKey = TOKEN_TO_LOCK_KEY.get(token) || canonicalLockKey(lockPath);
  const held = HELD_KERNEL_LOCKS.get(canonKey);
  if (held) {
    if (held.token !== token) return;
    if (tryRemoveOrMarkReleased(held.lockPath || lockPath, token)) {
      HELD_KERNEL_LOCKS.delete(canonKey);
      TOKEN_TO_LOCK_KEY.delete(token);
      closeKernelLockDb(held.kdb);
    } else {
      held.releasePending = true;
    }
    return;
  }
  TOKEN_TO_LOCK_KEY.delete(token);
  tryRemoveOrMarkReleased(lockPath, token);
}

function assertSafeOutDestination(targetPath, manifestPath, repoRoot, label) {
  const abs = path.resolve(targetPath);
  const lst = pathEntryExistsOrSymlink(abs);
  if (lst && lst.isSymbolicLink()) throw new Error(`Invalid ${label}: symbolic link destination is forbidden ("${abs}")`);
  assertPathNotManifestAlias(abs, manifestPath, label);
  const realTarget = resolveRealAncestor(abs);
  const realSrcDir = resolveRealAncestor(path.join(repoRoot, 'src'));
  const srcKey = canonicalLockKey(realSrcDir), tgtKey = canonicalLockKey(realTarget);
  let insideSrc = tgtKey === srcKey || tgtKey.startsWith(`${srcKey}${path.sep}`);
  if (!insideSrc) {
    let cur = realTarget;
    while (true) {
      if (sameFileIdentity(cur, realSrcDir)) { insideSrc = true; break; }
      const par = path.dirname(cur); if (par === cur) break; cur = par;
    }
  }
  if (insideSrc) {
    throw new Error(`Invalid ${label}: cannot write runtime receipt inside tracked source directory`);
  }
  return abs;
}

export function resolveRepoRoot(repoRoot = null) { return repoRoot ? path.resolve(repoRoot) : DEFAULT_REPO_ROOT; }

export function loadModuleRegistry({ repoRoot = null, manifestPath = null } = {}) {
  const root = resolveRepoRoot(repoRoot);
  const filePath = manifestPath ? path.resolve(manifestPath) : path.join(root, 'modules.json');
  const rawBuf = fs.readFileSync(filePath);
  const specSha256 = sha256Hex(rawBuf);
  const cacheKey = JSON.stringify([root, filePath, specSha256]);
  const cached = MANIFEST_CACHE.get(cacheKey);
  if (cached) return cached;
  const parsed = validateModuleManifest(JSON.parse(rawBuf.toString('utf8')), { repoRoot: root });
  const frozen = deepFreeze({ ...parsed, _manifest_path: filePath, _spec_sha256: specSha256 });
  if (MANIFEST_CACHE.size >= 32) MANIFEST_CACHE.delete(MANIFEST_CACHE.keys().next().value);
  MANIFEST_CACHE.set(cacheKey, frozen);
  return frozen;
}

function resolveEffectiveFlag(id, defaultEnabled, ov) {
  let enabled = Boolean(defaultEnabled), overrideSource = 'spec_default';
  if (Object.prototype.hasOwnProperty.call(ov.fileModules, id)) { enabled = Boolean(ov.fileModules[id]); overrideSource = 'local_override_file'; }
  if (ov.envEnableOnly.size > 0) { enabled = ov.envEnableOnly.has(id); overrideSource = 'env_enable_only'; }
  if (ov.envDisabled.has(id)) { enabled = false; overrideSource = 'env_disable_modules'; }
  return { effective_enabled: enabled, override_source: overrideSource };
}

function moduleStates(reg, ov) {
  return reg.modules.map((mod) => ({ ...mod, ...resolveEffectiveFlag(mod.id.toLowerCase(), mod.enabled, ov) }));
}

function bridgeStates(reg, ov) {
  return Object.entries(reg.kernel_bridges || {}).map(([id, meta]) => ({
    id: id.toLowerCase(), ...meta, ...resolveEffectiveFlag(id.toLowerCase(), meta?.enabled !== false, ov),
  }));
}

function slotProvider(slotName, reg, ov) {
  if (!Object.hasOwn(reg.capability_slots, slotName)) throw new Error(`Unknown capability slot "${slotName}" in modules.json`);
  const slot = reg.capability_slots[slotName];
  let candidate = slot.default_provider, source = 'spec_default';
  if (ov.fileSlots[slotName]) { candidate = String(ov.fileSlots[slotName]).trim(); source = 'local_override_file'; }
  if (ov.envSlotPairs[slotName]) { candidate = String(ov.envSlotPairs[slotName]).trim(); source = 'env_provider_overrides'; }
  if (slot.env_override && ov.rawEnv[slot.env_override]) { candidate = String(ov.rawEnv[slot.env_override]).trim(); source = `env:${slot.env_override}`; }
  const valid = new Set(slot.allowed_providers || []).has(candidate);
  const provider = valid ? candidate : 'noop';
  return { slot: slotName, provider, default_provider: slot.default_provider, swapped: provider !== slot.default_provider, degraded_to_fallback: !valid, source };
}

function readRegistryInputs({ repoRoot, appRoot, env = process.env, _overrides } = {}) {
  return [loadModuleRegistry({ repoRoot }), _overrides || loadLocalModuleOverrides({ appRoot, env })];
}

export function resolveModuleStates(opts) { return moduleStates(...readRegistryInputs(opts)); }
export function resolveKernelBridgeStates(opts) { return bridgeStates(...readRegistryInputs(opts)); }
export function resolveSlotProvider(slotName, opts) { return slotProvider(slotName, ...readRegistryInputs(opts)); }

// All fields in a single response use the same manifest and override-file generations.
export function readModuleInventory(opts = {}) {
  const [registry, ov] = readRegistryInputs(opts);
  const slots = Object.fromEntries(Object.keys(registry.capability_slots).map((k) => [k, slotProvider(k, registry, ov)]));
  return { registry, modules: moduleStates(registry, ov), bridges: bridgeStates(registry, ov), slots };
}

export function validateLocalModuleOverrideInput({ repoRoot = null, moduleId = null, enabled = null, slotName = null, provider = null } = {}) {
  const reg = loadModuleRegistry({ repoRoot });
  if (moduleId !== null) {
    const cleanMod = String(moduleId).trim().toLowerCase();
    const knownMods = new Set([...reg.modules.map((m) => m.id.toLowerCase()), ...Object.keys(reg.kernel_bridges || {}).map((k) => k.toLowerCase())]);
    if (!knownMods.has(cleanMod)) throw new Error(`Unknown module_id "${cleanMod}" in modules.json`);
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a strict boolean when setting module override');
  }
  if (slotName !== null) {
    const cleanSlot = String(slotName).trim();
    if (!Object.prototype.hasOwnProperty.call(reg.capability_slots, cleanSlot)) throw new Error(`Unknown capability slot "${cleanSlot}" in modules.json`);
    const cleanProvider = String(provider ?? '').trim(), allowed = reg.capability_slots[cleanSlot].allowed_providers || [];
    if (!allowed.includes(cleanProvider)) throw new Error(`Invalid provider "${cleanProvider}" for slot "${cleanSlot}"; allowed: ${allowed.join(', ')}`);
  }
  return reg;
}
export function setLocalModuleOverride({ appRoot, repoRoot = null, moduleId = null, enabled = null, slotName = null, provider = null } = {}, activate = null) {
  if (!appRoot) throw new Error('appRoot is required to persist local overrides outside the tracked repo');
  validateLocalModuleOverrideInput({ repoRoot, moduleId, enabled, slotName, provider });
  const localDir = path.join(appRoot, 'local'); fs.mkdirSync(localDir, { recursive: true });
  // Activation holds this lock through pack validation, audit and durable publication.
  const ovPath = path.join(localDir, 'module-overrides.json'), lockPath = `${ovPath}.lock`;
  const lockToken = acquireExclusiveLock(lockPath, 30_000);
  try {
    let prior = { modules: {}, slots: {} }, existingRaw = null;
    try { existingRaw = fs.readFileSync(ovPath, 'utf8'); } catch (readErr) { if (readErr?.code !== 'ENOENT') throw new Error(`MODULE_OVERRIDES_UNREADABLE: refusing to overwrite unreadable "${ovPath}" (${readErr.message})`); }
    if (existingRaw !== null) {
      const parsed = parseStrictModuleOverridesJson(existingRaw, ovPath);
      prior = { ...JSON.parse(existingRaw), ...parsed };
    }
    const current = { ...prior, modules: { ...prior.modules }, slots: { ...prior.slots } };
    if (moduleId !== null && enabled !== null) current.modules[String(moduleId).trim().toLowerCase()] = Boolean(enabled);
    if (slotName !== null && provider !== null) current.slots[String(slotName).trim()] = String(provider).trim();
    const result = { ok: true, override_path: ovPath, overrides: current };
    const publish = () => {
      try { writeJsonAtomicDurable(ovPath, current); }
      catch (err) {
        if (!activate || !err.published) throw err;
        result.durability_warning = String(err.message || err);
      }
      return result;
    };
    if (!activate) return publish();
    const sha256 = sha256Hex(`${JSON.stringify(current, null, 2)}\n`);
    return activate({ overrides: current, prior, sha256, publish, result });
  } finally { releaseOwnedLock(lockPath, lockToken); }
}
export function computeModuleStatus(opts = {}) {
  return statusFromInventory(readModuleInventory(opts), opts.repoRoot);
}

export function statusFromInventory({ registry: reg, modules: states, bridges, slots }, repoRoot) {
  const root = resolveRepoRoot(repoRoot);
  const mkCond = (m, label) => {
    const entryAbs = assertContainedRelPath(root, m.entrypoint, `${label}(${m.id}).entrypoint`), exists = fs.existsSync(entryAbs) && !fs.lstatSync(entryAbs).isSymbolicLink();
    if (!m.effective_enabled) return { module_id: m.id, type: 'Detached', status: 'True', reason: m.override_source, entrypoint_present: exists };
    return { module_id: m.id, type: exists ? 'Ready' : 'Degraded', status: exists ? 'True' : 'False', reason: exists ? 'EntrypointVerified' : 'EntrypointMissing', entrypoint_present: exists };
  };
  const conditions = states.map((m) => mkCond(m, 'module')), bridgeConditions = bridges.map((b) => mkCond(b, 'kernel_bridge'));
  const statusPayload = {
    schema_version: 'collabhub-module-status/v1', observed_generation: reg.generation, spec_sha256: reg._spec_sha256,
    ready_count: conditions.filter((c) => c.type === 'Ready' && c.status === 'True').length,
    detached_count: conditions.filter((c) => c.type === 'Detached').length,
    degraded_count: conditions.filter((c) => c.type === 'Degraded').length,
    conditions, bridge_conditions: bridgeConditions, slots,
  };
  return { ...statusPayload, status_sha256: sha256Hex(jcsStringify(statusPayload)), reconciled_at: new Date().toISOString() };
}
export function reconcileModuleStatus({ repoRoot = null, appRoot = null, dataDir = null, statusPath = null, changelogPath = null, env = process.env } = {}) {
  const root = resolveRepoRoot(repoRoot), reg = loadModuleRegistry({ repoRoot: root }), baseStatusDir = dataDir || (appRoot ? path.join(appRoot, 'data') : null);
  const rawOutStatus = statusPath ? path.resolve(statusPath) : (baseStatusDir ? assertContainedRelPath(baseStatusDir, reg.constraints.status_output_rel, 'status_output_rel') : null);
  const rawOutLog = changelogPath ? path.resolve(changelogPath) : (baseStatusDir ? assertContainedRelPath(baseStatusDir, reg.constraints.changelog_output_rel, 'changelog_output_rel') : null);
  const outStatus = rawOutStatus ? assertSafeOutDestination(rawOutStatus, reg._manifest_path, root, 'statusPath') : null;
  const outLog = rawOutLog ? assertSafeOutDestination(rawOutLog, reg._manifest_path, root, 'changelogPath') : null;
  const destList = [outStatus, outLog].filter(Boolean);
  if (destList.length === 0) return computeModuleStatus({ repoRoot: root, appRoot, env });
  const samePhysical = (a, b) => canonicalLockKey(a) === canonicalLockKey(b) || sameFileIdentity(a, b);
  if (outStatus && outLog && samePhysical(outStatus, outLog)) throw new Error(`RECONCILE_DESTINATION_COLLISION: statusPath and changelogPath must not resolve to the same file ("${outStatus}")`);
  const lockTargets = destList.map((p) => ({ dest: p, key: canonicalLockKey(p), lockPath: `${resolveRealAncestor(p)}.reconcile.lock` })).sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
  const allPaths = [...destList, ...lockTargets.map((t) => t.lockPath)];
  const checkAllPairs = () => {
    for (let i = 0; i < allPaths.length; i += 1) {
      for (let j = i + 1; j < allPaths.length; j += 1) {
        if (samePhysical(allPaths[i], allPaths[j])) throw new Error(`RECONCILE_DESTINATION_COLLISION: "${allPaths[i]}" collides with "${allPaths[j]}"`);
      }
    }
  };
  checkAllPairs();
  const acquiredLocks = [];
  try {
    for (const target of lockTargets) fs.mkdirSync(path.dirname(target.lockPath), { recursive: true });
    checkAllPairs();
    for (const target of lockTargets) acquiredLocks.push({ lockPath: target.lockPath, token: acquireExclusiveLock(target.lockPath, 2000) });
    const inventory = readModuleInventory({ repoRoot: root, appRoot, env });
    if (inventory.registry._spec_sha256 !== reg._spec_sha256) {
      throw new Error('MODULE_MANIFEST_CHANGED: retry reconciliation with the current output destinations');
    }
    const fullReport = statusFromInventory(inventory, root);
    if (outStatus) writeJsonAtomicDurable(outStatus, fullReport);
    if (outLog) {
      fs.mkdirSync(path.dirname(outLog), { recursive: true });
      let lastLoggedSha = null, validLines = [], needsRewrite = false;
      if (fs.existsSync(outLog)) {
        const rawText = fs.readFileSync(outLog, 'utf8');
        if (rawText.length > 0 && !rawText.endsWith('\n')) needsRewrite = true;
        for (const rawLine of rawText.split(/\r?\n/)) {
          const trimmed = rawLine.trim(); if (!trimmed) continue;
          try { const parsed = JSON.parse(trimmed); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { validLines.push(trimmed); lastLoggedSha = parsed.status_sha256 || lastLoggedSha; } else needsRewrite = true; }
          catch (lErr) { void lErr; needsRewrite = true; }
        }
      }
      const logLine = lastLoggedSha !== fullReport.status_sha256 ? JSON.stringify({ ts: fullReport.reconciled_at, observed_generation: fullReport.observed_generation, spec_sha256: fullReport.spec_sha256, status_sha256: fullReport.status_sha256, ready: fullReport.ready_count, detached: fullReport.detached_count }) : null;
      if (needsRewrite) {
        const nextLines = logLine ? [...validLines, logLine] : validLines, tmpLog = `${outLog}.tmp.${process.pid}.${randomUUID().replaceAll('-', '').slice(0, 10)}`;
        let createdTmp = false;
        try {
          const fd = fs.openSync(tmpLog, 'wx', 0o600); createdTmp = true;
          try { fs.writeFileSync(fd, nextLines.length > 0 ? `${nextLines.join('\n')}\n` : '', 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.renameSync(tmpLog, outLog); fsyncParentDirBestEffort(outLog);
        } catch (repErr) { if (createdTmp) { try { if (fs.existsSync(tmpLog)) fs.unlinkSync(tmpLog); } catch (uErr) { void uErr; } } throw repErr; }
      } else if (logLine) fs.appendFileSync(outLog, `${logLine}\n`, 'utf8');
    }
    return fullReport;
  } finally { for (const lk of acquiredLocks.reverse()) releaseOwnedLock(lk.lockPath, lk.token); }
}
