import { createRequire } from 'node:module';
import { collectBridgeRegistrars } from './capability-bus.mjs';

const load = createRequire(import.meta.url);
const evaluated = new Map();

function evaluateBridge(id, entrypoint) {
  let entry = evaluated.get(entrypoint);
  if (!entry) {
    // A new module URL could repeat effects from a partially evaluated entrypoint.
    try {
      let module;
      const initialized = new Set();
      const registrars = collectBridgeRegistrars(() => { module = load(entrypoint); }, initialized);
      entry = { module, registrars, initialized };
    } catch (cause) {
      entry = { failure: cause };
    }
    evaluated.set(entrypoint, entry);
  }
  if (Object.hasOwn(entry, 'failure')) {
    const cause = entry.failure;
    const error = new Error(`Bridge "${id}" evaluation failed at "${entrypoint}": ${cause?.message || cause}. To restore service, run "collab-hub module disable ${id}". Repair the entrypoint and restart the process before re-enabling it.`, { cause });
    error.code = 'BRIDGE_MODULE_EVALUATION_FAILED';
    error.retryable = false;
    throw error;
  }
  return entry;
}

export function loadBridgeModule(id, entrypoint) { return evaluateBridge(id, entrypoint).module; }

export function loadBridgeRegistrar(id, entrypoint) {
  const entry = evaluateBridge(id, entrypoint);
  if (!entry.initialized.has(id) && typeof entry.module?.registerKernelBridge === 'function') {
    // Retry failed initialization without keeping partial registrations or rerunning module evaluation.
    const fresh = collectBridgeRegistrars(add => entry.module.registerKernelBridge(add));
    for (const [name, fn] of fresh) {
      const initial = entry.initialized.has(name) ? null : entry.registrars.get(name);
      entry.registrars.set(name, initial ? add => { initial(add); return fn(add); } : fn);
      entry.initialized.add(name);
    }
    if (entry.registrars.has(id)) entry.initialized.add(id);
  }
  const registrar = entry.registrars.get(id);
  if (!registrar) throw new Error(`Missing registrar for kernel bridge "${id}"`);
  return registrar;
}
