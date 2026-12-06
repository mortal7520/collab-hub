/**
 * CollabHub v9.0 — Idempotent Workspace Hydration & Default Safety Bootstrap (`src/bootstrap.mjs`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { listExecutionBrakes, saveExecutionBrake } from './approval-gates.mjs';
import { WORKSPACE_ROOT } from './config.mjs';
import { listWorkspaceProjects } from './doctor.mjs';
import { rankAssetsPageRank, scanProjectAssets } from './dual-graph.mjs';
import { clampInt, nowIso } from './kernel/util.mjs';
import { listMemoryNotes, writeMemoryNote } from './memory.mjs';
import { ensureRecipesTable, listRecipes } from './recipes.mjs';
import { listTriggers, saveTrigger } from './triggers.mjs';

const CODE_PROJECT_MARKERS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'src'];
const hasMarker = (dir, m) => { try { return fs.existsSync(path.join(dir, m)); } catch { return false; } };
const looksLikeCodeProject = (dirPath) => CODE_PROJECT_MARKERS.some((m) => hasMarker(dirPath, m));

const DEFAULT_BRAKES = [
  { brakeId: 'brk-sensitive-secrets', name: 'Protect Secret Env Files', kind: 'scope_deny', scopeProject: '*', targetPattern: '**/.env*', actionTypes: ['task_dispatch', 'inbox_promote'], riskLevel: 'high', effect: 'deny', reason: 'Protect secret env files from unattended mutations' },
  { brakeId: 'brk-stuck-guard', name: 'Stuck Failure Loop Guard', kind: 'stuck_brake', scopeProject: '*', targetPattern: '*', actionTypes: ['task_dispatch'], riskLevel: 'high', threshold: 3, effect: 'require_approval', reason: 'Pause before repeating a stuck failure loop 3+ times' },
  { brakeId: 'brk-fanout-guard', name: 'Batch Fan-Out Guardrail', kind: 'fanout_brake', scopeProject: '*', targetPattern: '*', actionTypes: ['task_dispatch'], riskLevel: 'medium', threshold: 12, effect: 'require_approval', reason: 'Require operator confirmation above 12 concurrent tasks in one batch' },
];

const DEFAULT_TRIGGERS = [
  { triggerId: 'trg-stuck-scan', name: 'Stuck Loop Radar Scan', kind: 'interval', action: 'stuck_loop_scan', intervalSec: 1800 },
  { triggerId: 'trg-evolve-analyze', name: 'Self-Evolution Telemetry Analysis', kind: 'interval', action: 'evolve_analyze', intervalSec: 3600 },
  { triggerId: 'trg-hot-backup', name: 'Automatic Hot SQLite Backup', kind: 'interval', action: 'hot_backup', intervalSec: 21600 },
];

export function bootstrapWorkspace(db, {
  workspaceRoot = WORKSPACE_ROOT, projectDirs = null, maxRepos = 6, maxFilesPerRepo = 120,
  installDefaultBrakes = true, installDefaultTriggers = true, seedProjectMemory = true, memoryDir = null,
} = {}) {
  ensureRecipesTable(db);
  const recipesTotal = listRecipes(db).length;
  const candidates = Array.isArray(projectDirs) && projectDirs.length > 0
    ? projectDirs.map((d) => String(d || '').trim()).filter(Boolean).map((d) => ({ name: path.basename(d) || 'workspace', path: path.resolve(d), is_git: hasMarker(d, '.git') }))
    : listWorkspaceProjects(workspaceRoot).filter((p) => p.is_git || looksLikeCodeProject(p.path));

  const projectReports = [];
  let totalAssetsScanned = 0;
  let totalEdgesScanned = 0;
  let memoriesSeeded = 0;

  for (const proj of candidates.slice(0, clampInt(maxRepos, 0, 24, 6))) {
    let assetsUpserted = 0;
    let edgesUpserted = 0;
    try {
      const scanRes = scanProjectAssets(db, { projectDir: proj.path, project: proj.name, maxFiles: maxFilesPerRepo, workspaceRoot });
      assetsUpserted = Number(scanRes?.assets_upserted || 0);
      edgesUpserted = Number(scanRes?.edges_upserted || 0);
      totalAssetsScanned += assetsUpserted;
      totalEdgesScanned += edgesUpserted;
    } catch { /* skip unreadable directories safely */ }

    if (seedProjectMemory && assetsUpserted > 0) {
      try {
        const existingNotes = listMemoryNotes(db, { project: proj.name, limit: 30 }) || [];
        if (!existingNotes.some((n) => n.slug === 'repo-map-index')) {
          const topList = (rankAssetsPageRank(db, { project: proj.name, limit: 5 })?.assets || [])
            .map((a, idx) => `${idx + 1}. \`${a.ref_path || a.name}\` (score=${a.rank_score}, in=${a.in_degree})`).join('\n');
          writeMemoryNote(db, {
            project: proj.name, slug: 'repo-map-index', title: `${proj.name} PageRank Repo Map`,
            content: topList
              ? `Auto-indexed top PageRank modules for ${proj.name} (${assetsUpserted} assets, ${edgesUpserted} edges):\n${topList}`
              : `Auto-indexed ${assetsUpserted} assets and ${edgesUpserted} edges for ${proj.name}.`,
            tags: ['bootstrap', 'repo-map'], author: 'collab-hub', ...(memoryDir ? { memoryDir } : {}),
          });
          memoriesSeeded += 1;
        }
      } catch { /* memory seeding best-effort */ }
    }
    projectReports.push({ project: proj.name, is_git: proj.is_git, scanned_assets: assetsUpserted, scanned_edges: edgesUpserted });
  }

  let brakesAdded = 0;
  if (installDefaultBrakes) {
    const seen = new Set((listExecutionBrakes(db) || []).map((b) => b.brake_id));
    for (const def of DEFAULT_BRAKES) if (!seen.has(def.brakeId)) { saveExecutionBrake(db, def); seen.add(def.brakeId); brakesAdded += 1; }
  }
  let triggersAdded = 0;
  if (installDefaultTriggers) {
    const seen = new Set((listTriggers(db) || []).map((t) => t.action));
    for (const trg of DEFAULT_TRIGGERS) if (!seen.has(trg.action)) { saveTrigger(db, trg); seen.add(trg.action); triggersAdded += 1; }
  }

  return {
    hydrated_at: nowIso(), projects_scanned: projectReports.length, total_assets_scanned: totalAssetsScanned,
    total_edges_scanned: totalEdgesScanned, recipes_total: recipesTotal,
    brakes_added: brakesAdded, triggers_added: triggersAdded, memories_seeded: memoriesSeeded, projects: projectReports,
  };
}
