import { APP_ROOT, APP_VERSION, DATA_DIR } from './config.mjs';
import {
  bootAllEnabledPacks, callCapabilitySync, computeModuleStatus, ensureKernelPacksBooted, isCapabilityActive,
  readModuleInventory, reconcileModuleStatus, resolveInstalledBundlePath, resolveRepoRoot, setLocalModuleOverride,
  statusFromInventory, verifyDeclaredCapabilities, verifyModulesBundle,
} from './kernel/index.mjs';
import { handleV7SwarmRoutes } from './routes-v7-swarm.mjs';

const passOrDetached = (res) => Boolean(res?.ok || res?.detached === true);

export function applyAuditedModuleOverride({
  db, repoRoot = null, appRoot = APP_ROOT, dataDir = DATA_DIR,
  moduleId = null, enabled = null, slotName = null, provider = null, actor = 'operator_http',
} = {}) {
  const effRepoRoot = repoRoot || resolveRepoRoot();
  const auditPayload = {
    db, pack_id: 'kernel', actor, action_kind: 'module_override',
    target_ref: String(moduleId || slotName || '*'),
    payload: { module_id: moduleId, enabled, slot: slotName, provider },
  };
  const disablingAudit = String(moduleId || '').trim().toLowerCase() === 'audit-ledger' && enabled === false;
  const fail = (statusCode, error, extra = null) => ({ statusCode, body: { ok: false, error, ...(extra || {}) } });

  function auditDisable() {
    let inOuterTx = false;
    try { inOuterTx = Boolean(db?.isTransaction); }
    catch (e) { return fail(500, `AUDIT_LEDGER_APPEND_FAILED: refusing to disable audit-ledger because database handle is unavailable (${e.message || e})`); }
    if (inOuterTx) return fail(409, 'AUDIT_LEDGER_OUTER_TX_UNCOMMITTED: refusing to persist audit-ledger disable inside an uncommitted outer transaction');
    if (!isCapabilityActive('audit-ledger:append')) {
      return fail(409, 'AUDIT_LEDGER_DETACHED_CANNOT_AUDIT_DISABLE: audit-ledger is inactive (e.g. env-detached); refusing to persist disable without a committed audit event');
    }
    let auditRes;
    try { auditRes = callCapabilitySync('audit-ledger:append', auditPayload); }
    catch (e) { return fail(500, `AUDIT_LEDGER_APPEND_FAILED: refusing to disable audit-ledger without committed audit event (${e.message || e})`); }
    if (!auditRes || auditRes.ok !== true || auditRes.committed !== true) {
      return fail(500, 'AUDIT_LEDGER_APPEND_FAILED: refusing to disable audit-ledger without independently committed audit event', { audit_result: auditRes || null });
    }
    return null;
  }

  try {
    return setLocalModuleOverride({ appRoot, repoRoot: effRepoRoot, moduleId, enabled, slotName, provider }, (plan) => {
      let published = false;
      let auditCommitted = false;
      let auditRefusal = null;
      if (disablingAudit && plan.prior.modules['audit-ledger'] === false && slotName === null) {
        return { statusCode: 200, body: { ok: true, already_disabled: true, status: computeModuleStatus({ repoRoot: effRepoRoot, appRoot }) } };
      }
      try {
        bootAllEnabledPacks({
          repoRoot: effRepoRoot, appRoot, db,
          overridePlan: {
            ...plan,
            publish() {
              if (disablingAudit) {
                auditRefusal = auditDisable();
                if (auditRefusal) throw new Error(auditRefusal.body.error);
                auditCommitted = true;
              }
              plan.publish();
              published = true;
            },
          },
        });
        if (!disablingAudit && db) { try { callCapabilitySync('audit-ledger:append', auditPayload); } catch (e) { void e; } }
        const status = reconcileModuleStatus({ repoRoot: effRepoRoot, appRoot, dataDir });
        if (plan.result.durability_warning) return { statusCode: 500, body: { ...plan.result, ok: false, applied: true, error: plan.result.durability_warning, status } };
        return { statusCode: 200, body: { ...plan.result, status } };
      } catch (err) {
        return auditRefusal || fail(500, String(err.message || err), { applied: published, audit_committed: auditCommitted });
      }
    });
  } catch (err) { return fail(400, String(err.message || err)); }
}

export async function handleV7Routes(req, res, url, db, { readBoundedJson, sendJson }) {
  const { pathname } = url;
  if (!pathname.startsWith('/api/v7/')) return false;
  const repoRoot = resolveRepoRoot();

  if (req.method === 'POST' && pathname === '/api/v7/modules/override') {
    const body = await readBoundedJson(req);
    if (String(body.module_id || '').trim().toLowerCase() === 'audit-ledger' && body.enabled === false) ensureKernelPacksBooted({ db, appRoot: APP_ROOT });
    const result = applyAuditedModuleOverride({
      db, repoRoot, appRoot: APP_ROOT, dataDir: DATA_DIR,
      moduleId: body.module_id ?? null, enabled: body.enabled ?? null, slotName: body.slot ?? null, provider: body.provider ?? null, actor: 'operator_http',
    });
    sendJson(res, result.statusCode, result.body);
    return true;
  }

  ensureKernelPacksBooted({ db, appRoot: APP_ROOT });
  if (await handleV7SwarmRoutes(req, res, url, db, { readBoundedJson, sendJson })) return true;
  if (req.method === 'GET' && pathname === '/api/v7/modules') {
    const inventory = readModuleInventory({ repoRoot, appRoot: APP_ROOT });
    const { registry: reg, modules, slots } = inventory;
    const status = statusFromInventory(inventory, repoRoot);
    sendJson(res, 200, {
      version: APP_VERSION, spec_generation: reg.generation, spec_sha256: reg._spec_sha256, modules, slots,
      status_summary: { ready_count: status.ready_count, detached_count: status.detached_count, degraded_count: status.degraded_count, status_sha256: status.status_sha256 },
    });
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/v7/modules/verify') {
    const bundle = verifyModulesBundle({ repoRoot, appRoot: APP_ROOT, bundlePath: resolveInstalledBundlePath(DATA_DIR) });
    const capabilities = verifyDeclaredCapabilities({ repoRoot, appRoot: APP_ROOT });
    const fitness = callCapabilitySync('review-lens:check-fitness', { repo_root: repoRoot });
    const sim = callCapabilitySync('doctor-dst:run-sim', { seed: 20261202, steps: 20 });
    const detached_packs = [fitness?.detached ? 'review-lens' : null, sim?.detached ? 'doctor-dst' : null].filter(Boolean);
    sendJson(res, 200, { ok: Boolean(bundle.ok && capabilities.ok && passOrDetached(fitness) && passOrDetached(sim)), detached_packs, declared_capabilities: capabilities, bundle, fitness, dst_simulation: sim });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/v7/review/slice') {
    const body = await readBoundedJson(req);
    sendJson(res, 200, callCapabilitySync('review-lens:slice-diff', { unified_diff: String(body.unified_diff || body.diff || '') }));
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/v7/audit/verify') { sendJson(res, 200, callCapabilitySync('audit-ledger:verify', { db })); return true; }
  if (req.method === 'GET' && pathname === '/api/v7/perf/roi') { sendJson(res, 200, callCapabilitySync('perf-optimizer:token-roi', { db, action: 'summary' })); return true; }
  return false;
}
