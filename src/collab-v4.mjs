/**
 * CollabHub v4.0 — Deep Multi-Agent Collaboration Core (`src/collab-v4.mjs`)
 *
 * Addresses the 8 empirical multi-agent orchestration failure modes cleanly and without npm dependencies:
 * 1. Typed Handoff Contracts (anti telephone-game distortion + git diff check)
 * 2. Mid-Flight Steering Queue (steer active tasks without killing & losing context)
 * 3. Cross-Worktree Semantic Collision Detection + Resource Port/Claim telemetry
 * 4. Diff Test-Tampering Detector + P0/P1/P2 Asynchronous Review Inbox (with Infographic spec)
 * 5. Multi-Agent Causal Trace Replay & Step-Level Fork Metadata
 * 6. Memory Freshness & Cross-Client Rule Parity Audit (AGENTS.md / CLAUDE.md / GEMINI.md)
 * 7. Deferred Cooldown Auto-Resume & Smart Idle-Lane Reroute Advisor
 * 8. Parallelism Fit Diagnostics, Per-Batch Budget Circuit Breaker & MCP Schema Token Budget
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT, assertValidAgentId, assertValidTaskId } from './config.mjs';
import { getMemberStatuses, logEvent, parseTaskRow } from './db.mjs';
import { buildGlanceState } from './hud.mjs';
import { buildMcpHubSnapshot } from './mcp-hub.mjs';
import { listWorktrees } from './worktree.mjs';

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function isSafeRelativeFile(p) {
  const s = normalizeRelPath(p);
  if (!s || s.length > 260) return false;
  if (s.includes('\0') || s.includes('..') || /^[a-zA-Z]:/.test(s)) return false;
  return true;
}

function canonicalDir(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  let resolved = raw;
  try {
    if (fs.existsSync(raw)) {
      resolved = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(raw)
        : fs.realpathSync(raw);
    } else {
      resolved = path.resolve(raw);
    }
  } catch {
    resolved = path.resolve(raw);
  }
  const clean = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function matchesProjectScope(itemDir, scopeNorm) {
  if (!scopeNorm) return true;
  const normItem = canonicalDir(itemDir);
  if (!normItem) return false;
  return normItem === scopeNorm || normItem.startsWith(`${scopeNorm}/`);
}

function collectGitWorktreeState(workDir, baseRef = null) {
  const empty = { isGit: false, dirtyOk: false, diffOk: false, dirtyFiles: [], committedFiles: [], allFiles: [] };
  if (!workDir || !fs.existsSync(workDir)) return empty;
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: workDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    }).trim();
    if (inside !== 'true') return empty;
  } catch {
    return empty;
  }

  let dirtyOk = false;
  let dirtyFiles = [];
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: workDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3500,
      windowsHide: true,
    });
    dirtyOk = true;
    dirtyFiles = [...new Set(
      out
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => normalizeRelPath(line.slice(3).split(' -> ').pop()))
        .filter(isSafeRelativeFile),
    )];
  } catch { /* keep dirtyOk=false */ }

  let diffOk = false;
  let committedFiles = [];
  const cleanBase = baseRef ? String(baseRef).trim() : '';
  if (cleanBase && !cleanBase.startsWith('-')) {
    try {
      const out = execFileSync('git', ['diff', '--name-only', `${cleanBase}...HEAD`, '--'], {
        cwd: workDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3500,
        windowsHide: true,
      });
      diffOk = true;
      committedFiles = [...new Set(
        out.split(/\r?\n/).map(normalizeRelPath).filter(isSafeRelativeFile),
      )];
    } catch { /* keep diffOk=false */ }
  }

  return {
    isGit: true,
    dirtyOk,
    diffOk,
    dirtyFiles,
    committedFiles,
    allFiles: [...new Set([...dirtyFiles, ...committedFiles])],
  };
}

/* -------------------------------------------------------------------------- */
/* 1. Typed Handoff Contracts                                                 */
/* -------------------------------------------------------------------------- */

function parseContractRow(r) {
  if (!r) return null;
  return {
    contract_id: r.contract_id,
    from_task_id: r.from_task_id,
    to_task_id: r.to_task_id || null,
    batch_id: r.batch_id || null,
    schema_version: r.schema_version || '1',
    files_touched: safeJsonParse(r.files_touched_json, []),
    contract_changes: safeJsonParse(r.contract_changes_json, []),
    verification_proof: safeJsonParse(r.verification_proof_json, {}),
    open_risks: safeJsonParse(r.open_risks_json, []),
    validation_status: r.validation_status || 'valid',
    validation_errors: safeJsonParse(r.validation_errors_json, []),
    created_at: r.created_at,
  };
}

export function validateAndSaveHandoffContract(db, {
  fromTaskId,
  toTaskId = null,
  batchId = null,
  filesTouched = [],
  contractChanges = [],
  verificationProof = {},
  openRisks = [],
  verifyAgainstGitDiff = false,
  projectDir = null,
  baseRef = null,
} = {}) {
  const safeFrom = assertValidTaskId(fromTaskId, 'from_task_id');
  const safeTo = toTaskId ? assertValidTaskId(toTaskId, 'to_task_id') : null;
  const cleanFiles = (Array.isArray(filesTouched) ? filesTouched : [])
    .map(normalizeRelPath)
    .filter(Boolean);
  const cleanChanges = (Array.isArray(contractChanges) ? contractChanges : [])
    .map((c) => String(c || '').trim().slice(0, 300))
    .filter(Boolean);
  const cleanRisks = (Array.isArray(openRisks) ? openRisks : [])
    .map((r) => String(r || '').trim().slice(0, 300))
    .filter(Boolean);

  const proofObj = verificationProof && typeof verificationProof === 'object' ? verificationProof : {};
  const exitCode = proofObj.exit_code === null || proofObj.exit_code === undefined
    ? null
    : Number(proofObj.exit_code);
  const cleanProof = {
    command: proofObj.command ? String(proofObj.command).trim().slice(0, 240) : '',
    exit_code: Number.isFinite(exitCode) ? exitCode : null,
    summary: proofObj.summary ? String(proofObj.summary).trim().slice(0, 320) : '',
  };

  const errors = [];
  for (const f of cleanFiles) {
    if (!isSafeRelativeFile(f)) errors.push(`unsafe_file_path:${f}`);
  }
  if (!cleanProof.command || cleanProof.exit_code === null) {
    errors.push('missing_verification_proof: command and numeric exit_code required');
  } else if (cleanProof.exit_code !== 0 && cleanRisks.length === 0) {
    errors.push('nonzero_exit_requires_open_risks');
  }

  if (verifyAgainstGitDiff && projectDir && cleanFiles.length > 0) {
    let effectiveBaseRef = baseRef;
    let effectiveDir = projectDir;
    if (db) {
      try {
        const wt = db.prepare('SELECT worktree_path, base_ref FROM worktrees WHERE task_id = ?').get(safeFrom);
        if (wt?.base_ref && !effectiveBaseRef) effectiveBaseRef = wt.base_ref;
        if (!projectDir && wt?.worktree_path && fs.existsSync(wt.worktree_path)) effectiveDir = wt.worktree_path;
      } catch { /* ignore */ }
    }
    const gitState = collectGitWorktreeState(effectiveDir, effectiveBaseRef);
    const actualSet = new Set(gitState.allFiles);
    const missingOnDisk = cleanFiles.filter((f) => {
      const abs = path.resolve(effectiveDir, f);
      return !actualSet.has(f) && !fs.existsSync(abs);
    });
    if (missingOnDisk.length > 0) {
      errors.push(`files_not_found_in_workspace:${missingOnDisk.slice(0, 4).join(',')}`);
    }
    if (!gitState.isGit) {
      errors.push('git_diff_unavailable:not_a_git_repo');
    } else if (!gitState.dirtyOk || (effectiveBaseRef && !gitState.diffOk)) {
      errors.push('git_diff_check_failed');
    } else {
      const notInDiff = cleanFiles.filter((f) => !actualSet.has(f));
      if (notInDiff.length > 0) {
        errors.push(`files_not_in_git_diff:${notInDiff.slice(0, 4).join(',')}`);
      }
    }
  }

  const status = errors.length === 0 ? 'valid' : 'rejected';
  const contractId = `hfc_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const nowIso = new Date().toISOString();

  db.prepare(`
    INSERT INTO handoff_contracts (
      contract_id, from_task_id, to_task_id, batch_id, schema_version,
      files_touched_json, contract_changes_json, verification_proof_json,
      open_risks_json, validation_status, validation_errors_json, created_at
    ) VALUES (?, ?, ?, ?, '1', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    contractId,
    safeFrom,
    safeTo,
    batchId ? String(batchId).trim().slice(0, 80) : null,
    JSON.stringify(cleanFiles),
    JSON.stringify(cleanChanges),
    JSON.stringify(cleanProof),
    JSON.stringify(cleanRisks),
    status,
    JSON.stringify(errors),
    nowIso,
  );

  logEvent(db, {
    taskId: safeFrom,
    eventType: status === 'valid' ? 'handoff.validated' : 'handoff.rejected',
    actor: 'collab-hub',
    payload: { contract_id: contractId, to_task_id: safeTo, files_count: cleanFiles.length, errors },
  });

  return parseContractRow(db.prepare('SELECT * FROM handoff_contracts WHERE contract_id = ?').get(contractId));
}

export function listHandoffContracts(db, { batchId = null, taskId = null, limit = 40 } = {}) {
  const cap = Math.max(1, Math.min(120, Number(limit) || 40));
  if (taskId) {
    const clean = assertValidTaskId(taskId, 'task_id');
    return db.prepare(`
      SELECT * FROM handoff_contracts
      WHERE from_task_id = ? OR to_task_id = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(clean, clean, cap).map(parseContractRow);
  }
  if (batchId) {
    return db.prepare(`
      SELECT * FROM handoff_contracts
      WHERE batch_id = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(String(batchId).trim(), cap).map(parseContractRow);
  }
  return db.prepare('SELECT * FROM handoff_contracts ORDER BY created_at DESC LIMIT ?').all(cap).map(parseContractRow);
}

/* -------------------------------------------------------------------------- */
/* 2. Mid-Flight Steering Queue                                               */
/* -------------------------------------------------------------------------- */

export function computeSteeringIdempotencyKey(idempotencyKey) {
  const cleanIdem = String(idempotencyKey || '').trim().slice(0, 128);
  return cleanIdem
    ? `str_idem_${createHash('sha256').update(cleanIdem).digest('hex').slice(0, 20)}`
    : null;
}

export function addSteeringNote(db, {
  taskId = null,
  roomId = null,
  actor = 'operator',
  priority = 'high',
  instruction,
  idempotencyKey = null,
} = {}) {
  const cleanTaskId = taskId ? assertValidTaskId(taskId, 'task_id') : null;
  const cleanRoomId = roomId ? String(roomId).trim().slice(0, 80) : null;
  if (!cleanTaskId && !cleanRoomId) {
    throw new Error('task_id or room_id is required for steering');
  }
  const cleanText = String(instruction || '').trim().slice(0, 1200);
  if (!cleanText) throw new Error('instruction must be a non-empty string');
  const safePriority = ['urgent', 'high', 'normal'].includes(String(priority || '').toLowerCase())
    ? String(priority).toLowerCase()
    : 'high';
  const cleanActor = String(actor || 'operator').trim().slice(0, 64) || 'operator';
  const deterministicId = computeSteeringIdempotencyKey(idempotencyKey);
  const steeringId = deterministicId || `str_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const nowIso = new Date().toISOString();

  const ins = db.prepare(`
    INSERT OR IGNORE INTO task_steering (steering_id, task_id, room_id, actor, priority, instruction, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(steeringId, cleanTaskId, cleanRoomId, cleanActor, safePriority, cleanText, nowIso);

  const row = db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(steeringId);
  if (Number(ins?.changes || 0) === 0 && row) {
    return { ...row, deduplicated: true };
  }

  logEvent(db, {
    taskId: cleanTaskId,
    eventType: 'task.steering_injected',
    actor: cleanActor,
    payload: { steering_id: steeringId, room_id: cleanRoomId, priority: safePriority, preview: cleanText.slice(0, 120) },
  });

  return row;
}

export function listSteeringNotes(db, { taskId = null, roomId = null, status = null, limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const conds = [];
  const params = [];
  if (taskId) {
    conds.push('task_id = ?');
    params.push(assertValidTaskId(taskId, 'task_id'));
  }
  if (roomId) {
    conds.push('room_id = ?');
    params.push(String(roomId).trim());
  }
  if (status) {
    conds.push('status = ?');
    params.push(String(status).trim());
  }
  const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM task_steering ${whereSql} ORDER BY created_at DESC LIMIT ?`).all(...params, cap);
}

export function acknowledgeSteeringNote(db, steeringId) {
  const cleanId = String(steeringId || '').trim();
  if (!cleanId) throw new Error('steering_id is required');
  const existing = db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(cleanId);
  if (!existing) throw new Error(`Steering note not found: ${cleanId}`);
  if (existing.status === 'pending') {
    db.prepare(`
      UPDATE task_steering
      SET status = 'acknowledged'
      WHERE steering_id = ? AND status = 'pending'
    `).run(cleanId);
    logEvent(db, {
      taskId: existing.task_id || null,
      eventType: 'task.steering_acknowledged',
      actor: 'operator',
      payload: { steering_id: cleanId },
    });
  }
  return db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(cleanId);
}

export function markSteeringNoteApplied(db, steeringId, actor = 'runner') {
  const cleanId = String(steeringId || '').trim();
  if (!cleanId) throw new Error('steering_id is required');
  const existing = db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(cleanId);
  if (!existing) throw new Error(`Steering note not found: ${cleanId}`);
  const nowIso = new Date().toISOString();
  db.prepare(`
    UPDATE task_steering
    SET status = 'applied', applied_at = COALESCE(applied_at, ?)
    WHERE steering_id = ?
  `).run(nowIso, cleanId);
  logEvent(db, {
    taskId: existing.task_id || null,
    eventType: 'task.steering_applied',
    actor: String(actor || 'runner').slice(0, 64),
    payload: { steering_id: cleanId },
  });
  return db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(cleanId);
}

/* -------------------------------------------------------------------------- */
/* 3. Cross-Worktree Semantic Collisions & Resource Lock Telemetry            */
/* -------------------------------------------------------------------------- */

function buildAssetAdjacency(db, projectName = null) {
  const pathToAssetId = new Map();
  const assetIdToPath = new Map();
  const neighbors = new Map();
  try {
    const nodes = projectName
      ? db.prepare('SELECT asset_id, ref_path, name FROM asset_nodes WHERE project = ?').all(projectName)
      : db.prepare('SELECT asset_id, ref_path, name FROM asset_nodes').all();
    for (const n of nodes) {
      const rp = normalizeRelPath(n.ref_path || n.name || '');
      if (rp) {
        pathToAssetId.set(rp.toLowerCase(), n.asset_id);
        assetIdToPath.set(n.asset_id, rp);
      }
    }
    const edges = db.prepare('SELECT from_asset_id, to_asset_id FROM asset_edges').all();
    for (const e of edges) {
      if (!neighbors.has(e.from_asset_id)) neighbors.set(e.from_asset_id, new Set());
      if (!neighbors.has(e.to_asset_id)) neighbors.set(e.to_asset_id, new Set());
      neighbors.get(e.from_asset_id).add(e.to_asset_id);
      neighbors.get(e.to_asset_id).add(e.from_asset_id);
    }
  } catch { /* graph may be uninitialized */ }
  return { pathToAssetId, assetIdToPath, neighbors };
}

export function detectWorktreeCollisions(db, { projectDir = null } = {}) {
  const allWorktrees = listWorktrees(db, { state: 'active' });
  const scopeNorm = projectDir ? canonicalDir(projectDir) : null;
  const worktrees = scopeNorm
    ? allWorktrees.filter((w) => matchesProjectScope(w.repo_dir, scopeNorm) || matchesProjectScope(w.worktree_path, scopeNorm))
    : allWorktrees;

  const activeClaims = (() => {
    try {
      const nowIso = new Date().toISOString();
      const rows = db.prepare(`
        SELECT c.claim_id, c.room_id, c.path_glob, c.owner_agent, c.task_scope, c.lease_expires_at, r.project_dir AS room_project_dir
        FROM room_claims c
        LEFT JOIN rooms r ON r.room_id = c.room_id
        WHERE c.status = 'active' AND (c.lease_expires_at IS NULL OR c.lease_expires_at > ?)
      `).all(nowIso);
      return scopeNorm
        ? rows.filter((r) => matchesProjectScope(r.room_project_dir, scopeNorm))
        : rows;
    } catch { return []; }
  })();

  const worktreeProfiles = worktrees.map((w) => {
    const gitState = collectGitWorktreeState(w.worktree_path, w.base_ref);
    return {
      task_id: w.task_id,
      member: w.member,
      repo_dir: w.repo_dir || null,
      branch_name: w.branch_name,
      worktree_path: w.worktree_path,
      isolated_port: w.isolated_port ?? null,
      verify_status: w.verify_status || null,
      touched_files: gitState.allFiles,
    };
  });

  // Group strictly by canonical repository root so unrelated repos never cross-collide
  const byRepo = new Map();
  for (const prof of worktreeProfiles) {
    const repoKey = canonicalDir(prof.repo_dir || prof.worktree_path) || '__unknown__';
    if (!byRepo.has(repoKey)) byRepo.set(repoKey, []);
    byRepo.get(repoKey).push(prof);
  }

  const collisions = [];
  for (const group of byRepo.values()) {
    if (group.length < 2) continue;
    const groupRepoDir = group[0]?.repo_dir || projectDir || null;
    const projName = groupRepoDir ? path.basename(path.resolve(groupRepoDir)) : null;
    const { pathToAssetId, assetIdToPath, neighbors } = buildAssetAdjacency(db, projName);

    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const a = group[i];
        const b = group[j];
        const aSet = new Set(a.touched_files.map((x) => x.toLowerCase()));
        const bSet = new Set(b.touched_files.map((x) => x.toLowerCase()));
        const directOverlap = a.touched_files.filter((f) => bSet.has(f.toLowerCase()));

        const semanticLinks = [];
        for (const fa of a.touched_files) {
          const aid = pathToAssetId.get(fa.toLowerCase());
          if (!aid) continue;
          const adj = neighbors.get(aid);
          if (!adj) continue;
          for (const nid of adj) {
            const nPath = assetIdToPath.get(nid);
            if (nPath && bSet.has(nPath.toLowerCase()) && !aSet.has(nPath.toLowerCase())) {
              semanticLinks.push({ file_a: fa, file_b: nPath, shared_neighbor: true });
            }
          }
        }

        if (directOverlap.length > 0 || semanticLinks.length > 0) {
          collisions.push({
            severity: directOverlap.length > 0 ? 'high' : 'medium',
            kind: directOverlap.length > 0 ? 'direct_overlap' : 'semantic_collision',
            repo_dir: groupRepoDir,
            worktree_a: { task_id: a.task_id, member: a.member, branch_name: a.branch_name },
            worktree_b: { task_id: b.task_id, member: b.member, branch_name: b.branch_name },
            direct_files: directOverlap,
            semantic_links: semanticLinks.slice(0, 8),
          });
        }
      }
    }
  }

  return {
    active_worktrees: worktreeProfiles.length,
    worktrees: worktreeProfiles,
    active_claims: activeClaims,
    collision_count: collisions.length,
    collisions,
  };
}

/* -------------------------------------------------------------------------- */
/* 4. Diff Test-Tampering Detector & Prioritized Async Review Inbox           */
/* -------------------------------------------------------------------------- */

const TEST_FILE_RE = /(^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function scanDiffForTestTampering(diffText = '') {
  const lines = String(diffText || '').split(/\r?\n/);
  const findings = [];
  let currentFile = '(diff)';
  let inTestFile = false;
  let removedAsserts = 0;
  let addedAsserts = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith('+++ b/') || line.startsWith('--- a/')) {
      currentFile = line.slice(6).trim();
      inTestFile = TEST_FILE_RE.test(currentFile);
      continue;
    }
    if (!inTestFile) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = line.slice(1);
      if (/\b(?:it|test|describe)\.skip\s*\(|\btest\.todo\s*\(|skipped\s*:\s*true/.test(code)) {
        findings.push({ rule: 'skipped_test_added', severity: 'high', file: currentFile, line: idx + 1, snippet: code.trim().slice(0, 120) });
      }
      if (/\/\/\s*(?:assert\.|expect\()/.test(code)) {
        findings.push({ rule: 'commented_out_assertion', severity: 'high', file: currentFile, line: idx + 1, snippet: code.trim().slice(0, 120) });
      }
      if (/\b(?:assert\.|expect\()/.test(code)) addedAsserts += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const code = line.slice(1);
      if (/\b(?:assert\.|expect\()/.test(code)) removedAsserts += 1;
    }
  }

  if (removedAsserts > addedAsserts && removedAsserts >= 2) {
    findings.push({
      rule: 'net_assertions_removed',
      severity: 'medium',
      file: currentFile,
      line: 1,
      snippet: `Removed ${removedAsserts} assertions while adding ${addedAsserts}`,
    });
  }

  const maxSeverity = findings.some((f) => f.severity === 'high')
    ? 'high'
    : (findings.length > 0 ? 'medium' : 'none');

  return {
    tampered: findings.length > 0,
    severity: maxSeverity,
    findings_count: findings.length,
    findings: findings.slice(0, 20),
  };
}

export function buildReviewInbox(db, { projectDir = null, nowMs = Date.now() } = {}) {
  const glance = buildGlanceState(db, { nowMs });
  const scopeNorm = projectDir ? canonicalDir(projectDir) : null;

  const taskProjectMap = new Map();
  const batchProjectMap = new Map();
  const approvalProjectMap = new Map();
  if (db) {
    try {
      for (const t of db.prepare('SELECT task_id, batch_id, project_dir FROM tasks').all()) {
        if (t.task_id && t.project_dir) taskProjectMap.set(t.task_id, t.project_dir);
        if (t.batch_id && t.project_dir && !batchProjectMap.has(t.batch_id)) batchProjectMap.set(t.batch_id, t.project_dir);
      }
      for (const ap of db.prepare('SELECT approval_id, project_dir, batch_id FROM approval_requests').all()) {
        const pd = ap.project_dir || (ap.batch_id ? batchProjectMap.get(ap.batch_id) : null) || null;
        if (ap.approval_id && pd) approvalProjectMap.set(ap.approval_id, pd);
      }
      for (const b of db.prepare('SELECT batch_id, project_dir FROM batch_budgets').all()) {
        if (b.batch_id && b.project_dir) batchProjectMap.set(b.batch_id, b.project_dir);
      }
    } catch { /* partial schema tolerance */ }
  }

  const rejectedHandoffs = db ? db.prepare(`
    SELECT * FROM handoff_contracts
    WHERE validation_status = 'rejected'
    ORDER BY created_at DESC LIMIT 40
  `).all().map(parseContractRow).filter((h) => {
    const hProj = (h.from_task_id ? taskProjectMap.get(h.from_task_id) : null)
      || (h.to_task_id ? taskProjectMap.get(h.to_task_id) : null)
      || (h.batch_id ? batchProjectMap.get(h.batch_id) : null)
      || null;
    h._project_dir = hProj;
    return matchesProjectScope(hProj, scopeNorm);
  }).slice(0, 10) : [];

  const pausedBudgets = db ? db.prepare(`
    SELECT * FROM batch_budgets WHERE status = 'paused_budget' ORDER BY updated_at DESC LIMIT 40
  `).all().filter((b) => {
    const bProj = b.project_dir || batchProjectMap.get(b.batch_id) || null;
    b._project_dir = bProj;
    return matchesProjectScope(bProj, scopeNorm);
  }).slice(0, 10) : [];

  const collisionInfo = db ? detectWorktreeCollisions(db, { projectDir }) : { collisions: [] };

  const p0 = [];
  const p1 = [];
  const p2 = [];

  for (const item of glance.attention_queue || []) {
    const itemProj = item.project_dir
      || (item.kind === 'approval' ? approvalProjectMap.get(item.id) : null)
      || (item.task_id ? taskProjectMap.get(item.task_id) : null)
      || null;
    if (!matchesProjectScope(itemProj, scopeNorm)) continue;
    if (['approval', 'needs_input'].includes(item.kind)) {
      p0.push({ ...item, project_dir: itemProj, priority: 'P0', source: 'glance' });
    } else {
      const reroute = db && item.task_id ? recommendRerouteForTask(db, item.task_id) : null;
      p1.push({ ...item, project_dir: itemProj, priority: 'P1', source: 'glance', reroute });
    }
  }
  for (const h of rejectedHandoffs) {
    p0.push({
      priority: 'P0',
      kind: 'rejected_handoff',
      id: h.contract_id,
      task_id: h.from_task_id,
      project_dir: h._project_dir || null,
      agent: 'handoff',
      one_liner: `Handoff contract rejected: ${h.validation_errors.join(', ').slice(0, 60)}`,
      wait_ms: Math.max(0, nowMs - (Date.parse(h.created_at) || nowMs)),
      actions: ['open'],
    });
  }
  for (const b of pausedBudgets) {
    p0.push({
      priority: 'P0',
      kind: 'budget_paused',
      id: b.batch_id,
      task_id: null,
      project_dir: b._project_dir || null,
      agent: 'budget',
      one_liner: b.paused_reason || `Batch ${b.batch_id} paused on token/cost guardrail`,
      wait_ms: Math.max(0, nowMs - (Date.parse(b.updated_at) || nowMs)),
      actions: ['open'],
    });
  }
  for (const col of collisionInfo.collisions || []) {
    p1.push({
      priority: 'P1',
      kind: 'worktree_collision',
      id: `${col.worktree_a.task_id}:${col.worktree_b.task_id}`,
      task_id: col.worktree_a.task_id,
      project_dir: col.repo_dir || null,
      agent: `${col.worktree_a.member} / ${col.worktree_b.member}`,
      one_liner: `${col.kind === 'direct_overlap' ? 'Direct file overlap' : 'Shared core dependency'}: ${col.worktree_a.branch_name} vs ${col.worktree_b.branch_name}`.slice(0, 72),
      wait_ms: 0,
      actions: ['open'],
    });
  }

  const recentDone = db ? db.prepare(`
    SELECT task_id, project_dir, member, title, state, updated_at
    FROM tasks
    WHERE state = 'completed'
    ORDER BY updated_at DESC LIMIT 40
  `).all().filter((d) => matchesProjectScope(d.project_dir, scopeNorm)).slice(0, 8) : [];
  for (const d of recentDone) {
    p2.push({
      priority: 'P2',
      kind: 'completed_task',
      id: d.task_id,
      task_id: d.task_id,
      project_dir: d.project_dir || null,
      agent: d.member || 'agent',
      one_liner: d.title || d.task_id,
      wait_ms: Math.max(0, nowMs - (Date.parse(d.updated_at) || nowMs)),
      actions: ['open'],
    });
  }

  return {
    generated_at: new Date(nowMs).toISOString(),
    project_dir: projectDir || null,
    counts: { p0: p0.length, p1: p1.length, p2: p2.length, total: p0.length + p1.length + p2.length },
    p0,
    p1,
    p2,
    infographic_summary: {
      title: 'Review Inbox & Fleet Health',
      desc: `${p0.length} blocking gates | ${p1.length} recovery items | ${p2.length} quiet completions`,
      items: [
        { label: 'P0 Blocking', value: String(p0.length), desc: 'Approvals, take-control, rejected handoffs' },
        { label: 'P1 Recovery', value: String(p1.length), desc: 'Cooldown ready, collisions, stalled' },
        { label: 'P2 Quiet Done', value: String(p2.length), desc: 'Completed without noise' },
        { label: 'Active Agents', value: `${glance.counts?.working || 0} / ${glance.herd?.length || 0}`, desc: 'Live fleet utilization' },
      ],
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 5. Multi-Agent Causal Trace Replay                                         */
/* -------------------------------------------------------------------------- */

export function buildTraceReplay(db, { batchId = null, taskId = null, limit = 120 } = {}) {
  const cap = Math.max(10, Math.min(300, Number(limit) || 120));
  let tasks = [];
  if (taskId) {
    const cleanTid = assertValidTaskId(taskId, 'task_id');
    const root = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(cleanTid);
    if (root?.batch_id) {
      tasks = db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC LIMIT 80').all(root.batch_id).map(parseTaskRow);
    } else if (root) {
      tasks = [parseTaskRow(root)];
    }
  } else if (batchId) {
    tasks = db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC LIMIT 80').all(String(batchId).trim()).map(parseTaskRow);
  } else {
    tasks = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT 20').all().map(parseTaskRow).reverse();
  }

  const idArr = [...new Set(tasks.map((t) => t.task_id).filter(Boolean))];
  const placeholders = idArr.map(() => '?').join(',');
  const events = idArr.length > 0
    ? db.prepare(`SELECT * FROM events WHERE task_id IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`).all(...idArr, cap).reverse()
    : [];
  const steering = idArr.length > 0
    ? db.prepare(`SELECT * FROM task_steering WHERE task_id IN (${placeholders}) ORDER BY created_at ASC LIMIT 80`).all(...idArr)
    : [];
  const handoffs = listHandoffContracts(db, { batchId, taskId, limit: 40 });
  const receipts = idArr.length > 0
    ? db.prepare(`SELECT receipt_id, task_id, kind, actor, summary, exit_code, payload_sha256, created_at FROM evidence_receipts WHERE task_id IN (${placeholders}) ORDER BY created_at DESC LIMIT 80`).all(...idArr)
    : [];

  const steps = [];
  for (const t of tasks) {
    steps.push({
      ts: t.created_at,
      kind: 'task_spawn',
      task_id: t.task_id,
      actor: t.member,
      label: `[${t.member}] ${t.title || t.task_id} (${t.state})`,
      state: t.state,
      forkable: true,
    });
  }
  for (const s of steering) {
    steps.push({
      ts: s.created_at,
      kind: 'steering',
      task_id: s.task_id,
      actor: s.actor,
      label: `Steer (${s.priority}): ${String(s.instruction || '').slice(0, 72)}`,
      state: s.status,
      forkable: false,
    });
  }
  for (const h of handoffs) {
    steps.push({
      ts: h.created_at,
      kind: 'handoff_contract',
      task_id: h.from_task_id,
      actor: 'handoff',
      label: `Contract ${h.validation_status}: ${h.from_task_id} -> ${h.to_task_id || 'next'} (${h.files_touched.length} files)`,
      state: h.validation_status,
      forkable: true,
    });
  }
  for (const r of receipts) {
    steps.push({
      ts: r.created_at,
      kind: 'evidence_receipt',
      task_id: r.task_id,
      actor: r.actor,
      label: `Receipt (${r.exit_code ?? '-'}): ${r.summary.slice(0, 64)}`,
      state: r.exit_code === 0 ? 'verified' : 'failed',
      forkable: false,
    });
  }
  for (const ev of events) {
    steps.push({
      ts: ev.created_at,
      kind: 'event',
      task_id: ev.task_id || null,
      actor: ev.actor,
      label: `${ev.event_type} by ${ev.actor}`,
      state: ev.event_type,
      forkable: false,
    });
  }
  steps.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));

  return {
    batch_id: batchId || tasks[0]?.batch_id || null,
    task_id: taskId || null,
    tasks_count: tasks.length,
    steps_count: steps.length,
    tasks,
    handoffs,
    steering,
    receipts,
    steps: steps.slice(-cap),
  };
}

/* -------------------------------------------------------------------------- */
/* 6. Memory Freshness / Poison Guard & Cross-Client Rule Parity              */
/* -------------------------------------------------------------------------- */

const PATH_REF_RE = /\b((?:src|public|web|bin|test|docs|scripts)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]{1,8})\b/g;

export function auditMemoryFreshness(db, { projectDir = WORKSPACE_ROOT, project = null } = {}) {
  let notes = [];
  if (db) {
    try {
      notes = project
        ? db.prepare(`
            SELECT project, slug, title, content, COALESCE(trust_tier, 'observed') AS trust_tier, updated_at
            FROM memory_notes WHERE superseded_by IS NULL AND project = ? ORDER BY updated_at DESC LIMIT 80
          `).all(String(project).trim())
        : db.prepare(`
            SELECT project, slug, title, content, COALESCE(trust_tier, 'observed') AS trust_tier, updated_at
            FROM memory_notes WHERE superseded_by IS NULL ORDER BY updated_at DESC LIMIT 80
          `).all();
    } catch { notes = []; }
  }
  const root = projectDir ? path.resolve(projectDir) : WORKSPACE_ROOT;
  const audited = notes.map((n) => {
    const refs = [...new Set([...String(n.content || '').matchAll(PATH_REF_RE)].map((m) => m[1]))];
    const missingRefs = refs.filter((rel) => {
      if (!isSafeRelativeFile(rel)) return false;
      return !fs.existsSync(path.resolve(root, rel));
    });
    const tier = n.trust_tier || 'observed';
    const isStale = missingRefs.length > 0;
    const isUntrusted = tier === 'speculative';
    return {
      slug: n.slug,
      project: n.project,
      title: n.title,
      trust_tier: tier,
      updated_at: n.updated_at,
      referenced_paths: refs.length,
      missing_paths: missingRefs,
      freshness_status: isStale ? 'stale' : (isUntrusted ? 'untrusted_speculative' : 'fresh'),
    };
  });

  return {
    total_notes: audited.length,
    stale_count: audited.filter((a) => a.freshness_status === 'stale').length,
    speculative_count: audited.filter((a) => a.freshness_status === 'untrusted_speculative').length,
    notes: audited,
  };
}

export function auditRuleParity({ projectDir = WORKSPACE_ROOT } = {}) {
  const root = path.resolve(projectDir || WORKSPACE_ROOT);
  const targets = [
    { id: 'agents-md', rel: 'AGENTS.md' },
    { id: 'claude-md', rel: 'CLAUDE.md' },
    { id: 'gemini-md', rel: 'GEMINI.md' },
    { id: 'cursor-rules', rel: '.cursor/rules/project.mdc' },
  ];
  const files = targets.map((t) => {
    const full = path.join(root, t.rel);
    if (!fs.existsSync(full)) {
      return { id: t.id, path: t.rel, exists: false, lines: 0, sha256: null, directives: [] };
    }
    const raw = fs.readFileSync(full, 'utf8');
    const directives = ['worktree', 'secret', 'test', 'collab-hub', 'mcp']
      .filter((kw) => raw.toLowerCase().includes(kw));
    return {
      id: t.id,
      path: t.rel,
      exists: true,
      lines: raw.split(/\r?\n/).length,
      sha256: createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12),
      directives,
    };
  });

  const existing = files.filter((f) => f.exists);
  const hashes = new Set(existing.map((f) => f.sha256));
  const missingCore = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].filter((r) => !files.find((f) => f.path === r)?.exists);
  return {
    project_dir: root,
    present_count: existing.length,
    in_sync: existing.length >= 2 && hashes.size <= 1,
    missing_core: missingCore,
    files,
  };
}

/* -------------------------------------------------------------------------- */
/* 7. Deferred Cooldown Auto-Resume & Smart Reroute Advisor                   */
/* -------------------------------------------------------------------------- */

export function recommendRerouteForTask(db, taskId) {
  if (!db || !taskId) return null;
  const t = db.prepare('SELECT task_id, member, role, state FROM tasks WHERE task_id = ?').get(String(taskId));
  if (!t) return null;
  const members = getMemberStatuses(db) || [];
  const candidates = members.filter((m) =>
    m.member !== t.member
    && ['online', 'idle'].includes(m.state)
    && !m.in_cooldown
    && m.driver !== 'desktop-native',
  );
  const preferred = candidates[0] || members.find((m) => m.member !== t.member && ['online', 'idle'].includes(m.state) && !m.in_cooldown) || null;
  if (!preferred) return null;
  return {
    task_id: t.task_id,
    from_member: t.member,
    suggested_member: preferred.member,
    suggested_state: preferred.state,
    channel: preferred.channel,
    reason: `Alternate ${preferred.state} lane ready without active cooldown`,
  };
}

export function enqueueDeferredResume(db, {
  taskId,
  member,
  autoResume = false,
  fallbackMember = null,
  triggerAfter = null,
} = {}) {
  const cleanTask = assertValidTaskId(taskId, 'task_id');
  const cleanMember = assertValidAgentId(member);
  const cleanFallback = fallbackMember ? assertValidAgentId(fallbackMember) : null;
  const resumeId = `res_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const nowIso = new Date().toISOString();

  db.prepare(`
    INSERT INTO deferred_resumes (resume_id, task_id, member, auto_resume, fallback_member, status, trigger_after, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?)
  `).run(resumeId, cleanTask, cleanMember, autoResume ? 1 : 0, cleanFallback, triggerAfter || null, nowIso, nowIso);

  logEvent(db, {
    taskId: cleanTask,
    eventType: 'task.deferred_cooldown',
    actor: cleanMember,
    payload: { resume_id: resumeId, auto_resume: Boolean(autoResume), fallback_member: cleanFallback },
  });
  return db.prepare('SELECT * FROM deferred_resumes WHERE resume_id = ?').get(resumeId);
}

export function listDeferredResumes(db, { status = null, limit = 40 } = {}) {
  const cap = Math.max(1, Math.min(120, Number(limit) || 40));
  if (status) {
    return db.prepare('SELECT * FROM deferred_resumes WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(String(status), cap);
  }
  return db.prepare('SELECT * FROM deferred_resumes ORDER BY created_at DESC LIMIT ?').all(cap);
}

/* -------------------------------------------------------------------------- */
/* 8. Parallelism Fit, Per-Batch Budget Circuit Breaker & MCP Schema Budget   */
/* -------------------------------------------------------------------------- */

export function evaluateParallelismFit(db, { projectDir = WORKSPACE_ROOT, files = [], agentsCount = 2 } = {}) {
  const cleanFiles = (Array.isArray(files) ? files : []).map(normalizeRelPath).filter(Boolean);
  const count = Math.max(1, Number(agentsCount) || 1);
  if (count === 1 || cleanFiles.length <= 1) {
    return {
      recommendation: 'parallel_safe',
      coupling_score: 0,
      shared_hubs: [],
      reason: 'Single agent or single file target avoids concurrent merge friction.',
    };
  }
  const projName = projectDir ? path.basename(path.resolve(projectDir)) : null;
  const { pathToAssetId, assetIdToPath, neighbors } = buildAssetAdjacency(db, projName);
  const hubCounts = new Map();
  let crossLinks = 0;

  for (const f of cleanFiles) {
    const aid = pathToAssetId.get(f.toLowerCase());
    if (!aid) continue;
    const adj = neighbors.get(aid) || new Set();
    for (const nid of adj) {
      hubCounts.set(nid, (hubCounts.get(nid) || 0) + 1);
    }
    for (const f2 of cleanFiles) {
      if (f2 === f) continue;
      const aid2 = pathToAssetId.get(f2.toLowerCase());
      if (aid2 && adj.has(aid2)) crossLinks += 1;
    }
  }

  const sharedHubs = [...hubCounts.entries()]
    .filter(([, hits]) => hits >= 2)
    .map(([nid, hits]) => ({ path: assetIdToPath.get(nid) || nid, touched_dependents: hits }))
    .sort((a, b) => b.touched_dependents - a.touched_dependents)
    .slice(0, 6);

  const couplingScore = Math.min(100, crossLinks * 18 + sharedHubs.length * 22);
  let recommendation = 'parallel_safe';
  let reason = 'Target modules appear loosely coupled; safe for parallel worktrees.';
  if (couplingScore >= 55) {
    recommendation = 'prefer_single_agent';
    reason = `High coupling (${couplingScore}/100) across shared core files; sequential single-agent run avoids rework & token multiplication.`;
  } else if (couplingScore >= 22) {
    recommendation = 'caution_shared_core';
    reason = `Moderate coupling (${couplingScore}/100) on shared dependencies; assign strict file ownership claims.`;
  }

  return {
    recommendation,
    coupling_score: couplingScore,
    shared_hubs: sharedHubs,
    reason,
  };
}

export function setBatchBudget(db, {
  batchId,
  projectDir = null,
  maxTokens = null,
  maxCostUsd = null,
  maxLoopSteps = 24,
} = {}) {
  const cleanBatch = String(batchId || '').trim().slice(0, 80);
  if (!cleanBatch) throw new Error('batch_id is required');
  const tokCap = maxTokens == null ? null : Math.max(1000, Math.round(Number(maxTokens)));
  const usdCap = maxCostUsd == null ? null : Math.max(0.05, Number(maxCostUsd));
  const stepCap = Math.max(2, Math.min(500, Math.round(Number(maxLoopSteps) || 24)));
  const nowIso = new Date().toISOString();

  db.prepare(`
    INSERT INTO batch_budgets (batch_id, project_dir, max_tokens, max_cost_usd, max_loop_steps, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
    ON CONFLICT(batch_id) DO UPDATE SET
      project_dir = COALESCE(excluded.project_dir, batch_budgets.project_dir),
      max_tokens = excluded.max_tokens,
      max_cost_usd = excluded.max_cost_usd,
      max_loop_steps = excluded.max_loop_steps,
      updated_at = excluded.updated_at
  `).run(cleanBatch, projectDir || null, tokCap, usdCap, stepCap, nowIso, nowIso);

  return evaluateBatchBudget(db, cleanBatch);
}

export function evaluateBatchBudget(db, batchId) {
  const cleanBatch = String(batchId || '').trim();
  const row = db.prepare('SELECT * FROM batch_budgets WHERE batch_id = ?').get(cleanBatch);
  if (!row) return null;
  const tasks = db.prepare('SELECT task_id, evidence_json FROM tasks WHERE batch_id = ?').all(cleanBatch);
  let spentTokens = 0;
  let spentCostUsd = 0;
  for (const t of tasks) {
    const ev = safeJsonParse(t.evidence_json, null);
    const u = ev?.usage;
    if (!u || typeof u !== 'object') continue;
    const tt = Number(u.total_tokens || ((u.prompt_tokens || u.input_tokens || 0) + (u.completion_tokens || u.output_tokens || 0)));
    if (Number.isFinite(tt) && tt > 0) spentTokens += tt;
    const usd = Number(u.cost_usd || u.est_cost_usd || 0);
    if (Number.isFinite(usd) && usd > 0) spentCostUsd += usd;
  }

  let status = 'active';
  let pausedReason = null;
  if (row.max_tokens && spentTokens >= row.max_tokens) {
    status = 'paused_budget';
    pausedReason = `Batch token cap exceeded (${spentTokens} / ${row.max_tokens})`;
  } else if (row.max_cost_usd && spentCostUsd >= row.max_cost_usd) {
    status = 'paused_budget';
    pausedReason = `Batch cost cap exceeded ($${spentCostUsd.toFixed(2)} / $${row.max_cost_usd})`;
  } else if (tasks.length >= row.max_loop_steps) {
    status = 'paused_budget';
    pausedReason = `Batch loop step cap reached (${tasks.length} / ${row.max_loop_steps})`;
  } else if ((row.max_tokens && spentTokens >= row.max_tokens * 0.8) || (row.max_cost_usd && spentCostUsd >= row.max_cost_usd * 0.8)) {
    status = 'warning_80';
  }

  const nowIso = new Date().toISOString();
  db.prepare(`
    UPDATE batch_budgets
    SET spent_tokens = ?, spent_cost_usd = ?, status = ?, paused_reason = ?, updated_at = ?
    WHERE batch_id = ?
  `).run(spentTokens, Math.round(spentCostUsd * 10000) / 10000, status, pausedReason, nowIso, cleanBatch);

  return db.prepare('SELECT * FROM batch_budgets WHERE batch_id = ?').get(cleanBatch);
}

export function listBatchBudgets(db) {
  try {
    const rows = db.prepare('SELECT batch_id FROM batch_budgets ORDER BY updated_at DESC LIMIT 40').all();
    return rows.map((r) => evaluateBatchBudget(db, r.batch_id)).filter(Boolean);
  } catch {
    return [];
  }
}

export function estimateMcpSchemaTokenBudget(db, { mcpClientSpecs = null } = {}) {
  const snap = buildMcpHubSnapshot(db, { clientSpecs: mcpClientSpecs });
  const servers = Array.isArray(snap?.servers) ? snap.servers : [];
  let totalActiveTools = 0;
  let totalSchemaTokens = 0;

  const breakdown = servers.map((s) => {
    const hasProbed = s.last_probe_tools_count !== null && s.last_probe_tools_count !== undefined && Number.isFinite(Number(s.last_probe_tools_count));
    const hasExplicit = s.tools_count !== null && s.tools_count !== undefined && Number.isFinite(Number(s.tools_count));
    const measured = hasProbed || hasExplicit;
    const toolCount = hasProbed
      ? Math.max(0, Number(s.last_probe_tools_count))
      : (hasExplicit ? Math.max(0, Number(s.tools_count)) : (s.id === 'collab-hub' ? 57 : (s.enabled ? 8 : 0)));
    const perToolEst = s.id === 'collab-hub' ? 210 : 185;
    const estTokens = s.enabled ? (120 + toolCount * perToolEst) : 0;
    if (s.enabled) {
      totalActiveTools += toolCount;
      totalSchemaTokens += estTokens;
    }
    return {
      id: s.id,
      name: s.name || s.id,
      enabled: Boolean(s.enabled),
      measured,
      tools_count: toolCount,
      est_schema_tokens: estTokens,
      transport: s.transport || 'stdio',
    };
  }).sort((a, b) => b.est_schema_tokens - a.est_schema_tokens);

  return {
    active_servers: servers.filter((s) => s.enabled).length,
    total_active_tools: totalActiveTools,
    total_est_schema_tokens: totalSchemaTokens,
    option_paralysis_threshold: 30,
    option_paralysis_warning: totalActiveTools > 30,
    recommended_action: totalActiveTools > 30
      ? 'Active tools exceed 30; switch CollabHub profile to core (16) or route rarely-used tools via Meta-MCP JIT.'
      : 'Active tool footprint is within the optimal reasoning zone (<=30 tools).',
    servers: breakdown,
  };
}

export default {
  validateAndSaveHandoffContract,
  listHandoffContracts,
  computeSteeringIdempotencyKey,
  addSteeringNote,
  listSteeringNotes,
  acknowledgeSteeringNote,
  markSteeringNoteApplied,
  detectWorktreeCollisions,
  scanDiffForTestTampering,
  buildReviewInbox,
  buildTraceReplay,
  auditMemoryFreshness,
  auditRuleParity,
  recommendRerouteForTask,
  enqueueDeferredResume,
  listDeferredResumes,
  evaluateParallelismFit,
  setBatchBudget,
  evaluateBatchBudget,
  listBatchBudgets,
  estimateMcpSchemaTokenBudget,
};
