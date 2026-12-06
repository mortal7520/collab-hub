import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getFlag } from './cli-args.mjs';
import { APP_ROOT, APP_VERSION, DATA_DIR, DB_PATH } from './config.mjs';
import { openHubDb, openHubDbReadOnly } from './db.mjs';
import { analyzeArchitectureHealth } from './dual-graph.mjs';
import {
  acquireExclusiveLock, bootAllEnabledPacks, callCapabilitySync, getEffectiveDbAllowedRoots,
  isSqliteMemoryTarget, loadModuleRegistry, normalizeCrossOsPath, packModulesBundle,
  readModuleInventory, reconcileModuleStatus, releaseOwnedLock, resolveInstalledBundlePath,
  resolveModuleStates, resolveRepoRoot, verifyDeclaredCapabilities, verifyModulesBundle,
  writeJsonAtomicDurable,
} from './kernel/index.mjs';
import { isPlainObject } from './kernel/util.mjs';
import { applyAuditedModuleOverride } from './routes-v7.mjs';

const passOrDetached = (res) => Boolean(res?.ok || res?.detached === true);
const orDetached = (res, pick = (x) => x) => (res?.detached ? { status: 'detached', skipped: true } : pick(res));
const printJson = (obj) => console.log(JSON.stringify(obj, null, 2));

function backupAndWriteAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    if (fs.readFileSync(targetPath, 'utf8') === content) return { path: targetPath, changed: false };
    fs.copyFileSync(targetPath, `${targetPath}.bak`);
  }
  const tmp = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
  return { path: targetPath, changed: true };
}

function withDb(dbTarget, fn, readOnly = false) {
  const db = readOnly && !isSqliteMemoryTarget(dbTarget) ? openHubDbReadOnly(dbTarget) : openHubDb(dbTarget);
  if (!db) return null;
  try { return fn(db); } finally { db.close(); }
}

function readExistingLocalConfig(cfgPath) {
  if (!fs.existsSync(cfgPath)) return {};
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (err) { throw new Error(`LOCAL_CONFIG_UNREADABLE: refusing to overwrite corrupt "${cfgPath}" (${err.message})`); }
  if (!isPlainObject(parsed)) throw new Error(`LOCAL_CONFIG_UNREADABLE: "${cfgPath}" must contain a JSON object`);
  if (parsed.extraAllowedRoots !== undefined && (!Array.isArray(parsed.extraAllowedRoots) || parsed.extraAllowedRoots.some((x) => typeof x !== 'string' || !x.trim()))) {
    throw new Error(`LOCAL_CONFIG_UNREADABLE: "${cfgPath}".extraAllowedRoots must be an array of non-empty strings`);
  }
  return parsed;
}

export async function runModuleCli(rawArgs = []) {
  const repoRoot = resolveRepoRoot();
  const rawEnvAppRoot = process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME;
  const effAppRoot = rawEnvAppRoot ? path.resolve(normalizeCrossOsPath(rawEnvAppRoot)) : APP_ROOT;
  const effDataDir = rawEnvAppRoot ? path.join(effAppRoot, 'data') : DATA_DIR;
  const sub = String(rawArgs[0] || 'list').trim().toLowerCase();
  const boot = (db) => bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, ...(db ? { db } : {}) });

  const handlers = {
    list() {
      const { registry: reg, modules, slots } = readModuleInventory({ repoRoot, appRoot: effAppRoot });
      printJson({
        version: APP_VERSION, spec_generation: reg.generation, spec_sha256: reg._spec_sha256,
        module_count: modules.length, slot_count: Object.keys(slots).length,
        modules: modules.map((m) => ({ id: m.id, category: m.category, enabled: m.effective_enabled, override_source: m.override_source, license: m.upstream.license })), slots,
      });
    },
    status: () => printJson(reconcileModuleStatus({ repoRoot, appRoot: effAppRoot, dataDir: effDataDir })),
    'allow-root'() {
      if (!rawArgs[1]) throw new Error('Usage: collab-hub module allow-root <abs-dir>');
      const resolvedRoot = path.resolve(rawArgs[1]);
      if (resolvedRoot === path.parse(resolvedRoot).root) throw new Error(`Refusing to add filesystem root "${resolvedRoot}" to extraAllowedRoots`);
      if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) throw new Error(`Directory does not exist: ${resolvedRoot}`);
      const canonicalRoot = (fs.realpathSync.native || fs.realpathSync)(resolvedRoot);
      if (canonicalRoot === path.parse(canonicalRoot).root) throw new Error(`Refusing to add canonical filesystem root "${canonicalRoot}" to extraAllowedRoots`);
      const cfgPath = path.join(effAppRoot, 'local', 'config.json');
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      const lockPath = `${cfgPath}.lock`;
      const token = acquireExclusiveLock(lockPath, 2000);
      try {
        const cur = readExistingLocalConfig(cfgPath);
        const merged = [...new Set([...(cur.extraAllowedRoots || []), canonicalRoot])];
        writeJsonAtomicDurable(cfgPath, { ...cur, extraAllowedRoots: merged });
        printJson({ ok: true, config_path: cfgPath, extraAllowedRoots: merged });
      } finally { releaseOwnedLock(lockPath, token); }
    },
    'pack-bundle'() {
      const outPath = getFlag(rawArgs, '--out', path.join(effDataDir, 'bundles', 'packs.chpack.json'));
      try {
        const packed = packModulesBundle({ repoRoot, outPath });
        const verified = verifyModulesBundle({ repoRoot, appRoot: effAppRoot, bundlePath: outPath });
        printJson({ ...packed, ok: verified.ok, bundle_verified: verified.bundle_verified, verified });
        if (!verified.ok) process.exitCode = 1;
      } catch (err) { printJson({ ok: false, bundle_verified: false, error: err.message }); process.exitCode = 1; }
    },
    'sync-clients'() {
      const confirm = rawArgs.includes('--confirm');
      withDb(':memory:', (db) => {
        boot(db);
        const compiled = callCapabilitySync('repo-contracts:compile-client-rules', { app_version: APP_VERSION, active_modules: resolveModuleStates({ repoRoot, appRoot: effAppRoot }).filter((m) => m.effective_enabled) });
        if (compiled?.detached) return printJson({ ok: false, detached: true, module: 'repo-contracts', mode: confirm ? 'applied' : 'dry_run', skipped: true, reason: compiled.reason || 'repo-contracts pack is detached' });
        const pluginRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'collab-hub-default');
        const targets = [
          { path: path.join(pluginRoot, 'plugin.json'), content: compiled.plugin_json },
          { path: path.join(pluginRoot, 'rules', 'AGENTS.md'), content: compiled.agents_rule_md },
          { path: path.join(pluginRoot, 'skills', 'collab-hub-orchestrator', 'SKILL.md'), content: compiled.skill_md },
        ];
        if (!confirm) return printJson({ ok: true, mode: 'dry_run', version: APP_VERSION, dialect_sha256: compiled.dialect_sha256, targets: targets.map((t) => t.path) });
        printJson({ ok: true, mode: 'applied', version: APP_VERSION, writes: targets.map((t) => backupAndWriteAtomic(t.path, t.content)) });
      });
    },
    verify() {
      const targetMod = rawArgs[1] && !rawArgs[1].startsWith('--') ? rawArgs[1].trim().toLowerCase() : null;
      withDb(':memory:', (db) => {
        const booted = boot(db);
        const bundleCheck = verifyModulesBundle({ repoRoot, appRoot: effAppRoot, bundlePath: resolveInstalledBundlePath(effDataDir) });
        const capabilityCheck = verifyDeclaredCapabilities({ repoRoot, appRoot: effAppRoot });
        const fitness = callCapabilitySync('review-lens:check-fitness', { repo_root: repoRoot });
        const arch = analyzeArchitectureHealth(null, { projectDir: repoRoot, workspaceRoot: path.dirname(repoRoot), persistScan: false });
        const sqlCheck = callCapabilitySync('doctor-dst:verify-sql', {
          db, queries: [
            { id: 'v4_collisions', sql: 'SELECT c.claim_id, r.room_dir FROM room_claims c LEFT JOIN collab_rooms r ON r.room_id = c.room_id WHERE c.status = ?' },
            { id: 'v5_steering', sql: 'SELECT task_id, COUNT(*) AS cnt FROM task_steering WHERE status = ? GROUP BY task_id' },
            { id: 'v6_pause', sql: 'SELECT value_json FROM v6_governance_state WHERE key = ?' },
          ],
        });
        const simCheck = callCapabilitySync('doctor-dst:run-sim', { seed: 20261202, steps: 20 });
        const reg = targetMod ? loadModuleRegistry({ repoRoot }) : null;
        const singleValid = !targetMod || reg.modules.some((m) => m.id === targetMod) || Object.hasOwn(reg.kernel_bridges || {}, targetMod);
        const ok = Boolean(singleValid && bundleCheck.ok && capabilityCheck.ok && passOrDetached(fitness) && arch.circular_count === 0 && passOrDetached(sqlCheck) && passOrDetached(simCheck));
        printJson({
          ok, version: APP_VERSION, target_module: targetMod || 'all', detached_packs: booted.detached, circular_count: arch.circular_count,
          declared_capabilities: capabilityCheck, bundle_check: bundleCheck, fitness: orDetached(fitness),
          sql_check: orDetached(sqlCheck, (s) => ({ ok: s.ok, authorizer_supported: s.authorizer_supported, checked_count: s.checked_count, errors: s.errors })),
          dst_simulation: orDetached(simCheck, (s) => ({ ok: s.ok, state_sha256: s.state_sha256 })),
        });
        if (!ok) process.exitCode = 1;
      });
    },
    'review-lens'() {
      boot();
      const diffPath = getFlag(rawArgs, '--diff', null);
      const diffText = diffPath ? fs.readFileSync(path.resolve(diffPath), 'utf8')
        : execFileSync('git', ['--no-optional-locks', 'diff', getFlag(rawArgs, '--base', 'HEAD')], { cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      printJson(callCapabilitySync('review-lens:slice-diff', { unified_diff: diffText }));
    },
    'canary-upgrade'() {
      const snapPath = getFlag(rawArgs, '--snapshot', path.join(effDataDir, 'backups', `canary-${Date.now()}.db`));
      withDb(getFlag(rawArgs, '--db', DB_PATH), (db) => {
        boot(db);
        const res = callCapabilitySync('canary-upgrader:shadow-canary', {
          source_db: db, snapshot_path: snapPath, migrations: [], overwrite: rawArgs.includes('--overwrite'),
          allowed_roots: getEffectiveDbAllowedRoots({ appRoot: effAppRoot, dataDir: effDataDir, repoRoot }),
        });
        printJson(res);
        if (!passOrDetached(res)) process.exitCode = 1;
      });
    },
  };

  if (sub === 'enable' || sub === 'disable' || sub === 'swap') {
    const swapping = sub === 'swap';
    const modId = swapping ? null : rawArgs[1];
    if (swapping ? (!rawArgs[1] || !rawArgs[2]) : !modId) throw new Error(swapping ? 'Usage: collab-hub module swap <slot> <provider>' : `Usage: collab-hub module ${sub} <module-id>`);
    const rawEnvDb = String(process.env.COLLAB_HUB_DB_PATH || '').trim();
    const effDbPath = rawEnvDb
      ? (rawEnvDb.startsWith('file:') || isSqliteMemoryTarget(rawEnvDb) ? rawEnvDb : path.resolve(normalizeCrossOsPath(rawEnvDb)))
      : (rawEnvAppRoot ? path.join(effDataDir, 'hub.db') : DB_PATH);
    return withDb(effDbPath, (db) => {
      if (sub === 'disable' && String(modId).trim().toLowerCase() === 'audit-ledger') boot(db);
      const res = applyAuditedModuleOverride({ db, repoRoot, appRoot: effAppRoot, dataDir: effDataDir, moduleId: modId, enabled: swapping ? null : sub === 'enable', slotName: swapping ? rawArgs[1] : null, provider: swapping ? rawArgs[2] : null, actor: 'operator_cli' });
      if (res.statusCode !== 200) {
        const msg = res.body?.error || `Failed to ${sub} module "${modId}" (status=${res.statusCode})`;
        throw new Error(res.body?.applied ? `Override applied; follow-up failed: ${msg}` : msg);
      }
      const st = res.body.status;
      printJson(swapping ? { ...res.body, resolved: st.slots[rawArgs[1]] } : { ...res.body, ready_count: st?.ready_count, detached_count: st?.detached_count });
    });
  }
  if (sub === 'audit-verify' || sub === 'roi') {
    const dbFile = getFlag(rawArgs, '--db', DB_PATH);
    if (!withDb(dbFile, (db) => {
      boot(db);
      const res = sub === 'audit-verify' ? callCapabilitySync('audit-ledger:verify', { db }) : callCapabilitySync('perf-optimizer:token-roi', { db, action: 'summary' });
      printJson(res);
      if (sub === 'audit-verify' && !passOrDetached(res)) process.exitCode = 1;
      return true;
    }, true)) { printJson({ ok: false, error: 'DB_NOT_FOUND', db_path: dbFile }); process.exitCode = 1; }
    return;
  }
  if (Object.hasOwn(handlers, sub)) return handlers[sub]();
  throw new Error(`Unsupported module command "${sub}". Use: list | status | verify | enable | disable | swap | allow-root | pack-bundle | sync-clients | review-lens | audit-verify | canary-upgrade | roi`);
}
