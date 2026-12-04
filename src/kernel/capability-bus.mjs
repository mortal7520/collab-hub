import { AsyncLocalStorage } from 'node:async_hooks';

let CAPABILITY_HANDLERS = new Map();
const STICKY_BRIDGES = new Map();
const MANIFEST_BRIDGE_IDS = new Set();
let DISABLED_MODULES = new Set();
let externalBridgeCollector = null;
const registrationContext = new AsyncLocalStorage();
let resetGeneration = 0;

const PRIVILEGED_CAPABILITY_PREFIXES = [
  'git-plumbing:',
  'canary-upgrader:',
  'duplex-mux:',
  'workspace-vcs:',
];
const PRIVILEGED_CAPABILITY_EXACT = new Set([
  'audit-ledger:append',
  'temporal-memory:upsert-fact',
  'perf-optimizer:record-latency',
  'perf-optimizer:dirty-epoch',
  'self-evolution:record-item',
  'self-evolution:mark-worktree-applied',
  'self-evolution:export-side-effects',
]);

function isDefaultPrivileged(cap) {
  if (PRIVILEGED_CAPABILITY_EXACT.has(cap)) return true;
  return PRIVILEGED_CAPABILITY_PREFIXES.some((p) => cap.startsWith(p));
}

export function setDisabledModulesSet(disabledIterable) {
  DISABLED_MODULES = new Set(Array.from(disabledIterable || [], (x) => String(x).toLowerCase()));
}

export function getDisabledModulesSet() {
  return new Set(DISABLED_MODULES);
}

function prepareCapability(capabilityName, moduleId, handler, meta, source) {
  const cap = String(capabilityName || '').trim();
  const modId = String(moduleId || 'kernel').trim().toLowerCase();
  if (!cap) throw new Error('capabilityName is required');
  if (typeof handler !== 'function') throw new Error(`Capability "${cap}" handler must be a function`);
  const privileged = typeof meta?.privileged === 'boolean' ? meta.privileged : isDefaultPrivileged(cap);
  return [cap, { moduleId: modId, handler, privileged, source }];
}

export function registerCapability(capabilityName, moduleId, handler, meta = {}) {
  const scope = registrationContext.getStore();
  if (scope?.closed) return;
  const entry = prepareCapability(capabilityName, moduleId, handler, meta, 'manual');
  if (scope) scope.direct(...entry);
  else CAPABILITY_HANDLERS.set(...entry);
}

// Descendant jobs inherit the same object. Closing it also expires callbacks retained outside the context.
function withRegistrationScope(direct, sticky, run) {
  const scope = { direct, sticky, closed: false };
  return registrationContext.run(scope, () => {
    try {
      const result = run(scope);
      if (result && typeof result.then === 'function') {
        const error = new TypeError('Bridge registration must complete synchronously');
        let asyncCause;
        Object.defineProperty(error, 'cause', { get: () => asyncCause });
        Promise.resolve(result).catch(cause => { asyncCause = cause; });
        throw error;
      }
      return result;
    } finally {
      scope.closed = true;
      scope.direct = scope.sticky = null;
    }
  });
}

function validateBridgeRegistrar(modId, registrarFn) {
  if (typeof registrarFn !== 'function') throw new Error('registrarFn must be a function');
  const staged = [];
  const add = (cap, handler, meta) => { staged.push(prepareCapability(cap, modId, handler, meta, 'bridge')); };
  const sticky = registrationContext.getStore()?.sticky ?? externalBridgeCollector;
  withRegistrationScope((cap, entry) => {
    if (entry.moduleId !== modId) throw new Error(`Bridge "${modId}" cannot register "${cap}" for "${entry.moduleId}"`);
    add(cap, entry.handler, entry);
  }, sticky, scope => registrarFn((...args) => { if (!scope.closed) add(...args); }));
  return staged;
}

export function setBridgeStagingCollector(collector) {
  if (registrationContext.getStore()?.closed) return;
  externalBridgeCollector = typeof collector === 'function' ? (id, registrar) => {
    const entries = validateBridgeRegistrar(id, registrar);
    collector(id, registrar, entries.map(([cap, v]) => ({ cap, modId: id, handler: v.handler, privileged: v.privileged })));
  } : null;
}

export function collectBridgeRegistrars(initialize, stickyOwners = new Set()) {
  const registrars = new Map(), direct = new Map();
  const collect = (id, registrar) => {
    if (typeof registrar !== 'function') throw new Error('registrarFn must be a function');
    const owner = String(id).trim().toLowerCase();
    stickyOwners.add(owner);
    registrars.set(owner, registrar);
  };
  withRegistrationScope((cap, entry) => {
    if (!direct.has(entry.moduleId)) direct.set(entry.moduleId, []);
    direct.get(entry.moduleId).push([cap, entry]);
  }, collect, scope => initialize((...args) => scope.sticky?.(...args)));
  for (const [id, entries] of direct) {
    const sticky = registrars.get(id);
    registrars.set(id, add => {
      for (const [cap, entry] of entries) add(cap, entry.handler, entry);
      return sticky?.(add);
    });
  }
  return registrars;
}

export function registerStickyKernelBridge(moduleId, registrarFn) {
  const scope = registrationContext.getStore();
  if (scope?.closed) return;
  const modId = String(moduleId || 'kernel').trim().toLowerCase();
  const collector = scope?.sticky ?? externalBridgeCollector;
  if (collector) { collector(modId, registrarFn); return; }
  const staged = validateBridgeRegistrar(modId, registrarFn);
  STICKY_BRIDGES.set(modId, registrarFn);
  replaceBridgeHandlers(modId, DISABLED_MODULES.has(modId) ? [] : staged);
}

function replaceBridgeHandlers(modId, staged) {
  for (const [cap, entry] of CAPABILITY_HANDLERS) {
    if (entry.source === 'bridge' && entry.moduleId === modId) CAPABILITY_HANDLERS.delete(cap);
  }
  for (const entry of staged) CAPABILITY_HANDLERS.set(...entry);
}

function prepareRehydration(disabledSet) {
  const result = new Map();
  for (const [modId, registrarFn] of STICKY_BRIDGES) {
    result.set(modId, disabledSet.has(modId) ? [] : validateBridgeRegistrar(modId, registrarFn));
  }
  return result;
}

export function rehydrateStickyBridges(disabledSet = DISABLED_MODULES) {
  for (const [modId, entries] of prepareRehydration(disabledSet)) {
    if (disabledSet.has(modId)) unregisterModuleCapabilities(modId);
    else replaceBridgeHandlers(modId, entries);
  }
}

export function unregisterModuleCapabilities(moduleId) {
  const target = String(moduleId || '').trim().toLowerCase();
  for (const [cap, entry] of CAPABILITY_HANDLERS.entries()) {
    if (entry.moduleId === target) CAPABILITY_HANDLERS.delete(cap);
  }
}

export function applyBootedCapabilities({ staged = [], stagedBridges = null, manifestBridgeIds = null, expectedOwners = null, unregisterIds = [], disabledSet = new Set(), beforePublish } = {}) {
  const nextDisabled = new Set(Array.from(disabledSet || [], (x) => String(x).toLowerCase()));
  const entries = Array.from(staged, (item) => prepareCapability(item?.cap, item?.id, item?.fn, item?.meta, 'pack'));
  const nextManifest = manifestBridgeIds && new Set(Array.from(manifestBridgeIds, id => String(id).toLowerCase()));
  const retired = nextManifest ? [...MANIFEST_BRIDGE_IDS].filter(id => !nextManifest.has(id)) : [];
  const mergedBridges = new Map(STICKY_BRIDGES);
  for (const id of retired) mergedBridges.delete(id);
  if (stagedBridges instanceof Map) for (const [k, fn] of stagedBridges) mergedBridges.set(k, fn);
  const removeModules = new Set(Array.from(unregisterIds, (id) => String(id || '').trim().toLowerCase()));
  for (const id of retired) removeModules.add(id);
  for (const [modId, registrar] of mergedBridges) {
    if (nextDisabled.has(modId)) removeModules.add(modId);
    else for (const entry of validateBridgeRegistrar(modId, registrar)) entries.push(entry);
  }

  const nextHandlers = new Map();
  for (const [cap, entry] of entries) {
    if (expectedOwners && expectedOwners.get(cap) !== entry.moduleId) throw new Error(`Undeclared capability "${cap}" registered by "${entry.moduleId}"`);
    nextHandlers.set(cap, entry);
  }
  if (expectedOwners) {
    for (const [cap, owner] of expectedOwners) {
      if (nextHandlers.get(cap)?.moduleId !== owner) throw new Error(`Declared capability "${cap}" was not registered by "${owner}"`);
    }
  }
  for (const [cap, entry] of CAPABILITY_HANDLERS) {
    if (entry.source !== 'manual' || removeModules.has(entry.moduleId) || nextHandlers.has(cap)) continue;
    if (expectedOwners && !nextDisabled.has(entry.moduleId) && !expectedOwners.has(cap)) throw new Error(`Undeclared capability "${cap}" remains active for "${entry.moduleId}"`);
    nextHandlers.set(cap, entry);
  }
  beforePublish?.();
  CAPABILITY_HANDLERS = nextHandlers;
  for (const id of retired) STICKY_BRIDGES.delete(id);
  if (nextManifest) {
    MANIFEST_BRIDGE_IDS.clear();
    for (const id of nextManifest) MANIFEST_BRIDGE_IDS.add(id);
  }
  if (stagedBridges instanceof Map) for (const [k, fn] of stagedBridges) STICKY_BRIDGES.set(k, fn);
  DISABLED_MODULES = nextDisabled;
}

export function getCapabilityResetGeneration() { return resetGeneration; }

export function clearAllCapabilities() {
  const bridges = prepareRehydration(DISABLED_MODULES);
  CAPABILITY_HANDLERS.clear();
  resetGeneration++;
  for (const entries of bridges.values()) {
    for (const entry of entries) CAPABILITY_HANDLERS.set(...entry);
  }
}

export function listRegisteredCapabilities() {
  const out = [];
  for (const [capability, entry] of CAPABILITY_HANDLERS.entries()) {
    out.push({
      capability,
      module_id: entry.moduleId,
      privileged: Boolean(entry.privileged),
      active: !DISABLED_MODULES.has(entry.moduleId),
    });
  }
  return out.sort((a, b) => a.capability.localeCompare(b.capability));
}

export function isCapabilityActive(capabilityName) {
  const entry = CAPABILITY_HANDLERS.get(String(capabilityName || '').trim());
  if (!entry) return false;
  return !DISABLED_MODULES.has(entry.moduleId);
}

function buildDetachedFallback(cap, payload, fallback) {
  if (typeof fallback === 'function') return fallback(payload);
  if (fallback !== undefined) return fallback;
  return {
    ok: false,
    detached: true,
    status: 'detached',
    capability: cap,
  };
}

export function callCapabilitySync(capabilityName, payload = {}, { fallback = undefined, callerOrigin = 'internal' } = {}) {
  const cap = String(capabilityName || '').trim();
  const entry = CAPABILITY_HANDLERS.get(cap);
  if (!entry || DISABLED_MODULES.has(entry.moduleId)) {
    return buildDetachedFallback(cap, payload, fallback);
  }
  if (callerOrigin === 'mcp' && entry.privileged) {
    throw new Error(`MCP_PRIVILEGED_CAPABILITY_DENIED: Capability "${cap}" is privileged and blocked from MCP bridge`);
  }
  return entry.handler(payload);
}

export async function callCapability(capabilityName, payload = {}, { fallback = undefined, callerOrigin = 'internal' } = {}) {
  const cap = String(capabilityName || '').trim();
  const entry = CAPABILITY_HANDLERS.get(cap);
  if (!entry || DISABLED_MODULES.has(entry.moduleId)) {
    return buildDetachedFallback(cap, payload, fallback);
  }
  if (callerOrigin === 'mcp' && entry.privileged) {
    throw new Error(`MCP_PRIVILEGED_CAPABILITY_DENIED: Capability "${cap}" is privileged and blocked from MCP bridge`);
  }
  return await entry.handler(payload);
}
