import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_ROOT, APP_VERSION, DATA_DIR, DB_PATH } from './config.mjs';
import { openHubDb, openHubDbReadOnly } from './db.mjs';
import { analyzeArchitectureHealth } from './dual-graph.mjs';
import { applyAuditedModuleOverride } from './routes-v7.mjs';
import {
  acquireExclusiveLock,
  bootAllEnabledPacks,
  callCapabilitySync,
  getEffectiveDbAllowedRoots,
  isSqliteMemoryTarget,
  loadModuleRegistry,
  normalizeCrossOsPath,
  packModulesBundle,
  reconcileModuleStatus,
  releaseOwnedLock,
  resolveInstalledBundlePath,
  resolveModuleStates,
  readModuleInventory,
  resolveRepoRoot,
  verifyDeclaredCapabilities,
  verifyModulesBundle,
  writeJsonAtomicDurable,
} from './kernel/index.mjs';

function getFlag(args, name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const pref = `${name}=`;
  const hit = args.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : fallback;
}

function passOrDetached(res) {
  return Boolean(res?.ok || res?.detached === true);
}

function backupAndWriteAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    const prev = fs.readFileSync(targetPath, 'utf8');
    if (prev === content) return { path: targetPath, changed: false };
    fs.copyFileSync(targetPath, `${targetPath}.bak`);
  }
  const tmp = `${targetPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
  return { path: targetPath, changed: true };
}

export async function runModuleCli(rawArgs = []) {
  const repoRoot = resolveRepoRoot();
  const rawEnvAppRoot = process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME;
  const effAppRoot = rawEnvAppRoot ? path.resolve(normalizeCrossOsPath(rawEnvAppRoot)) : APP_ROOT;
  const effDataDir = rawEnvAppRoot ? path.join(effAppRoot, 'data') : DATA_DIR;
  const sub = String(rawArgs[0] || 'list').trim().toLowerCase();

  if (sub === 'list') {
    const { registry: reg, modules, slots } = readModuleInventory({ repoRoot, appRoot: effAppRoot });
    console.log(JSON.stringify({
      version: APP_VERSION,
      spec_generation: reg.generation,
      spec_sha256: reg._spec_sha256,
      module_count: modules.length,
      slot_count: Object.keys(slots).length,
      modules: modules.map((m) => ({
        id: m.id,
        category: m.category,
        enabled: m.effective_enabled,
        override_source: m.override_source,
        license: m.upstream.license,
      })),
      slots,
    }, null, 2));
    return;
  }

  if (sub === 'status') {
    const report = reconcileModuleStatus({ repoRoot, appRoot: effAppRoot, dataDir: effDataDir });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (sub === 'enable' || sub === 'disable' || sub === 'swap') {
    const swapping = sub === 'swap';
    const modId = swapping ? null : rawArgs[1];
    if (swapping && (!rawArgs[1] || !rawArgs[2])) throw new Error('Usage: collab-hub module swap <slot> <provider>');
    if (!swapping && !modId) throw new Error(`Usage: collab-hub module ${sub} <module-id>`);
    const rawEnvDbPath = String(process.env.COLLAB_HUB_DB_PATH || '').trim();
    const effDbPath = rawEnvDbPath
      ? (rawEnvDbPath.startsWith('file:') || isSqliteMemoryTarget(rawEnvDbPath) ? rawEnvDbPath : path.resolve(normalizeCrossOsPath(rawEnvDbPath)))
      : (rawEnvAppRoot ? path.join(effDataDir, 'hub.db') : DB_PATH);
    const db = openHubDb(effDbPath);
    try {
      if (sub === 'disable' && String(modId).trim().toLowerCase() === 'audit-ledger') bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, db });
      const result = applyAuditedModuleOverride({
        db,
        repoRoot,
        appRoot: effAppRoot,
        dataDir: effDataDir,
        moduleId: modId,
        enabled: swapping ? null : sub === 'enable',
        slotName: swapping ? rawArgs[1] : null,
        provider: swapping ? rawArgs[2] : null,
        actor: 'operator_cli',
      });
      if (result.statusCode !== 200) {
        const message = result.body?.error || `Failed to ${sub} module "${modId}" (status=${result.statusCode})`;
        throw new Error(result.body?.applied ? `Override applied; follow-up failed: ${message}` : message);
      }
      const st = result.body.status;
      const output = swapping ? { ...result.body, resolved: st.slots[rawArgs[1]] }
        : { ...result.body, ready_count: st?.ready_count, detached_count: st?.detached_count };
      console.log(JSON.stringify(output, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (sub === 'allow-root') {
    const extraRoot = rawArgs[1];
    if (!extraRoot) throw new Error('Usage: collab-hub module allow-root <abs-dir>');
    const resolvedRoot = path.resolve(extraRoot);
    const parsedPath = path.parse(resolvedRoot);
    if (resolvedRoot === parsedPath.root) {
      throw new Error(`Refusing to add filesystem root "${resolvedRoot}" to extraAllowedRoots`);
    }
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      throw new Error(`Directory does not exist: ${resolvedRoot}`);
    }
    const canonicalRoot = (fs.realpathSync.native || fs.realpathSync)(resolvedRoot);
    if (canonicalRoot === path.parse(canonicalRoot).root) {
      throw new Error(`Refusing to add canonical filesystem root "${canonicalRoot}" to extraAllowedRoots`);
    }
    const cfgPath = path.join(effAppRoot, 'local', 'config.json');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const cfgLockPath = `${cfgPath}.lock`;
    const cfgToken = acquireExclusiveLock(cfgLockPath, 2000);
    try {
      let cur = {};
      if (fs.existsSync(cfgPath)) {
        let parsedCfg;
        try { parsedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (parseErr) {
          throw new Error(`LOCAL_CONFIG_UNREADABLE: refusing to overwrite corrupt "${cfgPath}" (${parseErr.message})`);
        }
        if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) {
          throw new Error(`LOCAL_CONFIG_UNREADABLE: "${cfgPath}" must contain a JSON object`);
        }
        if (parsedCfg.extraAllowedRoots !== undefined) {
          if (!Array.isArray(parsedCfg.extraAllowedRoots)) {
            throw new Error(`LOCAL_CONFIG_UNREADABLE: "${cfgPath}".extraAllowedRoots must be an array`);
          }
          for (const item of parsedCfg.extraAllowedRoots) {
            if (typeof item !== 'string' || !item.trim()) {
              throw new Error(`LOCAL_CONFIG_UNREADABLE: "${cfgPath}".extraAllowedRoots entries must be non-empty strings`);
            }
          }
        }
        cur = parsedCfg;
      }
      const existing = Array.isArray(cur.extraAllowedRoots) ? cur.extraAllowedRoots : [];
      const merged = [...new Set([...existing, canonicalRoot])];
      const next = { ...cur, extraAllowedRoots: merged };
      writeJsonAtomicDurable(cfgPath, next);
      console.log(JSON.stringify({ ok: true, config_path: cfgPath, extraAllowedRoots: merged }, null, 2));
    } finally {
      releaseOwnedLock(cfgLockPath, cfgToken);
    }
    return;
  }

  if (sub === 'pack-bundle') {
    const outPath = getFlag(rawArgs, '--out', path.join(effDataDir, 'bundles', 'packs.chpack.json'));
    try {
      const packed = packModulesBundle({ repoRoot, outPath });
      const verified = verifyModulesBundle({ repoRoot, appRoot: effAppRoot, bundlePath: outPath });
      console.log(JSON.stringify({ ...packed, ok: verified.ok, bundle_verified: verified.bundle_verified, verified }, null, 2));
      if (!verified.ok) process.exitCode = 1;
    } catch (err) {
      console.log(JSON.stringify({ ok: false, bundle_verified: false, error: err.message }, null, 2));
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'sync-clients') {
    const confirm = rawArgs.includes('--confirm');
    const db = openHubDb(':memory:');
    try {
      bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, db });
      const activeMods = resolveModuleStates({ repoRoot, appRoot: effAppRoot }).filter((m) => m.effective_enabled);
      const compiled = callCapabilitySync('repo-contracts:compile-client-rules', {
        app_version: APP_VERSION,
        active_modules: activeMods,
      });
      if (compiled?.detached) {
        console.log(JSON.stringify({
          ok: false,
          detached: true,
          module: 'repo-contracts',
          mode: confirm ? 'applied' : 'dry_run',
          skipped: true,
          reason: compiled.reason || 'repo-contracts pack is detached',
        }, null, 2));
        return;
      }
      const pluginRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'collab-hub-default');
      const targets = [
        { path: path.join(pluginRoot, 'plugin.json'), content: compiled.plugin_json },
        { path: path.join(pluginRoot, 'rules', 'AGENTS.md'), content: compiled.agents_rule_md },
        { path: path.join(pluginRoot, 'skills', 'collab-hub-orchestrator', 'SKILL.md'), content: compiled.skill_md },
      ];
      if (!confirm) {
        console.log(JSON.stringify({
          ok: true,
          mode: 'dry_run',
          version: APP_VERSION,
          dialect_sha256: compiled.dialect_sha256,
          targets: targets.map((t) => t.path),
        }, null, 2));
        return;
      }
      const writes = targets.map((t) => backupAndWriteAtomic(t.path, t.content));
      console.log(JSON.stringify({ ok: true, mode: 'applied', version: APP_VERSION, writes }, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (sub === 'verify') {
    const targetMod = rawArgs[1] && !rawArgs[1].startsWith('--') ? rawArgs[1].trim().toLowerCase() : null;
    const db = openHubDb(':memory:');
    try {
      const boot = bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, db });
      const bundleCheck = verifyModulesBundle({
        repoRoot,
        appRoot: effAppRoot,
        bundlePath: resolveInstalledBundlePath(effDataDir),
      });
      const capabilityCheck = verifyDeclaredCapabilities({ repoRoot, appRoot: effAppRoot });
      const fitness = callCapabilitySync('review-lens:check-fitness', { repo_root: repoRoot });
      const arch = analyzeArchitectureHealth(null, {
        projectDir: repoRoot,
        workspaceRoot: path.dirname(repoRoot),
        persistScan: false,
      });
      const sqlCheck = callCapabilitySync('doctor-dst:verify-sql', {
        db,
        queries: [
          { id: 'v4_collisions', sql: 'SELECT c.claim_id, r.room_dir FROM room_claims c LEFT JOIN collab_rooms r ON r.room_id = c.room_id WHERE c.status = ?' },
          { id: 'v5_steering', sql: 'SELECT task_id, COUNT(*) AS cnt FROM task_steering WHERE status = ? GROUP BY task_id' },
          { id: 'v6_pause', sql: 'SELECT value_json FROM v6_governance_state WHERE key = ?' },
        ],
      });
      const simCheck = callCapabilitySync('doctor-dst:run-sim', { seed: 20261202, steps: 20 });

      let singleModuleValid = true;
      if (targetMod) {
        const reg = loadModuleRegistry({ repoRoot });
        singleModuleValid = reg.modules.some((m) => m.id === targetMod)
          || Object.prototype.hasOwnProperty.call(reg.kernel_bridges || {}, targetMod);
      }

      const ok = Boolean(
        singleModuleValid
        && bundleCheck.ok
        && capabilityCheck.ok
        && passOrDetached(fitness)
        && arch.circular_count === 0
        && passOrDetached(sqlCheck)
        && passOrDetached(simCheck),
      );
      const out = {
        ok,
        version: APP_VERSION,
        target_module: targetMod || 'all',
        detached_packs: boot.detached,
        circular_count: arch.circular_count,
        declared_capabilities: capabilityCheck,
        bundle_check: bundleCheck,
        fitness: fitness?.detached ? { status: 'detached', skipped: true } : fitness,
        sql_check: sqlCheck?.detached
          ? { status: 'detached', skipped: true }
          : {
            ok: sqlCheck.ok,
            authorizer_supported: sqlCheck.authorizer_supported,
            checked_count: sqlCheck.checked_count,
            errors: sqlCheck.errors,
          },
        dst_simulation: simCheck?.detached
          ? { status: 'detached', skipped: true }
          : { ok: simCheck.ok, state_sha256: simCheck.state_sha256 },
      };
      console.log(JSON.stringify(out, null, 2));
      if (!ok) process.exitCode = 1;
    } finally {
      db.close();
    }
    return;
  }

  if (sub === 'review-lens') {
    bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot });
    const diffPath = getFlag(rawArgs, '--diff', null);
    let diffText = '';
    if (diffPath) {
      diffText = fs.readFileSync(path.resolve(diffPath), 'utf8');
    } else {
      const ref = getFlag(rawArgs, '--base', 'HEAD');
      diffText = execFileSync('git', ['--no-optional-locks', 'diff', ref], {
        cwd: repoRoot, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      });
    }
    const res = callCapabilitySync('review-lens:slice-diff', { unified_diff: diffText });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'audit-verify') {
    const dbFile = getFlag(rawArgs, '--db', DB_PATH);
    const db = isSqliteMemoryTarget(dbFile) ? openHubDb(dbFile) : openHubDbReadOnly(dbFile);
    if (!db) {
      console.log(JSON.stringify({ ok: false, error: 'DB_NOT_FOUND', db_path: dbFile }, null, 2));
      process.exitCode = 1;
      return;
    }
    try {
      bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, db });
      const res = callCapabilitySync('audit-ledger:verify', { db });
      console.log(JSON.stringify(res, null, 2));
      if (!passOrDetached(res)) process.exitCode = 1;
    } finally {
      db.close();
    }
    return;
  }

  if (sub === 'canary-upgrade') {
    const dbFile = getFlag(rawArgs, '--db', DB_PATH);
    const snapPath = getFlag(rawArgs, '--snapshot', path.join(effDataDir, 'backups', `canary-${Date.now()}.db`));
    const db = openHubDb(dbFile);
    try {
      bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, db });
      const res = callCapabilitySync('canary-upgrader:shadow-canary', {
        source_db: db,
        snapshot_path: snapPath,
        migrations: [],
        overwrite: rawArgs.includes('--overwrite'),
        allowed_roots: getEffectiveDbAllowedRoots({ appRoot: effAppRoot, dataDir: effDataDir, repoRoot }),
      });
      console.log(JSON.stringify(res, null, 2));
      if (!passOrDetached(res)) process.exitCode = 1;
    } finally {
      db.close();
    }
    return;
  }

  if (sub === 'roi') {
    const dbFile = getFlag(rawArgs, '--db', DB_PATH);
    const db = isSqliteMemoryTarget(dbFile) ? openHubDb(dbFile) : openHubDbReadOnly(dbFile);
    if (!db) {
      console.log(JSON.stringify({ ok: false, error: 'DB_NOT_FOUND', db_path: dbFile }, null, 2));
      process.exitCode = 1;
      return;
    }
    try {
      bootAllEnabledPacks({ repoRoot, appRoot: effAppRoot, db });
      const res = callCapabilitySync('perf-optimizer:token-roi', { db, action: 'summary' });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  throw new Error(`Unsupported module command "${sub}". Use: list | status | verify | enable | disable | swap | allow-root | pack-bundle | sync-clients | review-lens | audit-verify | canary-upgrade | roi`);
}
