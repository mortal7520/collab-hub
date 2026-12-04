import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  applyBootedCapabilities,
  callCapability,
  callCapabilitySync,
  clearAllCapabilities,
  getCapabilityResetGeneration,
  getDisabledModulesSet,
  isCapabilityActive,
  listRegisteredCapabilities,
  registerCapability,
  registerStickyKernelBridge,
  rehydrateStickyBridges,
  setDisabledModulesSet,
  unregisterModuleCapabilities,
} from './capability-bus.mjs';
import {
  FORBIDDEN_LICENSE_RE,
  MIDDLE_DOT_RE,
  MIDDLE_DOT_TEST_RE,
  assertContainedRelPath,
  assertPathNotManifestAlias,
  fsyncFile,
  hasLoneSurrogate,
  isDirectoryCaseInsensitive,
  isPidAlive,
  isSqliteMemoryTarget,
  jcsStringify,
  listRestoreJournalEntries,
  loadLocalModuleOverrides,
  loadLocalModuleOverridesWithDigest,
  normalizeCrossOsPath,
  parseSqliteTarget,
  resolveRealAncestor,
  sha256Hex,
  truncateUtf16Safe,
  validateModuleManifest,
  validateRestoreJournalMetadata,
  writeJsonAtomicDurable,
} from './contracts.mjs';
import {
  FIXED_BUNDLE_EPOCH,
  detectPackImportViolations,
  packModulesBundle,
  resolveInstalledBundlePath,
  verifyModulesBundle,
} from './pack-archive.mjs';
import {
  acquireExclusiveLock,
  computeModuleStatus,
  loadModuleRegistry,
  reconcileModuleStatus,
  releaseOwnedLock,
  readModuleInventory,
  statusFromInventory,
  resolveKernelBridgeStates,
  resolveModuleStates,
  resolveRepoRoot,
  resolveSlotProvider,
  setLocalModuleOverride,
  validateLocalModuleOverrideInput,
} from './registry-loader.mjs';
import { loadBridgeRegistrar } from './bridge-loader.mjs';
import { analyzeSqlQueries, withMigrationSqlAuthorizer, withPackTableGuard } from './sql-authorizer.mjs';

const esmRequire = createRequire(import.meta.url);

let LAST_BOOT_SIGNATURE = null;
let manifestSnapshot = null;
let ACTIVE_BOOT_CONTEXT = null;

export function resolveEffectiveAppRoot(env = process.env, repoRoot = null) {
  const envRoot = env?.COLLAB_HUB_APP_ROOT || env?.COLLAB_HUB_HOME;
  if (envRoot) return path.resolve(normalizeCrossOsPath(String(envRoot)));
  const root = resolveRepoRoot(repoRoot);
  const localCfgPath = path.join(root, '.collab-hub.local.json');
  if (fs.existsSync(localCfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(localCfgPath, 'utf8'));
      const rawApp = String(cfg?.appRoot || '').trim();
      if (rawApp) return path.resolve(normalizeCrossOsPath(rawApp));
    } catch (err) { void err; }
  }
  return path.join(os.homedir(), '.collab-hub');
}

export function getEffectiveDbAllowedRoots({ env = process.env, appRoot = null, dataDir = null, repoRoot = null } = {}) {
  const effApp = appRoot ? path.resolve(normalizeCrossOsPath(String(appRoot))) : resolveEffectiveAppRoot(env, repoRoot);
  return [
    dataDir ? normalizeCrossOsPath(String(dataDir)) : null,
    env?.COLLAB_HUB_DATA_DIR ? normalizeCrossOsPath(String(env.COLLAB_HUB_DATA_DIR)) : null,
    env?.COLLAB_HUB_BACKUP_DIR ? normalizeCrossOsPath(String(env.COLLAB_HUB_BACKUP_DIR)) : null,
    path.join(effApp, 'data'),
    path.join(effApp, 'backups'),
    process.platform === 'win32' ? 'D:\\Apps\\CollabHub\\data' : null,
    process.platform === 'win32' ? 'D:\\Apps\\CollabHub\\backups' : null,
    os.tmpdir(),
  ].filter(Boolean).map((r) => resolveRealAncestor(r));
}

function resolveEffectiveContext({ repoRoot = null, appRoot = null, env = undefined } = {}) {
  const effEnv = env !== undefined ? env : (ACTIVE_BOOT_CONTEXT?.explicitEnv || process.env);
  const root = repoRoot ? path.resolve(repoRoot) : (ACTIVE_BOOT_CONTEXT?.repoRoot || resolveRepoRoot(null));
  let effApp = null;
  if (appRoot) {
    effApp = path.resolve(normalizeCrossOsPath(String(appRoot)));
  } else if (ACTIVE_BOOT_CONTEXT?.explicitAppRoot && env === undefined) {
    effApp = ACTIVE_BOOT_CONTEXT.appRoot;
  } else {
    effApp = resolveEffectiveAppRoot(effEnv, root);
  }
  return { root, effApp, effEnv };
}

export function resolveEffectiveSlotProvider(slotName, opts = {}) {
  const { root, effApp, effEnv } = resolveEffectiveContext(opts);
  return resolveSlotProvider(slotName, { repoRoot: root, appRoot: effApp, env: effEnv });
}

function formatBootSignature(root, specSha, effApp, ovSha, effEnv) {
  return [getCapabilityResetGeneration(), root, specSha, effApp || '', ovSha, String(effEnv?.COLLAB_HUB_DISABLE_MODULES || ''), String(effEnv?.COLLAB_HUB_ENABLE_ONLY || '')].join('|');
}

// Check both identity and change time so atomic replacements and restored mtimes invalidate the snapshot.
function manifestStamp(file) {
  const st = fs.statSync(file, { bigint: true });
  if (!st.ino || st.ctimeNs % 1_000_000n === 0n) return null;
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('|');
}

function manifestDigest(root, dispatch) {
  const file = path.join(root, 'modules.json');
  const stamp = dispatch ? manifestStamp(file) : null;
  if (stamp && manifestSnapshot?.file === file && manifestSnapshot.stamp === stamp) return manifestSnapshot.sha;
  const sha = loadModuleRegistry({ repoRoot: root })._spec_sha256;
  manifestSnapshot = stamp && manifestStamp(file) === stamp ? { file, stamp, sha } : null;
  return sha;
}

function computeBootSignature(root, effApp, effEnv, dispatch) {
  const specSha = manifestDigest(root, dispatch);
  let ovSha = 'none';
  if (effApp) {
    const ovPath = path.join(effApp, 'local', 'module-overrides.json');
    try { ovSha = sha256Hex(fs.readFileSync(ovPath)); } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`MODULE_OVERRIDES_UNREADABLE: failed reading "${ovPath}" (${err.message})`, { cause: err });
    }
  }
  return formatBootSignature(root, specSha, effApp, ovSha, effEnv);
}

function createGuardedDbProxy(realDb, guardOpts) {
  if (!realDb || typeof realDb.setAuthorizer !== 'function') {
    throw new Error(`SQLITE_AUTHORIZER_UNAVAILABLE: Node >=24.10.0 native db.setAuthorizer is required for pack "${guardOpts.packId || 'unknown'}"`);
  }
  const wrapIterator = (iter) => ({
    [Symbol.iterator]() { return this; },
    next: (...a) => withPackTableGuard(realDb, guardOpts, () => iter.next(...a)),
    return: (...a) => withPackTableGuard(realDb, guardOpts, () => (typeof iter.return === 'function' ? iter.return(...a) : { done: true, value: undefined })),
    throw: (...a) => withPackTableGuard(realDb, guardOpts, () => (typeof iter.throw === 'function' ? iter.throw(...a) : { done: true, value: undefined })),
  });
  const wrapStmt = (stmt) => Object.freeze({
    run: (...args) => withPackTableGuard(realDb, guardOpts, () => stmt.run(...args)),
    get: (...args) => withPackTableGuard(realDb, guardOpts, () => stmt.get(...args)),
    all: (...args) => withPackTableGuard(realDb, guardOpts, () => stmt.all(...args)),
    iterate: (...args) => wrapIterator(withPackTableGuard(realDb, guardOpts, () => stmt.iterate(...args))),
    columns: () => (typeof stmt.columns === 'function' ? stmt.columns() : []),
    sourceSQL: stmt.sourceSQL,
  });
  return Object.freeze({
    get isTransaction() { return Boolean(realDb.isTransaction); },
    exec: (sql) => withPackTableGuard(realDb, guardOpts, () => realDb.exec(sql)),
    prepare: (sql) => withPackTableGuard(realDb, guardOpts, () => wrapStmt(realDb.prepare(sql))),
    location: (...args) => (typeof realDb.location === 'function' ? realDb.location(...args) : null),
  });
}

function wrapHandlerWithSqlSandbox(mod, handler) {
  // canary-upgrader applies arbitrary pack DDL migrations; doctor-dst installs its own lineage setAuthorizer
  if (mod.id === 'canary-upgrader' || mod.id === 'doctor-dst') return handler;
  const guardOpts = {
    packId: mod.id,
    ownedTables: Array.isArray(mod.contracts?.owned_tables) ? mod.contracts.owned_tables : [],
    writeGrants: Array.isArray(mod.contracts?.write_grants) ? mod.contracts.write_grants : [],
    readGrants: Array.isArray(mod.contracts?.read_grants) ? mod.contracts.read_grants : [],
    allowOwnedBootstrapDdl: Array.isArray(mod.contracts?.owned_tables) && mod.contracts.owned_tables.length > 0,
  };
  return function sandboxedPackHandler(payload = {}) {
    if (payload && typeof payload === 'object' && payload.db) {
      const guardedDb = createGuardedDbProxy(payload.db, guardOpts);
      return handler({ ...payload, db: guardedDb });
    }
    return handler(payload);
  };
}

export function bootAllEnabledPacks({
  repoRoot = null,
  appRoot = null,
  db = null,
  env = process.env,
  _explicitAppRoot = undefined,
  overridePlan = null,
} = {}) {
  const root = resolveRepoRoot(repoRoot);
  const effApp = appRoot ? path.resolve(normalizeCrossOsPath(String(appRoot))) : resolveEffectiveAppRoot(env, root);
  const { overrides: ov, overridesSha256 } = loadLocalModuleOverridesWithDigest({ appRoot: overridePlan ? null : effApp, env });
  if (overridePlan) Object.assign(ov, { fileModules: overridePlan.overrides.modules, fileSlots: overridePlan.overrides.slots });
  const { registry: reg, modules: states, bridges: bridgeStates } = readModuleInventory({ repoRoot: root, _overrides: ov });
  const disabled = new Set(ov.envDisabled);
  for (const [k, v] of Object.entries(ov.fileModules)) {
    if (v === false) disabled.add(String(k).toLowerCase());
  }

  const loaded = [], detached = [], staged = [], unregisterIds = [];
  const prevSignature = LAST_BOOT_SIGNATURE;
  let mutatedSideState = false;
  try {
    const expectedOwners = new Map(), declaredOwners = new Map();
    for (const item of [...states, ...bridgeStates]) {
      const owner = item.id.toLowerCase();
      for (const cap of item.capabilities || []) {
        const previous = declaredOwners.get(cap);
        if (previous && previous !== owner) throw new Error(`Capability "${cap}" declared by multiple owners: "${previous}" and "${owner}"`);
        declaredOwners.set(cap, owner);
        if (item.effective_enabled) expectedOwners.set(cap, owner);
      }
    }
    const enabledPackPlans = [];
    for (const st of states) {
      const id = st.id.toLowerCase();
      if (!st.effective_enabled) { disabled.add(id); unregisterIds.push(id); detached.push(id); continue; }
      disabled.delete(id);
      const entryAbs = assertContainedRelPath(root, st.entrypoint, `module(${id}).entrypoint`);
      if (!fs.existsSync(entryAbs) || fs.lstatSync(entryAbs).isSymbolicLink()) throw new Error(`Enabled module "${id}" entrypoint missing or symlinked: ${st.entrypoint}`);
      enabledPackPlans.push({ st, id, entryAbs });
    }
    const enabledBridgePlans = [];
    for (const br of bridgeStates) {
      const bKey = br.id.toLowerCase();
      if (!br.effective_enabled) { disabled.add(bKey); unregisterIds.push(bKey); continue; }
      disabled.delete(bKey);
      const bAbs = assertContainedRelPath(root, br.entrypoint, `kernel_bridge(${bKey}).entrypoint`);
      if (!fs.existsSync(bAbs) || fs.lstatSync(bAbs).isSymbolicLink()) throw new Error(`Enabled kernel bridge "${bKey}" entrypoint missing or symlinked: ${br.entrypoint}`);
      enabledBridgePlans.push({ br, bKey, bAbs });
    }
    for (const { st, id, entryAbs } of enabledPackPlans) {
      mutatedSideState = true;
      const mod = esmRequire(entryAbs);
      if (mod && typeof mod.registerPack === 'function') {
        mod.registerPack({
          registerCapability: (cap, fn, meta) => {
            if (!String(cap || '').trim()) throw new Error('capabilityName is required');
            if (typeof fn !== 'function') throw new Error(`Capability "${String(cap || '').trim()}" handler must be a function`);
            staged.push({ cap, id, fn: wrapHandlerWithSqlSandbox(st, fn), meta });
          },
          db, repoRoot: root, appRoot: effApp,
        });
        loaded.push(id);
      }
    }
    const stagedBridges = new Map();
    const manifestBridgeIds = new Set(bridgeStates.map((b) => b.id.toLowerCase()));
    for (const { bKey, bAbs } of enabledBridgePlans) {
      mutatedSideState = true;
      stagedBridges.set(bKey, loadBridgeRegistrar(bKey, bAbs));
    }
    applyBootedCapabilities({ staged, stagedBridges, manifestBridgeIds, expectedOwners, unregisterIds, disabledSet: disabled, beforePublish: overridePlan?.publish });
    const isExplicitApp = _explicitAppRoot !== undefined ? Boolean(_explicitAppRoot) : Boolean(appRoot);
    ACTIVE_BOOT_CONTEXT = { repoRoot: root, appRoot: effApp, explicitAppRoot: isExplicitApp, explicitEnv: env !== process.env ? env : null };
    LAST_BOOT_SIGNATURE = formatBootSignature(root, reg._spec_sha256, effApp, overridePlan?.sha256 || overridesSha256, env);
    return { ok: true, loaded, detached, app_root: effApp };
  } catch (err) {
    if (mutatedSideState || prevSignature !== null) LAST_BOOT_SIGNATURE = null;
    throw err;
  }
}

export function verifyDeclaredCapabilities({ repoRoot = null, appRoot = null, env = undefined } = {}) {
  const { root, effApp, effEnv } = resolveEffectiveContext({ repoRoot, appRoot, env });
  const { modules, bridges } = readModuleInventory({ repoRoot: root, appRoot: effApp, env: effEnv });
  const live = new Map(listRegisteredCapabilities().map((c) => [c.capability, c]));
  const missingCapabilities = [];
  const wrongOwner = [];
  const zombieDetached = [];
  let declaredEnabledCount = 0;

  const expectedActiveCaps = new Set();
  for (const entry of [...modules, ...bridges]) {
    const id = entry.id.toLowerCase();
    for (const cap of entry.capabilities || []) {
      const hit = live.get(cap);
      if (!entry.effective_enabled) {
        if (hit?.active) zombieDetached.push({ module_id: id, capability: cap });
        continue;
      }
      expectedActiveCaps.add(cap);
      declaredEnabledCount += 1;
      if (!hit?.active) missingCapabilities.push({ module_id: id, capability: cap });
      else if (hit.module_id !== id) wrongOwner.push({ capability: cap, expected_module: id, actual_module: hit.module_id });
    }
  }
  const unexpectedActive = [];
  for (const [cap, hit] of live.entries()) if (hit.active && !expectedActiveCaps.has(cap)) unexpectedActive.push({ module_id: hit.module_id, capability: cap });

  return {
    ok: missingCapabilities.length === 0 && wrongOwner.length === 0 && zombieDetached.length === 0 && unexpectedActive.length === 0,
    declared_enabled_count: declaredEnabledCount,
    registered_enabled_count: declaredEnabledCount - missingCapabilities.length - wrongOwner.length,
    missing_capabilities: missingCapabilities,
    wrong_owner: wrongOwner,
    zombie_detached: zombieDetached,
    unexpected_active: unexpectedActive,
  };
}

export function resetKernelBootState() {
  LAST_BOOT_SIGNATURE = null;
  ACTIVE_BOOT_CONTEXT = null;
}

export function ensureKernelPacksInitialized(opts) { ensurePacks(opts, true); }
export function ensureKernelPacksBooted(opts) { ensurePacks(opts, false); }

function ensurePacks(opts = {}, dispatch) {
  const { root, effApp, effEnv } = resolveEffectiveContext(opts);
  const keepExplicit = Boolean(opts.appRoot) || (opts.env === undefined && Boolean(ACTIVE_BOOT_CONTEXT?.explicitAppRoot));
  const resolvedOpts = { ...opts, repoRoot: root, appRoot: effApp, env: effEnv, _explicitAppRoot: keepExplicit };
  const sig = computeBootSignature(root, effApp, effEnv, dispatch);
  if (LAST_BOOT_SIGNATURE !== sig) {
    bootAllEnabledPacks(resolvedOpts);
  } else if (ACTIVE_BOOT_CONTEXT && (opts.appRoot || opts.env !== undefined)) {
    ACTIVE_BOOT_CONTEXT = {
      ...ACTIVE_BOOT_CONTEXT,
      appRoot: effApp,
      explicitAppRoot: keepExplicit,
      explicitEnv: opts.env !== undefined ? (opts.env !== process.env ? opts.env : null) : ACTIVE_BOOT_CONTEXT.explicitEnv,
    };
  }
}

export {
  FORBIDDEN_LICENSE_RE,
  MIDDLE_DOT_RE,
  MIDDLE_DOT_TEST_RE,
  FIXED_BUNDLE_EPOCH,
  acquireExclusiveLock,
  releaseOwnedLock,
  fsyncFile,
  writeJsonAtomicDurable,
  assertContainedRelPath,
  assertPathNotManifestAlias,
  detectPackImportViolations,
  hasLoneSurrogate,
  isDirectoryCaseInsensitive,
  isPidAlive,
  isSqliteMemoryTarget,
  jcsStringify,
  normalizeCrossOsPath,
  parseSqliteTarget,
  resolveRealAncestor,
  sha256Hex,
  truncateUtf16Safe,
  validateModuleManifest,
  validateRestoreJournalMetadata,
  validateLocalModuleOverrideInput,
  listRestoreJournalEntries,
  loadLocalModuleOverrides,
  loadModuleRegistry,
  resolveRepoRoot,
  readModuleInventory,
  statusFromInventory,
  resolveKernelBridgeStates,
  resolveModuleStates,
  resolveSlotProvider,
  setLocalModuleOverride,
  computeModuleStatus,
  reconcileModuleStatus,
  registerCapability,
  registerStickyKernelBridge,
  unregisterModuleCapabilities,
  clearAllCapabilities,
  setDisabledModulesSet,
  getDisabledModulesSet,
  listRegisteredCapabilities,
  isCapabilityActive,
  callCapabilitySync,
  callCapability,
  analyzeSqlQueries,
  withMigrationSqlAuthorizer,
  withPackTableGuard,
  packModulesBundle,
  resolveInstalledBundlePath,
  verifyModulesBundle,
};
