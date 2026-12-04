/**
 * CollabHub v3.2.0 — Dual-Graph Engine & Verifiable Evidence Receipts (`src/dual-graph.mjs`)
 *
 * Inspired by ARTEX's safe software-engineering orchestration principles:
 *  1. Shared Engineering Asset Graph (deterministic filesystem/endpoint/table/test discovery & deduplication).
 *  2. Per-Mission Exploration Graph (Goals -> TTL-leased Intents -> Facts / Hints / Findings with lineage edges & Anchors).
 *  3. Verifiable Evidence Receipts ("Keep Its Receipts" — proof-gated findings cannot become `verified` without an immutable SHA-256 redacted receipt).
 *  4. Asset Coverage Map & Bounded Context Distillation (`distillGraphContext`) for heterogeneous multi-agent handoffs.
 *
 * Strictly zero runtime npm dependencies and strictly jailed to allowed workspace/worktree roots.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactArtifactSecrets } from './artifacts.mjs';
import { WORKSPACE_ROOT, loadPolicy, resolveProjectDir } from './config.mjs';
import { getPreparedStmt, logEvent } from './db.mjs';
import { cachedGraphQuery } from './graph-query-cache.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';

export const ASSET_KINDS = Object.freeze(['repo', 'module', 'service', 'endpoint', 'table', 'test', 'doc', 'config', 'workflow']);
export const ASSET_EDGE_RELATIONS = Object.freeze(['contains', 'depends_on', 'exposes', 'verifies', 'reads_writes']);
export const ASSET_SCOPE_STATUSES = Object.freeze(['in_scope', 'out_of_scope', 'sensitive']);

export const EXPLORATION_NODE_KINDS = Object.freeze(['goal', 'intent', 'fact', 'hint', 'finding']);
export const EXPLORATION_EDGE_RELATIONS = Object.freeze(['spawns', 'derived_from', 'yields', 'proves', 'contradicts', 'depends_on']);
export const ANCHOR_ROLES = Object.freeze(['targets', 'observes', 'modifies', 'verifies', 'impacts']);
export const RECEIPT_KINDS = Object.freeze(['command_output', 'test_run', 'git_diff', 'file_excerpt', 'http_trace', 'artifact_ref', 'quality_audit']);

const VALID_ASSET_KINDS = new Set(ASSET_KINDS);
const VALID_ASSET_RELATIONS = new Set(ASSET_EDGE_RELATIONS);
const VALID_SCOPE_STATUSES = new Set(ASSET_SCOPE_STATUSES);
const VALID_NODE_KINDS = new Set(EXPLORATION_NODE_KINDS);
const VALID_EDGE_RELATIONS = new Set(EXPLORATION_EDGE_RELATIONS);
const VALID_ANCHOR_ROLES = new Set(ANCHOR_ROLES);
const VALID_RECEIPT_KINDS = new Set(RECEIPT_KINDS);

const MAX_RECEIPT_BYTES = 32 * 1024;
const MAX_SCAN_FILE_BYTES = 512 * 1024;
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '_site', '.next', 'coverage', '.venv', '__pycache__']);
const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs']);

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function parseJsonSafe(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function defaultNodeStatus(kind) {
  if (kind === 'fact' || kind === 'hint') return 'active';
  if (kind === 'finding') return 'hypothesis';
  return 'open';
}

function parseAssetRow(row) {
  if (!row) return null;
  return {
    asset_id: row.asset_id,
    project: row.project,
    asset_key: row.asset_key,
    kind: row.kind,
    name: row.name,
    ref_path: row.ref_path || '',
    parent_asset_id: row.parent_asset_id || null,
    scope_status: row.scope_status || 'in_scope',
    meta: parseJsonSafe(row.meta_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseAssetEdgeRow(row) {
  if (!row) return null;
  return {
    edge_id: row.edge_id,
    from_asset_id: row.from_asset_id,
    to_asset_id: row.to_asset_id,
    relation: row.relation,
    meta: parseJsonSafe(row.meta_json, {}),
    created_at: row.created_at,
  };
}

function parseExplorationNodeRow(row) {
  if (!row) return null;
  return {
    node_id: row.node_id,
    mission_id: row.mission_id,
    project: row.project,
    kind: row.kind,
    title: row.title,
    detail: row.detail || '',
    status: row.status,
    priority: Number(row.priority ?? 50),
    severity: row.severity || 'info',
    owner_agent: row.owner_agent || null,
    lease_expires_at: row.lease_expires_at || null,
    linked_task_id: row.linked_task_id || null,
    verified_receipt_id: row.verified_receipt_id || null,
    dedupe_key: row.dedupe_key || null,
    meta: parseJsonSafe(row.meta_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseExplorationEdgeRow(row) {
  if (!row) return null;
  return {
    edge_id: row.edge_id,
    mission_id: row.mission_id,
    from_node_id: row.from_node_id,
    to_node_id: row.to_node_id,
    relation: row.relation,
    note: row.note || '',
    created_at: row.created_at,
  };
}

function parseAnchorRow(row) {
  if (!row) return null;
  return {
    anchor_id: row.anchor_id,
    mission_id: row.mission_id,
    node_id: row.node_id,
    asset_id: row.asset_id,
    anchor_role: row.anchor_role || 'targets',
    created_at: row.created_at,
  };
}

function parseReceiptRow(row, includePayload = true) {
  if (!row) return null;
  const out = {
    receipt_id: row.receipt_id,
    mission_id: row.mission_id || null,
    project: row.project || '*',
    task_id: row.task_id || null,
    node_id: row.node_id || null,
    asset_id: row.asset_id || null,
    kind: row.kind,
    actor: row.actor || 'collab-hub',
    summary: row.summary,
    command_or_ref: row.command_or_ref || '',
    exit_code: row.exit_code ?? null,
    payload_sha256: row.payload_sha256,
    verified: Boolean(row.verified),
    created_at: row.created_at,
  };
  if (includePayload) out.payload_text = row.payload_text || '';
  return out;
}

/**
 * Match SQLite's ASCII-only LOWER() semantics so JS comparisons and SQLite
 * LOWER(project) indexes/queries never diverge on non-ASCII names (e.g. Équipe).
 */
function normalizeProjectKey(project) {
  return String(project || '').trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function normProjectForAssetKey(project) {
  return normalizeProjectKey(project || '*').replaceAll('\\', '/').replace(/\/+$/, '') || '*';
}

/**
 * Deterministic asset deduplication key so repeated scans never create duplicate entities.
 */
export function canonicalAssetKey(project, kind, ref) {
  const cleanProj = normProjectForAssetKey(project);
  const cleanKind = String(kind || '').trim().toLowerCase();
  const cleanRef = String(ref || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  return `${cleanProj}::${cleanKind}::${cleanRef}`;
}

function allocateFreeAssetId(db, assetKey) {
  let candidate = `ast_${sha256Hex(assetKey).slice(0, 12)}`;
  let salt = 1;
  while (true) {
    const held = getPreparedStmt(db, 'SELECT asset_key FROM asset_nodes WHERE asset_id = ?').get(candidate);
    if (!held || held.asset_key === assetKey) return candidate;
    candidate = `ast_${sha256Hex(`${assetKey}#${salt}`).slice(0, 12)}`;
    salt += 1;
  }
}

export function upsertAsset(db, {
  project = '*',
  kind,
  name,
  refPath = '',
  parentAssetId = null,
  scopeStatus = 'in_scope',
  meta = {},
  allowTruncatedMigration = false,
} = {}) {
  const cleanKind = String(kind || '').trim();
  if (!VALID_ASSET_KINDS.has(cleanKind)) {
    throw new Error(`Invalid asset kind "${kind}". Allowed: ${ASSET_KINDS.join(', ')}`);
  }
  const cleanScope = String(scopeStatus || 'in_scope').trim();
  if (!VALID_SCOPE_STATUSES.has(cleanScope)) {
    throw new Error(`Invalid scope_status "${scopeStatus}". Allowed: ${ASSET_SCOPE_STATUSES.join(', ')}`);
  }
  const cleanName = String(name || '').trim().slice(0, 180);
  if (!cleanName) throw new Error('Asset name is required');
  const cleanProj = String(project || '*').trim().slice(0, 120) || '*';
  const cleanRef = String(refPath || cleanName).trim().replaceAll('\\', '/').slice(0, 4096);
  const assetKey = canonicalAssetKey(cleanProj, cleanKind, cleanRef);
  const legacyProj = cleanProj.toLowerCase().replaceAll('\\', '/').replace(/\/+$/, '') || '*';
  const legacyRef = cleanRef.replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const legacyAssetKey = `${legacyProj}::${cleanKind.toLowerCase()}::${legacyRef}`;
  const now = new Date().toISOString();
  const metaJson = JSON.stringify(meta && typeof meta === 'object' ? meta : {});

  const cleanProjNorm = normProjectForAssetKey(cleanProj);
  let row = null;
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE;');
  try {
    let existingByKey = getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key = ?').get(assetKey);
    // Reverse migration guard: if a pre-Round-5 legacy row from a different case project (e.g. Équipe)
    // is still parked on the lowercase key (équipe::...), evacuate it to its canonical key in place
    // before inserting the distinct lowercase project's asset!
    if (existingByKey && normProjectForAssetKey(existingByKey.project) !== cleanProjNorm) {
      const ownerCanonicalKey = canonicalAssetKey(
        existingByKey.project,
        existingByKey.kind,
        existingByKey.ref_path || existingByKey.name,
      );
      let evacKey = ownerCanonicalKey;
      if (evacKey === existingByKey.asset_key || getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_key = ?').get(evacKey)) {
        evacKey = `${ownerCanonicalKey}::legacy::${existingByKey.asset_id}`;
        let suffix = 1;
        while (evacKey === existingByKey.asset_key || getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_key = ?').get(evacKey)) {
          evacKey = `${ownerCanonicalKey}::legacy::${existingByKey.asset_id}#${suffix}`;
          suffix += 1;
        }
      }
      getPreparedStmt(db, 'UPDATE asset_nodes SET asset_key = ?, updated_at = ? WHERE asset_id = ?')
        .run(evacKey, now, existingByKey.asset_id);
      existingByKey = null;
    }

    let migratedLegacy = false;
    if (!existingByKey && legacyAssetKey !== assetKey) {
      const legacyRow = getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key = ?').get(legacyAssetKey);
      if (legacyRow && normProjectForAssetKey(legacyRow.project) === cleanProjNorm) {
        getPreparedStmt(db, `
          UPDATE asset_nodes
          SET asset_key = ?,
              name = ?,
              ref_path = ?,
              parent_asset_id = COALESCE(?, parent_asset_id),
              scope_status = ?,
              meta_json = ?,
              updated_at = ?
          WHERE asset_id = ?
        `).run(
          assetKey,
          cleanName,
          cleanRef,
          parentAssetId || null,
          cleanScope,
          metaJson,
          now,
          legacyRow.asset_id,
        );
        migratedLegacy = true;
      }
    }
    if (!existingByKey && !migratedLegacy && allowTruncatedMigration && cleanRef.length > 320) {
      const truncRef = cleanRef.slice(0, 320);
      const truncKey = canonicalAssetKey(cleanProj, cleanKind, truncRef);
      const truncLegacyRef = truncRef.replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
      const truncLegacyKey = `${legacyProj}::${cleanKind.toLowerCase()}::${truncLegacyRef}`;
      const truncCandidates = getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key IN (?, ?)').all(truncKey, truncLegacyKey)
        .filter((r) => normProjectForAssetKey(r.project) === cleanProjNorm && r.kind === cleanKind && String(r.ref_path || '').length === 320);
      if (truncCandidates.length === 1) {
        const fullSiblings = getPreparedStmt(db, 'SELECT project, ref_path FROM asset_nodes WHERE kind = ?').all(cleanKind)
          .filter((r) => normProjectForAssetKey(r.project) === cleanProjNorm && String(r.ref_path || '').length > 320 && canonicalAssetKey(cleanProj, cleanKind, String(r.ref_path || '').slice(0, 320)) === truncKey);
        if (fullSiblings.length === 0) {
          getPreparedStmt(db, `
            UPDATE asset_nodes
            SET asset_key = ?,
                name = ?,
                ref_path = ?,
                parent_asset_id = COALESCE(?, parent_asset_id),
                scope_status = ?,
                meta_json = ?,
                updated_at = ?
            WHERE asset_id = ?
          `).run(
            assetKey,
            cleanName,
            cleanRef,
            parentAssetId || null,
            cleanScope,
            metaJson,
            now,
            truncCandidates[0].asset_id,
          );
          migratedLegacy = true;
        }
      }
    }
    if (!migratedLegacy) {
      const targetAssetId = existingByKey ? existingByKey.asset_id : allocateFreeAssetId(db, assetKey);
      getPreparedStmt(db, `
        INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_key) DO UPDATE SET
          name = excluded.name,
          ref_path = excluded.ref_path,
          parent_asset_id = COALESCE(excluded.parent_asset_id, asset_nodes.parent_asset_id),
          scope_status = excluded.scope_status,
          meta_json = excluded.meta_json,
          updated_at = excluded.updated_at
      `).run(
        targetAssetId,
        cleanProj,
        assetKey,
        cleanKind,
        cleanName,
        cleanRef,
        parentAssetId || null,
        cleanScope,
        metaJson,
        now,
        now,
      );
    }

    row = parseAssetRow(getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key = ?').get(assetKey));
    if (ownTx) db.exec('COMMIT;');
  } catch (err) {
    if (ownTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
    throw err;
  }

  logEvent(db, {
    eventType: 'graph.asset_upserted',
    actor: 'collab-hub',
    payload: { asset_id: row.asset_id, project: row.project, kind: row.kind, ref_path: row.ref_path },
  });
  return row;
}

export function linkAssets(db, { fromAssetId, toAssetId, relation = 'contains', meta = {}, preserveManual = false } = {}) {
  const cleanRel = String(relation || '').trim();
  if (!VALID_ASSET_RELATIONS.has(cleanRel)) {
    throw new Error(`Invalid asset relation "${relation}". Allowed: ${ASSET_EDGE_RELATIONS.join(', ')}`);
  }
  if (!fromAssetId || !toAssetId) throw new Error('from_asset_id and to_asset_id are required');
  const fromRow = getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_id = ?').get(fromAssetId);
  const toRow = getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_id = ?').get(toAssetId);
  if (!fromRow) throw new Error(`Source asset not found: ${fromAssetId}`);
  if (!toRow) throw new Error(`Target asset not found: ${toAssetId}`);

  if (preserveManual) {
    const existingEdge = getPreparedStmt(db, 'SELECT * FROM asset_edges WHERE from_asset_id = ? AND to_asset_id = ? AND relation = ?').get(fromAssetId, toAssetId, cleanRel);
    if (existingEdge) {
      let existingMeta = {};
      try { existingMeta = JSON.parse(existingEdge.meta_json || '{}'); } catch { existingMeta = {}; }
      if (existingMeta?.scanner_owned !== true) return parseAssetEdgeRow(existingEdge);
    }
  }
  writeAssetEdge(db, fromAssetId, toAssetId, cleanRel, JSON.stringify(meta && typeof meta === 'object' ? meta : {}));
  return parseAssetEdgeRow(getPreparedStmt(db, 'SELECT * FROM asset_edges WHERE from_asset_id = ? AND to_asset_id = ? AND relation = ?').get(fromAssetId, toAssetId, cleanRel));
}

function writeAssetEdge(db, fromAssetId, toAssetId, relation, metaJson) {
  const edgeId = `ae_${sha256Hex(`${fromAssetId}:${toAssetId}:${relation}`).slice(0, 12)}`;
  const now = new Date().toISOString();
  getPreparedStmt(db, `
    INSERT INTO asset_edges (edge_id, from_asset_id, to_asset_id, relation, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(from_asset_id, to_asset_id, relation) DO UPDATE SET meta_json = excluded.meta_json
  `).run(edgeId, fromAssetId, toAssetId, relation, metaJson, now);
}

// The scanner only counts links. Check both endpoints and ownership in one
// statement, and avoid fetching the just-written edge solely to discard it.
function linkScannedAssets(db, fromAssetId, toAssetId, relation) {
  const edge = getPreparedStmt(db, `
    SELECT source.asset_id AS source_id, target.asset_id AS target_id, edge.from_asset_id AS existing, edge.meta_json
    FROM (SELECT ? AS src, ? AS dst, ? AS rel) AS requested
    LEFT JOIN asset_nodes AS source ON source.asset_id = requested.src
    LEFT JOIN asset_nodes AS target ON target.asset_id = requested.dst
    LEFT JOIN asset_edges AS edge ON edge.from_asset_id = requested.src
      AND edge.to_asset_id = requested.dst AND edge.relation = requested.rel
  `).get(fromAssetId, toAssetId, relation);
  if (!edge.source_id) throw new Error(`Source asset not found: ${fromAssetId}`);
  if (!edge.target_id) throw new Error(`Target asset not found: ${toAssetId}`);
  if (edge.existing != null && parseJsonSafe(edge.meta_json, {}).scanner_owned !== true) return;
  writeAssetEdge(db, fromAssetId, toAssetId, relation, '{"scanner_owned":true}');
}

export function listAssets(db, options = {}) {
  return readAssetGraph(db, options, false);
}

function readAssetNodes(db, { project = null, kind = null, limit = 200 }) {
  const cap = Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 200)));
  const conds = [];
  const params = [];
  const projLow = project ? normalizeProjectKey(project) : null;
  if (projLow) {
    conds.push('LOWER(project) = ?');
    params.push(projLow);
  }
  if (kind) {
    conds.push('kind = ?');
    params.push(String(kind).trim());
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const assetRows = db.prepare(`SELECT * FROM asset_nodes ${where} ORDER BY updated_at DESC, asset_id ASC LIMIT ?`).all(...params, cap + 1);
  const assetsTruncated = assetRows.length > cap;
  if (assetsTruncated) assetRows.pop();
  const totalAssets = assetsTruncated
    ? Number(db.prepare(`SELECT COUNT(*) AS c FROM asset_nodes ${where}`).get(...params).c)
    : assetRows.length;
  return { assets: assetRows.map(parseAssetRow), total_assets: totalAssets, assets_truncated: assetsTruncated };
}

function readAssetGraph(db, { project = null, kind = null, limit = 200, edgeLimit = 10000 }, linksOnly) {
  const { assets, total_assets: totalAssets, assets_truncated: assetsTruncated } = readAssetNodes(db, { project, kind, limit });
  const edgeCap = Math.max(1, Math.min(100000, Math.trunc(Number(edgeLimit) || 10000)));
  const projLow = project ? normalizeProjectKey(project) : null;
  const idSet = new Set(assets.map((a) => a.asset_id));
  const edgeFrom = projLow ? `FROM asset_edges e
      JOIN asset_nodes a1 ON a1.asset_id = e.from_asset_id
      JOIN asset_nodes a2 ON a2.asset_id = e.to_asset_id
      WHERE LOWER(a1.project) = ? AND LOWER(a2.project) = ?` : 'FROM asset_edges e';
  const edgeParams = projLow ? [projLow, projLow] : [];
  const columns = linksOnly ? 'e.from_asset_id, e.to_asset_id, e.relation' : 'e.*';
  const rawEdges = db.prepare(`SELECT ${columns} ${edgeFrom}
    ORDER BY e.created_at DESC, e.rowid ASC LIMIT ?`).all(...edgeParams, edgeCap + 1);
  const edgesTruncated = rawEdges.length > edgeCap;
  if (edgesTruncated) rawEdges.pop();
  const totalEdges = edgesTruncated
    ? Number(db.prepare(`SELECT COUNT(*) AS c ${edgeFrom}`).get(...edgeParams).c)
    : rawEdges.length;
  const visibleEdges = rawEdges.filter((e) => idSet.has(e.from_asset_id) && idSet.has(e.to_asset_id));
  const edges = linksOnly ? visibleEdges : visibleEdges.map(parseAssetEdgeRow);
  return {
    assets,
    edges,
    total_assets: totalAssets,
    total_edges: totalEdges,
    assets_truncated: assetsTruncated,
    edges_truncated: edgesTruncated,
    truncated: assetsTruncated || edgesTruncated,
  };
}

function classifyFileAssetKind(relPath) {
  const norm = relPath.toLowerCase();
  const base = path.posix.basename(norm);
  const ext = path.posix.extname(norm);
  if (
    norm.startsWith('test/')
    || norm.startsWith('tests/')
    || norm.includes('/__tests__/')
    || /\.test\.[a-z0-9]+$/i.test(base)
    || /\.spec\.[a-z0-9]+$/i.test(base)
  ) {
    return 'test';
  }
  if (norm.startsWith('.github/workflows/') && (ext === '.yml' || ext === '.yaml')) {
    return 'workflow';
  }
  if (ext === '.md' || ext === '.mdx' || ext === '.txt') {
    return 'doc';
  }
  if (
    base === 'package.json'
    || base === 'dockerfile'
    || ext === '.json'
    || ext === '.yml'
    || ext === '.yaml'
    || ext === '.toml'
  ) {
    return 'config';
  }
  if (CODE_EXTENSIONS.has(ext) || ext === '.html' || ext === '.css' || ext === '.sh' || ext === '.ps1') {
    return 'module';
  }
  return null;
}

const MAX_GO_MOD_BYTES = 64 * 1024;

function readContainedRegularFileBounded(realRoot, fullPath, maxBytes) {
  try {
    const lst = fs.lstatSync(fullPath, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const parentReal = (fs.realpathSync.native || fs.realpathSync)(path.dirname(fullPath));
    const fileReal = (fs.realpathSync.native || fs.realpathSync)(fullPath);
    const pRel = path.relative(realRoot, parentReal);
    const fRel = path.relative(realRoot, fileReal);
    if (pRel === '..' || pRel.startsWith(`..${path.sep}`) || path.isAbsolute(pRel)) return null;
    if (fRel === '..' || fRel.startsWith(`..${path.sep}`) || path.isAbsolute(fRel)) return null;
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const fd = fs.openSync(fileReal, openFlags);
    try {
      const fstat = fs.fstatSync(fd, { bigint: true });
      const postReal = (fs.realpathSync.native || fs.realpathSync)(fileReal);
      const postRel = path.relative(realRoot, postReal);
      if (
        !fstat.isFile()
        || fstat.dev !== lst.dev
        || fstat.ino !== lst.ino
        || postReal !== fileReal
        || postRel === '..'
        || postRel.startsWith(`..${path.sep}`)
        || path.isAbsolute(postRel)
      ) return null;
      const size = Number(fstat.size) || 0;
      if (size <= 0) return { text: '', size: 0, truncated: false };
      const len = Math.min(maxBytes, size);
      const buf = Buffer.alloc(len);
      let totalRead = 0;
      while (totalRead < len) {
        const n = fs.readSync(fd, buf, totalRead, len - totalRead, totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      return { text: buf.toString('utf8', 0, totalRead), size, truncated: size > maxBytes || totalRead < len };
    } finally {
      fs.closeSync(fd);
    }
  } catch { return null; }
}

function decodeGoInterpretedString(inner) {
  const bytes = [];
  const pushUtf8 = (str) => { for (const b of Buffer.from(str, 'utf8')) bytes.push(b); };
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\') { pushUtf8(inner[i]); continue; }
    const nx = inner[i + 1];
    if (nx === undefined) return null;
    if (nx === 'x') {
      const hex = inner.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16)); i += 3;
    } else if (nx === 'u') {
      const hex = inner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      pushUtf8(String.fromCodePoint(parseInt(hex, 16))); i += 5;
    } else if (nx === 'U') {
      const hex = inner.slice(i + 2, i + 10);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      pushUtf8(String.fromCodePoint(cp)); i += 9;
    } else if (/[0-7]/.test(nx)) {
      const oct = inner.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(oct)) return null;
      const v = parseInt(oct, 8);
      if (v > 255) return null;
      bytes.push(v); i += 3;
    } else {
      const map = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"' };
      if (!Object.prototype.hasOwnProperty.call(map, nx)) return null;
      pushUtf8(map[nx]); i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeGoModuleDirective(text) {
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const m = /^module\s+(?:"((?:\\.|[^"\\\r\n])+)"|`([^`\r\n]+)`|([^\s]+))/.exec(line);
    if (!m) continue;
    if (m[1] !== undefined) {
      const decoded = decodeGoInterpretedString(m[1]);
      return decoded ? decoded.trim() || null : null;
    }
    if (m[2] !== undefined) return m[2].trim() || null;
    return m[3].replace(/\/\/.*$/, '').trim() || null;
  }
  return null;
}

function readGoModulePath(projectRoot) {
  if (!projectRoot) return { modulePath: null, incomplete: false };
  try {
    const goModPath = path.join(projectRoot, 'go.mod');
    let hasGoMod = false;
    try { hasGoMod = fs.lstatSync(goModPath).isFile(); } catch (stErr) {
      if (stErr?.code === 'ENOENT' || stErr?.code === 'ENOTDIR') return { modulePath: null, incomplete: false };
      return { modulePath: null, incomplete: true };
    }
    if (!hasGoMod) return { modulePath: null, incomplete: false };
    const realRoot = (fs.realpathSync.native || fs.realpathSync)(projectRoot);
    const res = readContainedRegularFileBounded(realRoot, goModPath, MAX_GO_MOD_BYTES);
    if (!res || res.truncated) return { modulePath: res ? decodeGoModuleDirective(res.text) : null, incomplete: true };
    return { modulePath: decodeGoModuleDirective(res.text), incomplete: false };
  } catch { return { modulePath: null, incomplete: true }; }
}

function extractCodeAssets(content, fileExt = '') {
  const endpoints = new Set();
  const tables = new Set();
  const exports = new Set();
  const relativeImports = new Set();

  const endpointPatterns = [
    /(?:url\.pathname|pathname)\s*===\s*['"](\/[A-Za-z0-9_/:.-]+)['"]/g,
    /\.(?:get|post|put|patch|delete)\(\s*['"](\/[A-Za-z0-9_/:.-]+)['"]/gi,
  ];
  for (const re of endpointPatterns) {
    let m;
    while ((m = re.exec(content)) !== null) {
      if (m[1] && m[1].length <= 140) endpoints.add(m[1]);
    }
  }

  const tableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi;
  let tm;
  while ((tm = tableRe.exec(content)) !== null) {
    if (tm[1]) tables.add(tm[1]);
  }

  const exportPatterns = [
    /export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /export\s+(?:const|let|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^class\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
  ];
  for (const re of exportPatterns) {
    let em;
    while ((em = re.exec(content)) !== null) {
      if (em[1] && exports.size < 60) exports.add(em[1]);
    }
  }

  const normExt = String(fileExt || '').trim().toLowerCase();
  if (normExt !== '.go') {
    const importPatterns = [
      /(?:import|export)\s+[^'"]*?\s+from\s+['"]((?:\.|@\/|~\/)[^'"]+)['"]/g,
      /import\s+['"]((?:\.|@\/|~\/)[^'"]+)['"]/g,
      /require\(\s*['"]((?:\.|@\/|~\/)[^'"]+)['"]\s*\)/g,
      /from\s+(\.+[A-Za-z0-9_.]*)\s+import/g,
    ];
    for (const re of importPatterns) {
      let im;
      while ((im = re.exec(content)) !== null) {
        if (im[1]) relativeImports.add(im[1]);
      }
    }
  }
  let providerDetached = false;
  if (normExt === '.py' || normExt === '.rs' || normExt === '.go') {
    const poly = callCapabilitySync(
      'code-graph:extract-polyglot',
      { source_text: content, ext: normExt },
      { fallback: { specifiers: [], detached: true } },
    );
    if (poly?.detached === true) providerDetached = true;
    for (const sp of Array.isArray(poly?.specifiers) ? poly.specifiers : []) {
      relativeImports.add(sp);
    }
  }

  return {
    endpoints: [...endpoints],
    tables: [...tables],
    exports: [...exports],
    relativeImports: [...relativeImports],
    providerDetached,
  };
}

// Only the built-in JS/TS extractor is a pure function of the decoded source.
// Read the file under the normal containment checks every time. A fresh digest
// also handles same-size edits that restore the original modification time.
const jsExtractions = new WeakMap();
const jsExtractionExtensions = new Set(['.js', '.mjs', '.ts', '.tsx', '.jsx']);
const extractionBudgetBytes = 16 * 1024 * 1024;

function extractScannedCode(db, text, ext) {
  if (!jsExtractionExtensions.has(ext)) return extractCodeAssets(text, ext);
  let cache = jsExtractions.get(db);
  if (!cache) {
    cache = { entries: new Map(), sourceBytes: 0 };
    jsExtractions.set(db, cache);
  }
  const key = ext + ':' + sha256Hex(text);
  const existing = cache.entries.get(key);
  if (existing) {
    cache.entries.delete(key);
    cache.entries.set(key, existing);
    return existing.value;
  }
  const value = extractCodeAssets(text, ext);
  // Substrings can retain the backing source string. Bound the source size as
  // well as the number of parsed files retained by each database connection.
  const bytes = text.length * 2;
  if (bytes > extractionBudgetBytes) return value;
  while (cache.entries.size >= 1024 || cache.sourceBytes + bytes > extractionBudgetBytes) {
    const oldest = cache.entries.keys().next().value;
    cache.sourceBytes -= cache.entries.get(oldest).bytes;
    cache.entries.delete(oldest);
  }
  cache.sourceBytes += bytes;
  cache.entries.set(key, { value, bytes });
  return value;
}

function resolveRelativeImportAsset(fromRelPosix, spec, scannedMap, goModulePath = null) {
  let cleanSpec = String(spec || '').trim().replaceAll('\\', '/');
  if (!cleanSpec) return null;
  const polyResolved = callCapabilitySync(
    'code-graph:resolve-specifier',
    {
      from_rel_posix: fromRelPosix,
      specifier: cleanSpec,
      module_by_path: scannedMap,
      go_module_path: goModulePath,
    },
    { fallback: null },
  );
  if (polyResolved?.asset) return polyResolved.asset;
  if (cleanSpec.startsWith('.') && !cleanSpec.includes('/')) {
    const pyDots = cleanSpec.match(/^(\.+)(.*)$/);
    if (pyDots) {
      const up = '../'.repeat(Math.max(0, pyDots[1].length - 1)) || './';
      const mod = pyDots[2].replaceAll('.', '/');
      cleanSpec = `${up}${mod}`;
    }
  }
  const baseDir = path.posix.dirname(fromRelPosix);
  const rawJoined = path.posix.normalize(baseDir === '.' ? cleanSpec : `${baseDir}/${cleanSpec}`);
  const candidates = [
    rawJoined,
    `${rawJoined}.mjs`,
    `${rawJoined}.js`,
    `${rawJoined}.ts`,
    `${rawJoined}.tsx`,
    `${rawJoined}.jsx`,
    `${rawJoined}.py`,
    `${rawJoined}/index.mjs`,
    `${rawJoined}/index.js`,
    `${rawJoined}/index.ts`,
  ];
  for (const cand of candidates) {
    const hit = scannedMap.get(cand.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * Deterministically discover project engineering assets (modules, endpoints, SQL tables, tests, docs, configs)
 * strictly inside workspace/worktree jails, including export symbols and dependency/test edges.
 */
export function scanProjectAssets(db, {
  projectDir = null,
  project = null,
  maxFiles = 200,
  workspaceRoot = null,
  extraRoots = null,
} = {}) {
  const policy = loadPolicy();
  const effectiveDir = projectDir || policy.allowedWorkspaceRoot || WORKSPACE_ROOT;
  const resolved = resolveProjectDir(effectiveDir, { workspaceRoot, extraRoots });
  const rootDir = resolved.windows;
  const realRoot = (fs.realpathSync.native || fs.realpathSync)(rootDir);
  const projName = String(project || path.basename(rootDir) || 'workspace').trim();
  const cap = Math.max(1, Math.min(1000, Number(maxFiles) || 200));

  let assetsUpserted = 0;
  let edgesUpserted = 0;
  let importEdgesLinked = 0;
  const countsByKind = {};
  const bumpKind = (k) => { countsByKind[k] = (countsByKind[k] || 0) + 1; };

  ensureKernelPacksBooted();
  const startedBatchTx = Boolean(db && !db.isTransaction);
  if (startedBatchTx) db.exec('BEGIN IMMEDIATE;');
  try {
  const repoAsset = upsertAsset(db, {
    project: projName,
    kind: 'repo',
    name: projName,
    refPath: '.',
    meta: { project_dir: rootDir },
  });
  assetsUpserted += 1;
  bumpKind('repo');

  const queue = [{ dir: rootDir, rel: '', depth: 0 }];
  let scannedFiles = 0;
  let hitCap = false;
  let scanHadReadError = false;
  const unreadableRelPaths = new Set();
  const truncatedRelPaths = new Set();
  const scannedMap = new Map();
  const pendingImportLinks = [];

  const discoveredFiles = [];
  let discoveredCount = 0;
  while (queue.length > 0) {
    if (discoveredCount >= cap) { hitCap = true; break; }
    const cur = queue.shift();
    let entries = [];
    try {
      const dirStat = fs.lstatSync(cur.dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const curReal = (fs.realpathSync.native || fs.realpathSync)(cur.dir);
      const curRel = path.relative(realRoot, curReal);
      if (curRel === '..' || curRel.startsWith(`..${path.sep}`) || path.isAbsolute(curRel)) continue;
      entries = fs.readdirSync(curReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      scanHadReadError = true;
      continue;
    }

    for (const ent of entries) {
      if (discoveredCount >= cap) { hitCap = true; break; }
      const fullPath = path.join(cur.dir, ent.name);
      const relPosix = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;

      if (ent.isSymbolicLink()) continue;

      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name) || ent.name.startsWith('.collabhub-tmp-')) continue;
        try {
          const subStat = fs.lstatSync(fullPath);
          if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
          const subReal = (fs.realpathSync.native || fs.realpathSync)(fullPath);
          const subRel = path.relative(realRoot, subReal);
          if (subRel === '..' || subRel.startsWith(`..${path.sep}`) || path.isAbsolute(subRel)) continue;
        } catch (err) {
          if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') scanHadReadError = true;
          continue;
        }
        if (cur.depth < 5) {
          queue.push({ dir: fullPath, rel: relPosix, depth: cur.depth + 1 });
        }
        continue;
      }
      if (!ent.isFile()) continue;

      const kind = classifyFileAssetKind(relPosix);
      if (!kind) continue;

      discoveredCount += 1;
      discoveredFiles.push({ fullPath, relPosix, entName: ent.name, kind, ext: path.posix.extname(relPosix).toLowerCase() });
    }
  }

  const truncPrefixCounts = new Map();
  const exactKeySet = new Set();
  for (const item of discoveredFiles) {
    exactKeySet.add(canonicalAssetKey(projName, item.kind, item.relPosix));
    if (item.relPosix.length > 320) {
      const pk = canonicalAssetKey(projName, item.kind, item.relPosix.slice(0, 320));
      truncPrefixCounts.set(pk, (truncPrefixCounts.get(pk) || 0) + 1);
    }
  }

  const preparedItems = [];
  for (const item of discoveredFiles) {
    const { fullPath, relPosix, kind, ext } = item;
    let extracted = null;
    let wasTruncated = false;
    if (CODE_EXTENSIONS.has(ext) && (kind === 'module' || kind === 'test')) {
      const readRes = readContainedRegularFileBounded(realRoot, fullPath, MAX_SCAN_FILE_BYTES);
      if (!readRes) {
        let stillPresent = false;
        try { fs.lstatSync(fullPath); stillPresent = true; } catch (stErr) { stillPresent = stErr?.code !== 'ENOENT'; }
        if (stillPresent) {
          unreadableRelPaths.add(relPosix.toLowerCase());
          scanHadReadError = true;
        }
        continue;
      }
      wasTruncated = Boolean(readRes.truncated);
      if (wasTruncated) truncatedRelPaths.add(relPosix.toLowerCase());
      extracted = extractScannedCode(db, readRes.text, ext);
      if (extracted.providerDetached) truncatedRelPaths.add(relPosix.toLowerCase());
    }
    preparedItems.push({ item, extracted, wasTruncated });
  }

  for (const { item, extracted, wasTruncated } of preparedItems) {
    const { relPosix, entName, kind } = item;
    scannedFiles += 1;

    const pk = relPosix.length > 320 ? canonicalAssetKey(projName, kind, relPosix.slice(0, 320)) : null;
    let exactTruncOnDisk = false;
    if (pk) { try { exactTruncOnDisk = fs.existsSync(path.join(rootDir, relPosix.slice(0, 320))); } catch { exactTruncOnDisk = true; } }
    const allowTruncMig = Boolean(!hitCap && !scanHadReadError && pk && truncPrefixCounts.get(pk) === 1 && !exactKeySet.has(pk) && !exactTruncOnDisk);
    const fileAsset = upsertAsset(db, {
      project: projName,
      kind,
      name: entName,
      refPath: relPosix,
      parentAssetId: repoAsset.asset_id,
      meta: extracted?.exports?.length ? { exports: extracted.exports } : {},
      allowTruncatedMigration: allowTruncMig,
    });
    assetsUpserted += 1;
    bumpKind(kind);
    scannedMap.set(relPosix.toLowerCase(), fileAsset);

    getPreparedStmt(db,
      "DELETE FROM asset_edges WHERE to_asset_id = ? AND from_asset_id != ? AND relation = 'contains' AND json_extract(meta_json, '$.scanner_owned') = 1",
    ).run(fileAsset.asset_id, repoAsset.asset_id);
    linkScannedAssets(db, repoAsset.asset_id, fileAsset.asset_id, 'contains');
    edgesUpserted += 1;

    if (extracted) {
      if (extracted.relativeImports.length > 0) {
        pendingImportLinks.push({ relPosix, fileAsset, relativeImports: extracted.relativeImports });
      }
      if (!wasTruncated) {
        getPreparedStmt(db,
          "DELETE FROM asset_edges WHERE from_asset_id = ? AND relation IN ('exposes', 'reads_writes') AND json_extract(meta_json, '$.scanner_owned') = 1",
        ).run(fileAsset.asset_id);
      }
      if (kind === 'module') {
        for (const ep of extracted.endpoints) {
          const epAsset = upsertAsset(db, {
            project: projName,
            kind: 'endpoint',
            name: ep,
            refPath: ep,
            parentAssetId: fileAsset.asset_id,
            meta: { source_file: relPosix },
          });
          assetsUpserted += 1;
          bumpKind('endpoint');
          linkScannedAssets(db, fileAsset.asset_id, epAsset.asset_id, 'exposes');
          edgesUpserted += 1;
        }
        for (const tbl of extracted.tables) {
          const tblAsset = upsertAsset(db, {
            project: projName,
            kind: 'table',
            name: tbl,
            refPath: `table:${tbl}`,
            parentAssetId: fileAsset.asset_id,
            meta: { source_file: relPosix },
          });
          assetsUpserted += 1;
          bumpKind('table');
          linkScannedAssets(db, fileAsset.asset_id, tblAsset.asset_id, 'reads_writes');
          edgesUpserted += 1;
        }
      }
    }
  }

  const clearScannerDepEdgesStmt = getPreparedStmt(db,
    "DELETE FROM asset_edges WHERE from_asset_id = ? AND relation IN ('depends_on', 'verifies') AND json_extract(meta_json, '$.scanner_owned') = 1",
  );
  const clearAbsentOutEdgesStmt = getPreparedStmt(db,
    "DELETE FROM asset_edges WHERE from_asset_id = ? AND relation IN ('depends_on', 'verifies', 'exposes', 'reads_writes') AND json_extract(meta_json, '$.scanner_owned') = 1",
  );
  const clearAbsentContainsStmt = getPreparedStmt(db,
    "DELETE FROM asset_edges WHERE to_asset_id = ? AND relation = 'contains' AND json_extract(meta_json, '$.scanner_owned') = 1",
  );
  const resolutionMap = new Map(scannedMap);
  const existingProjectNodes = getPreparedStmt(db,
    "SELECT asset_id, ref_path, kind, name FROM asset_nodes WHERE LOWER(project) = ? AND kind NOT IN ('repo', 'endpoint', 'table')",
  ).all(normalizeProjectKey(projName));
  for (const oldNode of existingProjectNodes) {
    const oldKey = String(oldNode.ref_path || '').replaceAll('\\', '/').toLowerCase();
    if (!oldKey || scannedMap.has(oldKey)) continue;
    const parts = String(oldNode.ref_path || '').replaceAll('\\', '/').split('/');
    if (parts.slice(0, -1).some(part => part.startsWith('.collabhub-tmp-'))) {
      getPreparedStmt(db, `DELETE FROM asset_edges WHERE (from_asset_id = ? OR to_asset_id = ?)
        AND json_extract(meta_json, '$.scanner_owned') = 1`).run(oldNode.asset_id, oldNode.asset_id);
      continue;
    }
    let provenAbsent = false;
    if (!hitCap && !unreadableRelPaths.has(oldKey)) {
      try { fs.lstatSync(path.join(rootDir, oldNode.ref_path)); } catch (absErr) {
        if (absErr?.code === 'ENOENT' || absErr?.code === 'ENOTDIR') provenAbsent = true;
      }
    }
    if (provenAbsent) {
      clearAbsentOutEdgesStmt.run(oldNode.asset_id);
      clearAbsentContainsStmt.run(oldNode.asset_id);
    } else if ((oldNode.kind === 'module' || oldNode.kind === 'test') && !resolutionMap.has(oldKey)) {
      resolutionMap.set(oldKey, oldNode);
    }
  }
  const goModInfo = readGoModulePath(rootDir);
  const goModulePath = goModInfo.modulePath;
  if (goModInfo.incomplete) {
    for (const relKey of scannedMap.keys()) if (relKey.endsWith('.go')) truncatedRelPaths.add(relKey);
  }
  const resolverProbe = callCapabilitySync('code-graph:resolve-specifier', { from_rel_posix: '', specifier: '', module_by_path: new Map() }, { fallback: { detached: true } });
  const resolverDetached = Boolean(resolverProbe?.detached);
  const resolvedPendingLinks = [];
  for (const pending of pendingImportLinks) {
    const relKey = pending.relPosix.toLowerCase();
    let unresolvedWithDetachedProvider = false;
    for (const spec of pending.relativeImports) {
      const targetAsset = resolveRelativeImportAsset(pending.relPosix, spec, resolutionMap, goModulePath);
      if (targetAsset && targetAsset.asset_id !== pending.fileAsset.asset_id) {
        resolvedPendingLinks.push({ pending, targetAsset });
      } else if (resolverDetached) {
        unresolvedWithDetachedProvider = true;
      }
    }
    if (unresolvedWithDetachedProvider) truncatedRelPaths.add(relKey);
  }
  for (const [relKey, fileAsset] of scannedMap.entries()) {
    const ext = path.posix.extname(relKey).toLowerCase();
    if (!truncatedRelPaths.has(relKey) && CODE_EXTENSIONS.has(ext) && (fileAsset.kind === 'module' || fileAsset.kind === 'test')) {
      clearScannerDepEdgesStmt.run(fileAsset.asset_id);
    }
  }
  for (const { pending, targetAsset } of resolvedPendingLinks) {
    const relation = pending.fileAsset.kind === 'test' && targetAsset.kind === 'module' ? 'verifies' : 'depends_on';
    linkScannedAssets(db, pending.fileAsset.asset_id, targetAsset.asset_id, relation);
    edgesUpserted += 1;
    importEdgesLinked += 1;
  }

  logEvent(db, {
    eventType: 'graph.assets_scanned',
    actor: 'collab-hub',
    payload: {
      project: projName,
      project_dir: rootDir,
      scanned_files: scannedFiles,
      assets_upserted: assetsUpserted,
      import_edges_linked: importEdgesLinked,
    },
  });
  if (startedBatchTx) db.exec('COMMIT;');

  return {
    project: projName,
    project_dir: rootDir,
    scanned_files: scannedFiles,
    assets_upserted: assetsUpserted,
    edges_upserted: edgesUpserted,
    import_edges_linked: importEdgesLinked,
    counts_by_kind: countsByKind,
    repo_asset: repoAsset,
  };
  } catch (scanErr) {
    if (startedBatchTx) {
      try { db.exec('ROLLBACK;'); } catch { /* rollback */ }
    }
    throw scanErr;
  }
}

function assertReceiptCompatibleWithFinding(db, {
  findingNodeId = null,
  missionId = null,
  project = '*',
  receiptId,
} = {}) {
  const receipt = receiptId
    ? db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(String(receiptId))
    : null;
  if (!receipt) {
    throw Object.assign(
      new Error('FINDING_REQUIRES_EVIDENCE_RECEIPT: Finding cannot be marked verified without a valid evidence_receipt'),
      { code: 'FINDING_REQUIRES_EVIDENCE_RECEIPT' },
    );
  }
  const nodeProj = normalizeProjectKey(project || '*');
  const rcpProj = normalizeProjectKey(receipt.project || '*');
  if (nodeProj !== '*' && rcpProj !== '*' && nodeProj !== rcpProj) {
    throw Object.assign(
      new Error(`RECEIPT_PROJECT_MISMATCH: Receipt ${receipt.receipt_id} belongs to project="${receipt.project}", expected "${project}"`),
      { code: 'RECEIPT_PROJECT_MISMATCH' },
    );
  }
  if (missionId && receipt.mission_id && receipt.mission_id !== missionId) {
    throw Object.assign(
      new Error(`RECEIPT_MISSION_MISMATCH: Receipt ${receipt.receipt_id} belongs to mission="${receipt.mission_id}", expected "${missionId}"`),
      { code: 'RECEIPT_MISSION_MISMATCH' },
    );
  }
  if (receipt.node_id && receipt.node_id !== findingNodeId) {
    const boundNode = db.prepare('SELECT node_id, kind FROM exploration_nodes WHERE node_id = ?').get(receipt.node_id);
    if (boundNode && boundNode.kind === 'finding') {
      throw Object.assign(
        new Error(`RECEIPT_ALREADY_BOUND: Receipt ${receipt.receipt_id} is already bound to finding ${boundNode.node_id}`),
        { code: 'RECEIPT_ALREADY_BOUND' },
      );
    }
  }
  return receipt;
}

export function upsertExplorationNode(db, {
  nodeId = null,
  missionId,
  project = '*',
  kind,
  title,
  detail = '',
  status = null,
  priority = 50,
  severity = 'info',
  ownerAgent = null,
  linkedTaskId = null,
  verifiedReceiptId = null,
  dedupeKey = null,
  meta = {},
} = {}) {
  const cleanMission = String(missionId || '').trim().slice(0, 80);
  if (!cleanMission) throw new Error('mission_id is required');
  const cleanKind = String(kind || '').trim();
  if (!VALID_NODE_KINDS.has(cleanKind)) {
    throw new Error(`Invalid exploration node kind "${kind}". Allowed: ${EXPLORATION_NODE_KINDS.join(', ')}`);
  }
  const cleanTitle = String(title || '').trim().slice(0, 220);
  if (!cleanTitle) throw new Error('Node title is required');

  const cleanDedupe = dedupeKey ? String(dedupeKey).trim().slice(0, 120) : null;
  const cleanProj = String(project || '*').trim().slice(0, 120) || '*';
  const cleanDetail = redactArtifactSecrets(String(detail || '')).text.slice(0, 8000);
  const cleanPri = Math.max(0, Math.min(100, Math.round(Number(priority ?? 50))));
  const cleanSev = ['critical', 'high', 'medium', 'low', 'info'].includes(String(severity || 'info')) ? String(severity || 'info') : 'info';
  const now = new Date().toISOString();

  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE;');
  let row;
  try {
    let existing = null;
    if (nodeId) {
      existing = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId));
    } else if (cleanDedupe) {
      existing = db.prepare('SELECT * FROM exploration_nodes WHERE LOWER(project) = ? AND mission_id = ? AND dedupe_key = ?')
        .get(normalizeProjectKey(cleanProj), cleanMission, cleanDedupe);
    }

    if (existing && cleanMission && existing.mission_id && cleanMission !== existing.mission_id) {
      throw Object.assign(
        new Error(`NODE_MISSION_MISMATCH: Existing node ${existing.node_id} belongs to mission="${existing.mission_id}", not "${cleanMission}"`),
        { code: 'NODE_MISSION_MISMATCH' },
      );
    }

    if (existing && project && cleanProj !== '*' && existing.project && existing.project !== '*'
        && normalizeProjectKey(cleanProj) !== normalizeProjectKey(existing.project)) {
      throw Object.assign(
        new Error(`NODE_PROJECT_MISMATCH: Existing node ${existing.node_id} belongs to project="${existing.project}", not "${cleanProj}"`),
        { code: 'NODE_PROJECT_MISMATCH' },
      );
    }

    const effectiveMission = existing?.mission_id || cleanMission;
    const effectiveProj = existing ? (existing.project || cleanProj) : cleanProj;
    const targetStatus = String(status || existing?.status || defaultNodeStatus(cleanKind)).trim();
    const effectiveReceiptId = verifiedReceiptId ?? existing?.verified_receipt_id ?? null;
    let verifiedReceiptRow = null;
    const id = existing?.node_id || (nodeId ? String(nodeId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) : `exp_${cleanKind.slice(0, 3)}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`);

    if (cleanKind === 'finding' && targetStatus === 'verified') {
      verifiedReceiptRow = assertReceiptCompatibleWithFinding(db, {
        findingNodeId: id,
        missionId: effectiveMission,
        project: existing?.project || effectiveProj,
        receiptId: effectiveReceiptId,
      });
    }

    if (existing) {
      db.prepare(`
        UPDATE exploration_nodes
        SET project = ?, kind = ?, title = ?, detail = ?, status = ?, priority = ?, severity = ?,
            owner_agent = COALESCE(?, owner_agent), linked_task_id = COALESCE(?, linked_task_id),
            verified_receipt_id = ?, meta_json = ?, updated_at = ?
        WHERE node_id = ?
      `).run(
        effectiveProj,
        cleanKind,
        cleanTitle,
        cleanDetail,
        targetStatus,
        cleanPri,
        cleanSev,
        ownerAgent || null,
        linkedTaskId || null,
        effectiveReceiptId,
        JSON.stringify(meta && typeof meta === 'object' ? meta : parseJsonSafe(existing.meta_json, {})),
        now,
        id,
      );
    } else {
      db.prepare(`
        INSERT INTO exploration_nodes (
          node_id, mission_id, project, kind, title, detail, status, priority, severity,
          owner_agent, linked_task_id, verified_receipt_id, dedupe_key, meta_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        effectiveMission,
        effectiveProj,
        cleanKind,
        cleanTitle,
        cleanDetail,
        targetStatus,
        cleanPri,
        cleanSev,
        ownerAgent || null,
        linkedTaskId || null,
        effectiveReceiptId,
        cleanDedupe,
        JSON.stringify(meta && typeof meta === 'object' ? meta : {}),
        now,
        now,
      );
    }

    if (verifiedReceiptRow && !verifiedReceiptRow.node_id) {
      const bindRes = db.prepare('UPDATE evidence_receipts SET node_id = ? WHERE receipt_id = ? AND (node_id IS NULL OR node_id = ?)')
        .run(id, verifiedReceiptRow.receipt_id, id);
      if (Number(bindRes.changes || 0) !== 1) {
        throw Object.assign(
          new Error(`RECEIPT_ALREADY_BOUND: Receipt ${verifiedReceiptRow.receipt_id} was claimed concurrently`),
          { code: 'RECEIPT_ALREADY_BOUND' },
        );
      }
    }

    row = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(id));
    logEvent(db, {
      eventType: 'graph.node_upserted',
      actor: ownerAgent || 'collab-hub',
      payload: { node_id: row.node_id, mission_id: row.mission_id, kind: row.kind, status: row.status },
    });
    if (ownTx) db.exec('COMMIT;');
  } catch (err) {
    if (ownTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
    throw err;
  }
  return row;
}

export function linkExplorationNodes(db, { missionId = null, fromNodeId, toNodeId, relation = 'spawns', note = '' } = {}) {
  const cleanRel = String(relation || '').trim();
  if (!VALID_EDGE_RELATIONS.has(cleanRel)) {
    throw new Error(`Invalid exploration relation "${relation}". Allowed: ${EXPLORATION_EDGE_RELATIONS.join(', ')}`);
  }
  const fromNode = db.prepare('SELECT node_id, mission_id FROM exploration_nodes WHERE node_id = ?').get(String(fromNodeId || ''));
  const toNode = db.prepare('SELECT node_id, mission_id FROM exploration_nodes WHERE node_id = ?').get(String(toNodeId || ''));
  if (!fromNode) throw new Error(`From node not found: ${fromNodeId}`);
  if (!toNode) throw new Error(`To node not found: ${toNodeId}`);
  const effectiveMission = missionId || fromNode.mission_id;
  if (fromNode.mission_id !== effectiveMission || toNode.mission_id !== effectiveMission) {
    throw new Error(`Cross-mission edge disallowed (${fromNode.mission_id} vs ${toNode.mission_id})`);
  }

  const edgeId = `ee_${sha256Hex(`${effectiveMission}:${fromNodeId}:${toNodeId}:${cleanRel}`).slice(0, 12)}`;
  const now = new Date().toISOString();
  const cleanNote = redactArtifactSecrets(String(note || '').slice(0, 400)).text;
  db.prepare(`
    INSERT INTO exploration_edges (edge_id, mission_id, from_node_id, to_node_id, relation, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mission_id, from_node_id, to_node_id, relation) DO UPDATE SET note = excluded.note
  `).run(edgeId, effectiveMission, fromNodeId, toNodeId, cleanRel, cleanNote, now);

  return parseExplorationEdgeRow(
    db.prepare('SELECT * FROM exploration_edges WHERE mission_id = ? AND from_node_id = ? AND to_node_id = ? AND relation = ?')
      .get(effectiveMission, fromNodeId, toNodeId, cleanRel),
  );
}

export function anchorNodeToAsset(db, { missionId = null, nodeId, assetId, anchorRole = 'targets' } = {}) {
  const cleanRole = String(anchorRole || 'targets').trim();
  if (!VALID_ANCHOR_ROLES.has(cleanRole)) {
    throw new Error(`Invalid anchor_role "${anchorRole}". Allowed: ${ANCHOR_ROLES.join(', ')}`);
  }
  const node = db.prepare('SELECT node_id, mission_id FROM exploration_nodes WHERE node_id = ?').get(String(nodeId || ''));
  const asset = db.prepare('SELECT asset_id FROM asset_nodes WHERE asset_id = ?').get(String(assetId || ''));
  if (!node) throw new Error(`Exploration node not found: ${nodeId}`);
  if (!asset) throw new Error(`Asset not found: ${assetId}`);

  const effectiveMission = missionId || node.mission_id;
  const anchorId = `anc_${sha256Hex(`${node.node_id}:${asset.asset_id}:${cleanRole}`).slice(0, 12)}`;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO exploration_anchors (anchor_id, mission_id, node_id, asset_id, anchor_role, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(node_id, asset_id, anchor_role) DO NOTHING
  `).run(anchorId, effectiveMission, node.node_id, asset.asset_id, cleanRole, now);

  return parseAnchorRow(
    db.prepare('SELECT * FROM exploration_anchors WHERE node_id = ? AND asset_id = ? AND anchor_role = ?')
      .get(node.node_id, asset.asset_id, cleanRole),
  );
}

export function expireStaleIntentLeases(db, nowIso = new Date().toISOString()) {
  const res = db.prepare(`
    UPDATE exploration_nodes
    SET status = 'open', owner_agent = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE kind = 'intent' AND status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
  `).run(nowIso, nowIso);
  return { expired_count: Number(res.changes || 0), checked_at: nowIso };
}

export function claimIntent(db, { nodeId, ownerAgent, ttlMinutes = 30 } = {}) {
  const cleanOwner = String(ownerAgent || '').trim().slice(0, 64);
  if (!cleanOwner) throw new Error('owner_agent is required to claim an intent');
  const clampedTtl = Math.max(1, Math.min(240, Number(ttlMinutes) || 30));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + clampedTtl * 60 * 1000).toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    expireStaleIntentLeases(db, nowIso);
    const node = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId || ''));
    if (!node) throw Object.assign(new Error(`Intent not found: ${nodeId}`), { code: 'INTENT_NOT_FOUND' });
    if (node.kind !== 'intent') throw new Error(`Node ${nodeId} is kind="${node.kind}", only "intent" nodes can be claimed`);
    if (node.status === 'completed' || node.status === 'cancelled') {
      throw Object.assign(new Error(`Intent ${nodeId} is already terminal (${node.status})`), { code: 'INTENT_TERMINAL' });
    }
    if (node.status === 'claimed' && node.owner_agent && node.owner_agent !== cleanOwner) {
      throw Object.assign(
        new Error(`INTENT_ALREADY_CLAIMED: Intent ${nodeId} is currently claimed by ${node.owner_agent} until ${node.lease_expires_at}`),
        { code: 'INTENT_ALREADY_CLAIMED' },
      );
    }

    db.prepare(`
      UPDATE exploration_nodes
      SET status = 'claimed', owner_agent = ?, lease_expires_at = ?, updated_at = ?
      WHERE node_id = ?
    `).run(cleanOwner, expiresAt, nowIso, node.node_id);
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  const updated = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId)));
  logEvent(db, {
    eventType: 'graph.intent_claimed',
    actor: cleanOwner,
    payload: { node_id: updated.node_id, mission_id: updated.mission_id, lease_expires_at: updated.lease_expires_at },
  });
  return updated;
}

export function recordEvidenceReceipt(db, {
  missionId = null,
  project = '*',
  taskId = null,
  nodeId = null,
  assetId = null,
  kind = 'command_output',
  actor = 'collab-hub',
  summary,
  commandOrRef = '',
  exitCode = null,
  payloadText = '',
} = {}) {
  const cleanKind = String(kind || 'command_output').trim();
  if (!VALID_RECEIPT_KINDS.has(cleanKind)) {
    throw new Error(`Invalid receipt kind "${kind}". Allowed: ${RECEIPT_KINDS.join(', ')}`);
  }
  const sumRed = redactArtifactSecrets(String(summary || '').trim());
  const cleanSummary = sumRed.text.slice(0, 300);
  if (!cleanSummary) throw new Error('Receipt summary is required');

  const cmdRed = redactArtifactSecrets(String(commandOrRef || ''));
  const cleanCmdOrRef = cmdRed.text.slice(0, 500);

  const rawPayload = String(payloadText ?? '');
  const payloadRed = redactArtifactSecrets(rawPayload);
  let boundedText = payloadRed.text;
  if (Buffer.byteLength(boundedText, 'utf8') > MAX_RECEIPT_BYTES) {
    boundedText = Buffer.from(boundedText, 'utf8').subarray(0, MAX_RECEIPT_BYTES).toString('utf8');
  }

  const payloadSha = sha256Hex(boundedText || cleanSummary);
  const receiptId = `rcp_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const now = new Date().toISOString();
  const cleanActor = String(actor || 'collab-hub').trim().slice(0, 64) || 'collab-hub';
  const cleanProj = String(project || '*').trim().slice(0, 120) || '*';

  db.prepare(`
    INSERT INTO evidence_receipts (
      receipt_id, mission_id, project, task_id, node_id, asset_id,
      kind, actor, summary, command_or_ref, exit_code, payload_sha256, payload_text, verified, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    receiptId,
    missionId || null,
    cleanProj,
    taskId || null,
    nodeId || null,
    assetId || null,
    cleanKind,
    cleanActor,
    cleanSummary,
    cleanCmdOrRef,
    exitCode === null || exitCode === undefined ? null : Number(exitCode),
    payloadSha,
    boundedText,
    now,
  );

  const row = parseReceiptRow(db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(receiptId), true);
  logEvent(db, {
    taskId: taskId || null,
    eventType: 'evidence.recorded',
    actor: cleanActor,
    payload: { receipt_id: row.receipt_id, mission_id: row.mission_id, node_id: row.node_id, asset_id: row.asset_id, kind: row.kind, payload_sha256: row.payload_sha256 },
  });
  return { ...row, secrets_redacted: Boolean(sumRed.redacted || cmdRed.redacted || payloadRed.redacted) };
}

export function getEvidenceReceipt(db, receiptId) {
  const row = db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(String(receiptId || ''));
  return parseReceiptRow(row, true);
}

export function listEvidenceReceipts(db, {
  missionId = null,
  project = null,
  nodeId = null,
  assetId = null,
  taskId = null,
  limit = 50,
} = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const conds = [];
  const params = [];
  if (missionId) { conds.push('mission_id = ?'); params.push(String(missionId)); }
  if (project) { conds.push('LOWER(project) = ?'); params.push(normalizeProjectKey(project)); }
  if (nodeId) { conds.push('node_id = ?'); params.push(String(nodeId)); }
  if (assetId) { conds.push('asset_id = ?'); params.push(String(assetId)); }
  if (taskId) { conds.push('task_id = ?'); params.push(String(taskId)); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM evidence_receipts ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, cap).map((r) => parseReceiptRow(r, true));
}

export function verifyFindingWithReceipt(db, { findingNodeId, receiptId, actor = 'collab-hub', note = '' } = {}) {
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE;');
  let updated;
  let receipt;
  let goalRollups;
  try {
    const node = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(findingNodeId || ''));
    if (!node) throw new Error(`Finding node not found: ${findingNodeId}`);
    if (node.kind !== 'finding') throw new Error(`Node ${findingNodeId} is kind="${node.kind}", expected "finding"`);

    receipt = assertReceiptCompatibleWithFinding(db, {
      findingNodeId: node.node_id,
      missionId: node.mission_id,
      project: node.project,
      receiptId,
    });

    const now = new Date().toISOString();
    const meta = parseJsonSafe(node.meta_json, {});
    if (note) meta.verification_note = redactArtifactSecrets(String(note)).text.slice(0, 400);
    meta.verified_by = String(actor || 'collab-hub').slice(0, 64);

    if (!receipt.node_id) {
      const bindRes = db.prepare('UPDATE evidence_receipts SET node_id = ? WHERE receipt_id = ? AND (node_id IS NULL OR node_id = ?)')
        .run(node.node_id, receipt.receipt_id, node.node_id);
      if (Number(bindRes.changes || 0) !== 1) {
        throw Object.assign(
          new Error(`RECEIPT_ALREADY_BOUND: Receipt ${receipt.receipt_id} was claimed concurrently`),
          { code: 'RECEIPT_ALREADY_BOUND' },
        );
      }
    }

    db.prepare(`
      UPDATE exploration_nodes
      SET status = 'verified', verified_receipt_id = ?, meta_json = ?, updated_at = ?
      WHERE node_id = ?
    `).run(receipt.receipt_id, JSON.stringify(meta), now, node.node_id);

    updated = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(node.node_id));
    logEvent(db, {
      eventType: 'evidence.finding_verified',
      actor: String(actor || 'collab-hub'),
      payload: { finding_node_id: updated.node_id, receipt_id: receipt.receipt_id, mission_id: updated.mission_id },
    });
    goalRollups = rollupGoalProgress(db, { missionId: updated.mission_id, project: updated.project });
    if (ownTx) db.exec('COMMIT;');
  } catch (err) {
    if (ownTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
    throw err;
  }
  return {
    finding: updated,
    receipt: parseReceiptRow(db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(receipt.receipt_id), true),
    goal_rollups: goalRollups,
  };
}

export function completeIntent(db, {
  nodeId,
  ownerAgent = null,
  status = 'completed',
  outcomeSummary = '',
  yieldedNodes = [],
  receipt = null,
  force = false,
} = {}) {
  if (typeof force !== 'boolean') {
    throw Object.assign(new Error('force must be a strict boolean'), { code: 'INVALID_FORCE_FLAG' });
  }
  const targetStatus = String(status || 'completed').trim();
  if (!['completed', 'failed', 'cancelled'].includes(targetStatus)) {
    throw new Error(`Invalid intent completion status "${status}". Allowed: completed, failed, cancelled`);
  }

  const now = new Date().toISOString();
  const list = Array.isArray(yieldedNodes) ? yieldedNodes.slice(0, 20) : [];
  let recordedReceipt = null;
  const createdNodes = [];
  let updated = null;
  let goalRollups = [];

  db.exec('BEGIN IMMEDIATE;');
  try {
    expireStaleIntentLeases(db, now);
    const node = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId || ''));
    if (!node) throw Object.assign(new Error(`Intent not found: ${nodeId}`), { code: 'INTENT_NOT_FOUND' });
    if (node.kind !== 'intent') throw new Error(`Node ${nodeId} is kind="${node.kind}", only "intent" nodes can be completed`);

    const cleanCaller = ownerAgent ? String(ownerAgent).trim().slice(0, 64) : '';
    if (node.status === 'claimed' && node.owner_agent && !force) {
      if (!cleanCaller || cleanCaller !== node.owner_agent) {
        throw Object.assign(
          new Error(`INTENT_OWNER_MISMATCH: Intent ${nodeId} is claimed by ${node.owner_agent}, caller="${cleanCaller || 'none'}"`),
          { code: 'INTENT_OWNER_MISMATCH' },
        );
      }
    }

    const effectiveOwner = cleanCaller || node.owner_agent || 'collab-hub';
    const cleanOutcome = redactArtifactSecrets(String(outcomeSummary || '')).text.slice(0, 4000);
    const mergedDetail = cleanOutcome
      ? (node.detail ? `${node.detail}\n\n[Outcome] ${cleanOutcome}` : cleanOutcome)
      : node.detail;

    if (receipt && typeof receipt === 'object' && receipt.summary) {
      recordedReceipt = recordEvidenceReceipt(db, {
        missionId: node.mission_id,
        project: node.project,
        taskId: receipt.task_id || node.linked_task_id || null,
        nodeId: node.node_id,
        assetId: receipt.asset_id || null,
        kind: receipt.kind || 'command_output',
        actor: effectiveOwner,
        summary: receipt.summary,
        commandOrRef: receipt.command_or_ref || receipt.command || '',
        exitCode: receipt.exit_code ?? null,
        payloadText: receipt.payload_text || '',
      });
    }

    const expectedOwner = node.status === 'claimed' ? (cleanCaller || null) : (node.owner_agent || null);
    const casRes = db.prepare(`
      UPDATE exploration_nodes
      SET status = ?, owner_agent = ?, lease_expires_at = NULL, detail = ?,
          verified_receipt_id = COALESCE(?, verified_receipt_id), updated_at = ?
      WHERE node_id = ? AND status = ? AND updated_at = ? AND (owner_agent IS ? OR ? = 1)
    `).run(
      targetStatus,
      effectiveOwner,
      mergedDetail,
      recordedReceipt?.receipt_id || null,
      now,
      node.node_id,
      node.status,
      node.updated_at,
      expectedOwner,
      force ? 1 : 0,
    );
    if (Number(casRes.changes || 0) !== 1) {
      throw Object.assign(
        new Error(`INTENT_CONCURRENT_MODIFICATION: Intent ${node.node_id} was modified concurrently`),
        { code: 'INTENT_CONCURRENT_MODIFICATION' },
      );
    }

    const intentAnchors = db.prepare('SELECT * FROM exploration_anchors WHERE node_id = ?').all(node.node_id).map(parseAnchorRow);

    for (const item of list) {
      if (!item || !item.title || !item.kind) continue;
      const child = upsertExplorationNode(db, {
        missionId: node.mission_id,
        project: node.project,
        kind: item.kind,
        title: item.title,
        detail: item.detail || '',
        status: item.status || null,
        priority: item.priority ?? 50,
        severity: item.severity || 'info',
        ownerAgent: item.owner_agent || (item.kind === 'intent' ? null : effectiveOwner),
        linkedTaskId: item.linked_task_id || node.linked_task_id || null,
        verifiedReceiptId: item.verified_receipt_id || (item.use_receipt && recordedReceipt ? recordedReceipt.receipt_id : null),
        dedupeKey: item.dedupe_key || null,
        meta: item.meta || {},
      });
      const rel = item.kind === 'intent' ? 'spawns' : 'yields';
      linkExplorationNodes(db, { missionId: node.mission_id, fromNodeId: node.node_id, toNodeId: child.node_id, relation: rel });
      for (const anc of intentAnchors) {
        anchorNodeToAsset(db, {
          missionId: node.mission_id,
          nodeId: child.node_id,
          assetId: anc.asset_id,
          anchorRole: item.kind === 'finding' ? 'impacts' : anc.anchor_role,
        });
      }
      if (Array.isArray(item.asset_ids)) {
        for (const aId of item.asset_ids) {
          anchorNodeToAsset(db, {
            missionId: node.mission_id,
            nodeId: child.node_id,
            assetId: aId,
            anchorRole: item.kind === 'finding' ? 'impacts' : 'targets',
          });
        }
      }
      createdNodes.push(child);
    }

    updated = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(node.node_id));
    logEvent(db, {
      eventType: 'graph.intent_completed',
      actor: effectiveOwner,
      payload: { node_id: updated.node_id, mission_id: updated.mission_id, status: updated.status, yielded_count: createdNodes.length },
    });
    goalRollups = rollupGoalProgress(db, { missionId: updated.mission_id, project: updated.project });
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  return {
    intent: updated,
    receipt: recordedReceipt,
    yielded_nodes: createdNodes,
    goal_rollups: goalRollups,
  };
}

export function computeAssetCoverage(db, { project = null, missionId = null, limit = 5000 } = {}) {
  const assetRes = readAssetNodes(db, { project, limit });
  const assets = assetRes.assets;
  const projLow = project ? normalizeProjectKey(project) : null;

  const anchorRows = (() => {
    const conds = [];
    const params = [];
    if (missionId) { conds.push('a.mission_id = ?'); params.push(String(missionId)); }
    if (projLow) { conds.push('LOWER(n.project) = ? AND LOWER(ast.project) = ?'); params.push(projLow, projLow); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    return db.prepare(`
      SELECT a.* FROM exploration_anchors a
      JOIN exploration_nodes n ON n.node_id = a.node_id
      JOIN asset_nodes ast ON ast.asset_id = a.asset_id
      ${where}
    `).all(...params).map(parseAnchorRow);
  })();

  const nodeRows = (() => {
    const conds = [];
    const params = [];
    if (missionId) { conds.push('mission_id = ?'); params.push(String(missionId)); }
    if (projLow) { conds.push('LOWER(project) = ?'); params.push(projLow); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    return db.prepare(`SELECT * FROM exploration_nodes ${where}`).all(...params).map(parseExplorationNodeRow);
  })();

  const receiptRows = (() => {
    const conds = [];
    const params = [];
    if (missionId) { conds.push('mission_id = ?'); params.push(String(missionId)); }
    if (projLow) { conds.push('LOWER(project) = ?'); params.push(projLow); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    return db.prepare(`SELECT receipt_id, asset_id, node_id FROM evidence_receipts ${where}`).all(...params);
  })();

  const nodeMap = new Map(nodeRows.map((n) => [n.node_id, n]));
  const anchorsByAsset = new Map();
  for (const a of anchorRows) {
    if (!anchorsByAsset.has(a.asset_id)) anchorsByAsset.set(a.asset_id, []);
    anchorsByAsset.get(a.asset_id).push(a);
  }
  const receiptsByAsset = new Map();
  for (const r of receiptRows) {
    if (!r.asset_id) continue;
    receiptsByAsset.set(r.asset_id, (receiptsByAsset.get(r.asset_id) || 0) + 1);
  }

  let inScopeAssets = 0;
  let coveredAssets = 0;
  let inProgressAssets = 0;
  let flaggedAssets = 0;
  let unexploredAssets = 0;
  const byKind = {};

  const enriched = assets.map((asset) => {
    const ancs = anchorsByAsset.get(asset.asset_id) || [];
    const linkedNodes = ancs.map((a) => nodeMap.get(a.node_id)).filter(Boolean);
    const directReceipts = receiptsByAsset.get(asset.asset_id) || 0;

    const hasFlagged = linkedNodes.some((n) => n.kind === 'finding' && ['hypothesis', 'verified'].includes(n.status));
    const hasCovered = directReceipts > 0 || linkedNodes.some(
      (n) => (n.kind === 'intent' && n.status === 'completed') || (n.kind === 'fact' && n.status === 'active'),
    );
    const hasInProgress = linkedNodes.some(
      (n) => ['intent', 'goal'].includes(n.kind) && ['open', 'claimed', 'in_progress'].includes(n.status),
    );

    let coverageStatus = 'unexplored';
    if (hasFlagged) coverageStatus = 'flagged';
    else if (hasCovered) coverageStatus = 'covered';
    else if (hasInProgress) coverageStatus = 'in_progress';

    if (asset.scope_status !== 'out_of_scope') {
      inScopeAssets += 1;
      if (coverageStatus === 'flagged') flaggedAssets += 1;
      else if (coverageStatus === 'covered') coveredAssets += 1;
      else if (coverageStatus === 'in_progress') inProgressAssets += 1;
      else unexploredAssets += 1;
    }

    if (!byKind[asset.kind]) byKind[asset.kind] = { total: 0, covered: 0, flagged: 0, in_progress: 0, unexplored: 0 };
    byKind[asset.kind].total += 1;
    byKind[asset.kind][coverageStatus] += 1;

    return {
      ...asset,
      coverage_status: coverageStatus,
      anchored_nodes_count: linkedNodes.length,
      receipt_count: directReceipts,
    };
  });

  const coveragePct = inScopeAssets > 0 ? Math.round(((coveredAssets + flaggedAssets) / inScopeAssets) * 100) : 0;

  return {
    project: project || null,
    mission_id: missionId || null,
    total_assets: assetRes.total_assets,
    returned_assets: assets.length,
    truncated: Boolean(assetRes.assets_truncated),
    in_scope_assets: inScopeAssets,
    covered_assets: coveredAssets,
    in_progress_assets: inProgressAssets,
    flagged_assets: flaggedAssets,
    unexplored_assets: unexploredAssets,
    coverage_pct: coveragePct,
    by_kind: byKind,
    assets: enriched,
  };
}

export function getMissionGraph(db, { missionId = null, project = null, limit = 200 } = {}) {
  expireStaleIntentLeases(db);
  const cap = Math.max(1, Math.min(500, Number(limit) || 200));
  const projLow = project ? normalizeProjectKey(project) : null;

  const missions = projLow
    ? db.prepare(`
        SELECT mission_id, project, COUNT(*) AS node_count, MAX(updated_at) AS updated_at
        FROM exploration_nodes
        WHERE LOWER(project) = ?
        GROUP BY mission_id, project
        ORDER BY updated_at DESC
        LIMIT 30
      `).all(projLow)
    : db.prepare(`
        SELECT mission_id, project, COUNT(*) AS node_count, MAX(updated_at) AS updated_at
        FROM exploration_nodes
        GROUP BY mission_id, project
        ORDER BY updated_at DESC
        LIMIT 30
      `).all();

  if (missionId && projLow) {
    const missionProjects = db.prepare('SELECT DISTINCT LOWER(project) AS proj FROM exploration_nodes WHERE mission_id = ?')
      .all(String(missionId))
      .map((r) => r.proj);
    if (missionProjects.length > 0 && !missionProjects.includes(projLow)) {
      throw Object.assign(
        new Error(`CROSS_PROJECT_MISSION_MISMATCH: Mission "${missionId}" does not belong to project "${project}"`),
        { code: 'CROSS_PROJECT_MISSION_MISMATCH' },
      );
    }
  }

  const activeMissionId = missionId || missions[0]?.mission_id || null;
  const assetGraph = listAssets(db, { project, limit: Math.max(cap, 1000) });

  const nodes = activeMissionId
    ? (projLow
      ? db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ? AND LOWER(project) = ? ORDER BY priority DESC, created_at ASC LIMIT ?')
        .all(activeMissionId, projLow, cap).map(parseExplorationNodeRow)
      : db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ? ORDER BY priority DESC, created_at ASC LIMIT ?')
        .all(activeMissionId, cap).map(parseExplorationNodeRow))
    : [];
  const edges = activeMissionId
    ? (projLow
      ? db.prepare(`
          SELECT e.* FROM exploration_edges e
          JOIN exploration_nodes n1 ON n1.node_id = e.from_node_id
          JOIN exploration_nodes n2 ON n2.node_id = e.to_node_id
          WHERE e.mission_id = ? AND LOWER(n1.project) = ? AND LOWER(n2.project) = ?
          ORDER BY e.created_at ASC LIMIT ?
        `).all(activeMissionId, projLow, projLow, cap * 2).map(parseExplorationEdgeRow)
      : db.prepare('SELECT * FROM exploration_edges WHERE mission_id = ? ORDER BY created_at ASC LIMIT ?').all(activeMissionId, cap * 2).map(parseExplorationEdgeRow))
    : [];
  const anchors = activeMissionId
    ? (projLow
      ? db.prepare(`
          SELECT a.* FROM exploration_anchors a
          JOIN exploration_nodes n ON n.node_id = a.node_id
          JOIN asset_nodes ast ON ast.asset_id = a.asset_id
          WHERE a.mission_id = ? AND LOWER(n.project) = ? AND LOWER(ast.project) = ?
          ORDER BY a.created_at ASC LIMIT ?
        `).all(activeMissionId, projLow, projLow, cap * 2).map(parseAnchorRow)
      : db.prepare('SELECT * FROM exploration_anchors WHERE mission_id = ? ORDER BY created_at ASC LIMIT ?').all(activeMissionId, cap * 2).map(parseAnchorRow))
    : [];
  const receipts = listEvidenceReceipts(db, { missionId: activeMissionId, project, limit: 60 });
  const coverage = computeAssetCoverage(db, { project, missionId: activeMissionId });

  return {
    mission_id: activeMissionId,
    missions,
    assets: assetGraph.assets,
    asset_edges: assetGraph.edges,
    assets_truncated: Boolean(assetGraph.assets_truncated),
    edges_truncated: Boolean(assetGraph.edges_truncated),
    nodes,
    edges,
    anchors,
    receipts,
    coverage,
  };
}

export function rollupGoalProgress(db, { missionId, project = null } = {}) {
  if (!missionId) return [];
  const cleanMission = String(missionId);
  const projLow = project ? normalizeProjectKey(project) : null;
  const allNodes = (projLow
    ? db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ? AND LOWER(project) = ?').all(cleanMission, projLow)
    : db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ?').all(cleanMission)
  ).map(parseExplorationNodeRow);
  const goals = allNodes.filter((n) => n.kind === 'goal');
  if (goals.length === 0) return [];

  const allEdges = projLow
    ? db.prepare(`
        SELECT e.* FROM exploration_edges e
        JOIN exploration_nodes n1 ON n1.node_id = e.from_node_id
        JOIN exploration_nodes n2 ON n2.node_id = e.to_node_id
        WHERE e.mission_id = ? AND e.relation IN ('spawns', 'yields')
          AND LOWER(n1.project) = ? AND LOWER(n2.project) = ?
      `).all(cleanMission, projLow, projLow)
    : db.prepare(`
        SELECT e.* FROM exploration_edges e
        JOIN exploration_nodes n1 ON n1.node_id = e.from_node_id
        JOIN exploration_nodes n2 ON n2.node_id = e.to_node_id
        WHERE e.mission_id = ? AND e.relation IN ('spawns', 'yields')
          AND LOWER(n1.project) = LOWER(n2.project)
      `).all(cleanMission);
  const adj = new Map();
  for (const e of allEdges) {
    if (!adj.has(e.from_node_id)) adj.set(e.from_node_id, []);
    adj.get(e.from_node_id).push(e.to_node_id);
  }
  const nodeById = new Map(allNodes.map((n) => [n.node_id, n]));
  const now = new Date().toISOString();
  const out = [];

  for (const g of goals) {
    const goalProjLow = normalizeProjectKey(g.project || '*') || '*';
    const visited = new Set([g.node_id]);
    const queue = [g.node_id];
    const reachableIntents = [];
    const reachableFindings = [];

    while (queue.length > 0) {
      const curId = queue.shift();
      for (const nxtId of (adj.get(curId) || [])) {
        if (visited.has(nxtId)) continue;
        visited.add(nxtId);
        const nxt = nodeById.get(nxtId);
        if (!nxt) continue;
        if ((normalizeProjectKey(nxt.project || '*') || '*') !== goalProjLow) continue;
        if (nxt.kind === 'intent') reachableIntents.push(nxt);
        else if (nxt.kind === 'finding') reachableFindings.push(nxt);
        queue.push(nxtId);
      }
    }

    const total = reachableIntents.length;
    const completed = reachableIntents.filter((i) => i.status === 'completed').length;
    const claimed = reachableIntents.filter((i) => i.status === 'claimed').length;
    const failed = reachableIntents.filter((i) => i.status === 'failed').length;
    const open = reachableIntents.filter((i) => i.status === 'open').length;
    const unverifiedFindings = reachableFindings.filter((f) => f.status === 'hypothesis').length;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

    let nextStatus = g.status;
    if (g.status !== 'cancelled' && total > 0) {
      if (completed === total && unverifiedFindings === 0) {
        nextStatus = 'achieved';
      } else if (failed === total) {
        nextStatus = 'failed';
      } else if (completed > 0 || claimed > 0 || failed > 0 || unverifiedFindings > 0) {
        nextStatus = 'in_progress';
      } else {
        nextStatus = 'open';
      }
    }

    const nextMeta = {
      ...(g.meta && typeof g.meta === 'object' ? g.meta : {}),
      progress: { total, completed, claimed, failed, open, pct, unverified_findings: unverifiedFindings },
    };
    db.prepare('UPDATE exploration_nodes SET status = ?, meta_json = ?, updated_at = ? WHERE node_id = ? AND LOWER(project) = ?')
      .run(nextStatus, JSON.stringify(nextMeta), now, g.node_id, goalProjLow);

    if (nextStatus === 'achieved' && g.status !== 'achieved') {
      logEvent(db, {
        eventType: 'graph.goal_achieved',
        actor: 'collab-hub',
        payload: { mission_id: cleanMission, project: g.project, goal_id: g.node_id, completed, total },
      });
    }
    out.push({
      goal_id: g.node_id,
      project: g.project,
      status: nextStatus,
      previous_status: g.status,
      progress: nextMeta.progress,
    });
  }
  return out;
}

function matchAssetTokens(asset, queries = []) {
  const idLow = String(asset.asset_id || '').toLowerCase();
  const refLow = String(asset.ref_path || '').toLowerCase();
  const nameLow = String(asset.name || '').toLowerCase();
  return queries.some((q) => {
    const clean = String(q || '').trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!clean) return false;
    return idLow === clean || refLow === clean || nameLow === clean || refLow.endsWith(`/${clean}`);
  });
}

/**
 * Aider-inspired Personalized PageRank across the Engineering Asset Graph.
 */
export function rankAssetsPageRank(db, {
  project = null,
  focusAssets = [],
  damping = 0.85,
  iterations = 20,
  limit = 50,
} = {}) {
  const queries = Array.isArray(focusAssets) ? focusAssets : [focusAssets].filter(Boolean);
  const d = Math.max(0.5, Math.min(0.95, Number(damping) || 0.85));
  const iters = Math.max(5, Math.min(50, Math.round(Number(iterations) || 20)));
  const cap = Math.max(1, Math.min(500, Number(limit) || 50));
  const compute = () => computePageRank(db, project, queries, d, iters, cap);
  if ((project !== null && typeof project !== 'string') || !queries.every(q => typeof q === 'string')) return compute();
  return cachedGraphQuery(db, JSON.stringify(['rank', project, queries, d, iters, cap]), compute);
}

function computePageRank(db, project, focusQueries, d, iters, cap) {
  const { assets, edges, assets_truncated, edges_truncated, truncated } = readAssetGraph(db, { project, limit: 5000, edgeLimit: 100000 }, true);
  const coverage = computeAssetCoverage(db, { project, limit: 5000 });
  const covMap = new Map(coverage.assets.map((a) => [a.asset_id, a.coverage_status]));
  const n = assets.length;
  if (n === 0) return { project: project || null, total_ranked: 0, focus_matched: 0, truncated: false, assets: [] };

  const idxById = new Map(assets.map((a, idx) => [a.asset_id, idx]));
  const outNeighbors = Array.from({ length: n }, () => []);
  const inDegree = new Array(n).fill(0);
  const structuralRelations = new Set(['depends_on', 'verifies', 'exposes', 'reads_writes']);

  for (const e of edges) {
    if (!structuralRelations.has(e.relation)) continue;
    const u = idxById.get(e.from_asset_id);
    const v = idxById.get(e.to_asset_id);
    if (u === undefined || v === undefined || u === v) continue;
    outNeighbors[u].push(v);
    inDegree[v] += 1;
  }

  const focusIdx = [];
  for (let i = 0; i < n; i += 1) {
    if (focusQueries.length > 0 && matchAssetTokens(assets[i], focusQueries)) focusIdx.push(i);
  }

  const personal = new Array(n).fill(focusIdx.length > 0 ? 0.15 / n : 1 / n);
  if (focusIdx.length > 0) {
    const boost = 0.85 / focusIdx.length;
    for (const fi of focusIdx) personal[fi] += boost;
  }

  let rank = new Array(n).fill(1 / n);

  for (let step = 0; step < iters; step += 1) {
    const next = new Array(n).fill(0);
    let danglingMass = 0;
    for (let u = 0; u < n; u += 1) {
      const outs = outNeighbors[u];
      if (outs.length === 0) {
        danglingMass += rank[u];
      } else {
        const share = (d * rank[u]) / outs.length;
        for (const v of outs) next[v] += share;
      }
    }
    for (let i = 0; i < n; i += 1) {
      next[i] += (1 - d + d * danglingMass) * personal[i];
    }
    rank = next;
  }

  const ranked = assets
    .map((a, i) => ({
      asset_id: a.asset_id,
      project: a.project,
      kind: a.kind,
      name: a.name,
      ref_path: a.ref_path,
      rank_score: Number(rank[i].toFixed(4)),
      in_degree: inDegree[i],
      out_degree: outNeighbors[i].length,
      coverage_status: covMap.get(a.asset_id) || 'unexplored',
      exports: Array.isArray(a.meta?.exports) ? a.meta.exports : [],
    }))
    .sort((a, b) => (b.rank_score - a.rank_score) || (b.in_degree - a.in_degree) || a.asset_id.localeCompare(b.asset_id))
    .slice(0, cap);

  return {
    project: project || null,
    total_ranked: assets.length,
    focus_matched: focusIdx.length,
    assets_truncated: Boolean(assets_truncated),
    edges_truncated: Boolean(edges_truncated),
    truncated: Boolean(truncated),
    assets: ranked,
  };
}

/**
 * Compute engineering Blast Radius for proposed changes to target assets:
 * direct/transitive dependents (`depends_on`), exposed API endpoints (`exposes`),
 * touched SQL tables (`reads_writes`), and required test files (`verifies`).
 */
export function computeBlastRadius(db, { project = null, targetAssets = [], maxDepth = 4 } = {}) {
  const queries = Array.isArray(targetAssets) ? targetAssets.filter(Boolean) : [targetAssets].filter(Boolean);
  if (queries.length === 0) {
    throw new Error('target_assets must contain at least one asset_id, ref_path, or name');
  }

  const depthCap = Math.max(1, Math.min(8, Math.round(Number(maxDepth) || 4)));
  const compute = () => traverseBlastRadius(db, project, queries, depthCap);
  if ((project !== null && typeof project !== 'string') || !queries.every(q => typeof q === 'string')) return compute();
  return cachedGraphQuery(db, JSON.stringify(['blast', project, queries, depthCap]), compute);
}

function traverseBlastRadius(db, project, queries, depthCap) {
  const { assets, edges, assets_truncated, edges_truncated, truncated } = readAssetGraph(db, { project, limit: 5000, edgeLimit: 100000 }, true);
  const assetById = new Map(assets.map((a) => [a.asset_id, a]));
  const targets = assets.filter((a) => matchAssetTokens(a, queries));
  if (targets.length === 0) {
    throw new Error(`No matching assets found for target_assets=${JSON.stringify(queries)}`);
  }

  const reverseDepends = new Map();
  const forwardProvides = new Map();
  const verifiers = new Map();
  for (const e of edges) {
    if (e.relation === 'depends_on') {
      if (!reverseDepends.has(e.to_asset_id)) reverseDepends.set(e.to_asset_id, []);
      reverseDepends.get(e.to_asset_id).push(e.from_asset_id);
    } else if (e.relation === 'exposes' || e.relation === 'reads_writes') {
      if (!forwardProvides.has(e.from_asset_id)) forwardProvides.set(e.from_asset_id, []);
      forwardProvides.get(e.from_asset_id).push(e.to_asset_id);
    } else if (e.relation === 'verifies') {
      if (!verifiers.has(e.to_asset_id)) verifiers.set(e.to_asset_id, []);
      verifiers.get(e.to_asset_id).push(e.from_asset_id);
    }
  }

  const visited = new Set(targets.map((t) => t.asset_id));
  const bfsQueue = targets.map((t) => ({ id: t.asset_id, depth: 0 }));
  const directDependents = [];
  const transitiveDependents = [];

  for (let i = 0; i < bfsQueue.length; i++) {
    const cur = bfsQueue[i];
    if (cur.depth >= depthCap) continue;
    const callers = reverseDepends.get(cur.id) || [];
    for (const cid of callers) {
      if (visited.has(cid)) continue;
      visited.add(cid);
      const asset = assetById.get(cid);
      if (!asset) continue;
      const nextDepth = cur.depth + 1;
      if (nextDepth === 1) directDependents.push(asset);
      else transitiveDependents.push(asset);
      bfsQueue.push({ id: cid, depth: nextDepth });
    }
  }

  const endpointIds = new Set();
  const tableIds = new Set();
  const testIds = new Set();
  for (const id of visited) {
    const self = assetById.get(id);
    if (self?.kind === 'endpoint') endpointIds.add(id);
    if (self?.kind === 'table') tableIds.add(id);
    if (self?.kind === 'test') testIds.add(id);

    for (const pid of (forwardProvides.get(id) || [])) {
      const pa = assetById.get(pid);
      if (pa?.kind === 'endpoint') endpointIds.add(pid);
      else if (pa?.kind === 'table') tableIds.add(pid);
    }
    for (const tid of (verifiers.get(id) || [])) {
      const ta = assetById.get(tid);
      if (ta?.kind === 'test') testIds.add(tid);
    }
  }

  const affectedEndpoints = [...endpointIds].map((id) => assetById.get(id)).filter(Boolean);
  const affectedTables = [...tableIds].map((id) => assetById.get(id)).filter(Boolean);
  const requiredTests = [...testIds].map((id) => assetById.get(id)).filter(Boolean);
  const totalImpacted = directDependents.length + transitiveDependents.length + affectedEndpoints.length + affectedTables.length;

  let blastRiskLevel = 'low';
  if (totalImpacted >= 10 || affectedTables.length >= 2) blastRiskLevel = 'critical';
  else if (totalImpacted >= 5 || affectedEndpoints.length >= 2) blastRiskLevel = 'high';
  else if (totalImpacted >= 2 || requiredTests.length >= 1) blastRiskLevel = 'medium';

  return {
    project: project || targets[0]?.project || null,
    targets,
    direct_dependents: directDependents,
    transitive_dependents: transitiveDependents,
    affected_endpoints: affectedEndpoints,
    affected_tables: affectedTables,
    required_tests: requiredTests,
    total_impacted: totalImpacted,
    blast_risk_level: blastRiskLevel,
    assets_truncated: Boolean(assets_truncated),
    edges_truncated: Boolean(edges_truncated),
    truncated: Boolean(truncated),
  };
}

export function distillGraphContext(db, { missionId = null, project = null, focusFiles = [], maxChars = 1800 } = {}) {
  const cap = Math.max(256, Math.min(8000, Number(maxChars) || 1800));
  const g = getMissionGraph(db, { missionId, project, limit: 150 });
  const rankProj = project ?? g.assets?.[0]?.project ?? null;
  const ranked = rankAssetsPageRank(db, {
    project: rankProj,
    focusAssets: focusFiles,
    limit: 6,
  }).assets
    .filter((a) => a.kind !== 'repo')
    .sort((a, b) => (b.rank_score - a.rank_score) || String(a.ref_path || a.name).localeCompare(String(b.ref_path || b.name)))
    .slice(0, 5);
  const goals = g.nodes.filter((n) => n.kind === 'goal');
  const intents = g.nodes.filter((n) => n.kind === 'intent' && ['open', 'claimed'].includes(n.status));
  const findings = g.nodes.filter((n) => n.kind === 'finding');
  const facts = g.nodes.filter((n) => n.kind === 'fact').slice(0, 6);
  const unexplored = g.coverage.assets.filter((a) => a.coverage_status === 'unexplored' && a.kind !== 'repo').slice(0, 6);

  const lines = [
    `[Dual-Graph Distilled Context${g.mission_id ? ` | mission=${g.mission_id}` : ''}${project ? ` | project=${project}` : ''}]`,
  ];

  if (ranked.length) {
    lines.push('- Key Structural Assets (PageRank):');
    for (const ra of ranked) {
      const ex = ra.exports?.length ? ` [exports: ${ra.exports.slice(0, 4).join(', ')}]` : '';
      lines.push(`  * ${ra.kind}:${ra.ref_path || ra.name} (rank=${ra.rank_score})${ex}`);
    }
  }
  if (goals.length) {
    lines.push('- Active Goals:');
    for (const gl of goals.slice(0, 4)) lines.push(`  * [${gl.status}] ${gl.title} (${gl.node_id})`);
  }
  if (findings.length) {
    const seenFindings = new Set();
    lines.push('- Findings:');
    for (const fn of findings) {
      const key = `${fn.severity}:${fn.status}:${String(fn.title || '').trim().toLowerCase()}`;
      if (seenFindings.has(key)) continue;
      seenFindings.add(key);
      if (seenFindings.size > 6) break;
      const proof = fn.verified_receipt_id ? `verified:${fn.verified_receipt_id}` : fn.status;
      lines.push(`  * [${fn.severity}/${proof}] ${fn.title} (${fn.node_id})`);
    }
  }
  if (facts.length) {
    const seenFacts = new Set();
    const factLines = [];
    for (const fc of facts) {
      const cleanFact = String(fc.title || '').replace(/\s+/g, ' ').trim();
      if (!cleanFact || seenFacts.has(cleanFact.toLowerCase())) continue;
      seenFacts.add(cleanFact.toLowerCase());
      factLines.push(`  * ${cleanFact}`);
    }
    if (factLines.length) lines.push('- Verified Facts:', ...factLines);
  }
  if (intents.length) {
    lines.push('- Open / Claimed Intents:');
    for (const it of intents.slice(0, 6)) {
      lines.push(`  * [${it.status}${it.owner_agent ? `@${it.owner_agent}` : ''}] p${it.priority} ${it.title} (${it.node_id})`);
    }
  }
  lines.push(`- Asset Coverage: ${g.coverage.coverage_pct}% (${g.coverage.covered_assets} covered, ${g.coverage.flagged_assets} flagged, ${g.coverage.in_progress_assets} in_progress, ${g.coverage.unexplored_assets} unexplored / ${g.coverage.in_scope_assets} in-scope)`);
  if (unexplored.length) {
    const uniqUnexplored = [...new Set(unexplored.map((u) => `${u.kind}:${u.ref_path || u.name}`))];
    lines.push(`- Unexplored Assets: ${uniqUnexplored.join(', ')}`);
  }

  const clean = redactArtifactSecrets(lines.join('\n')).text;
  if (clean.length <= cap) return clean;
  return `${clean.slice(0, Math.max(0, cap - 16))}\n... [truncated]`;
}

const ARCH_COMPLEXITY_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.go']);
const ARCH_TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)\/|(?:\.test|\.spec)\.[^.]+$/i;

function findCyclesKosaraju(nodesMap, adjMap) {
  const nodes = [...nodesMap.keys()].sort();
  if (nodes.length === 0) return [];

  const visited = new Set();
  const order = [];
  for (const start of nodes) {
    if (visited.has(start)) continue;
    const stack = [[start, 0]];
    visited.add(start);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const neighbors = adjMap.get(top[0]) || [];
      if (top[1] < neighbors.length) {
        const nxt = neighbors[top[1]];
        top[1] += 1;
        if (!visited.has(nxt) && nodesMap.has(nxt)) {
          visited.add(nxt);
          stack.push([nxt, 0]);
        }
      } else {
        order.push(top[0]);
        stack.pop();
      }
    }
  }

  const revAdj = new Map();
  for (const [u, outs] of adjMap.entries()) {
    for (const v of outs) {
      if (!revAdj.has(v)) revAdj.set(v, []);
      revAdj.get(v).push(u);
    }
  }

  const visited2 = new Set();
  const cycles = [];
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const start = order[i];
    if (visited2.has(start)) continue;
    const comp = [];
    const stack = [start];
    visited2.add(start);
    while (stack.length > 0) {
      const cur = stack.pop();
      comp.push(cur);
      for (const prev of (revAdj.get(cur) || [])) {
        if (!visited2.has(prev)) {
          visited2.add(prev);
          stack.push(prev);
        }
      }
    }
    const selfLoop = comp.length === 1 && (adjMap.get(comp[0]) || []).includes(comp[0]);
    if (comp.length >= 2 || selfLoop) {
      const labels = comp.map((id) => nodesMap.get(id) || id).sort();
      cycles.push({ files: labels, length: labels.length });
    }
  }
  return cycles.sort((a, b) => b.length - a.length || a.files[0].localeCompare(b.files[0])).slice(0, 20);
}

function collectArchSourceFiles(rootDir, maxFiles = 200) {
  const results = [];
  const cap = Math.max(1, Math.min(800, Math.trunc(Number(maxFiles) || 200)));
  let realRoot;
  try { realRoot = (fs.realpathSync.native || fs.realpathSync)(rootDir); } catch { return { files: results, truncated: false }; }

  function walk(dir) {
    if (results.length > cap) return;
    let entries = [];
    try {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      const curReal = (fs.realpathSync.native || fs.realpathSync)(dir);
      const curRel = path.relative(realRoot, curReal);
      if (curRel === '..' || curRel.startsWith(`..${path.sep}`) || path.isAbsolute(curRel)) return;
      entries = fs.readdirSync(curReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch { return; }
    for (const ent of entries) {
      if (results.length > cap) return;
      if (ent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, ent.name);
      const relPosix = path.relative(rootDir, fullPath).replaceAll('\\', '/');
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name) || ent.name.startsWith('.') || ARCH_TEST_PATH_RE.test(`${relPosix}/`)) continue;
        walk(fullPath);
        continue;
      }
      if (!ent.isFile() || ARCH_TEST_PATH_RE.test(relPosix)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!ARCH_COMPLEXITY_EXTS.has(ext)) continue;
      const readRes = readContainedRegularFileBounded(realRoot, fullPath, 256 * 1024);
      if (!readRes || readRes.size > 256 * 1024 || readRes.text.includes('\0')) continue;
      results.push({ fullPath, relPosix, ext, text: readRes.text });
    }
  }

  walk(rootDir);
  return { files: results.slice(0, cap), truncated: results.length > cap };
}

const ARCH_CODE_TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[A-Za-z_$][\w$]*|[0-9][\w.]*|=>|\+\+|--|&&|\|\||\?\?|\?\.|[^\s]/y;
const ARCH_TEMPLATE_TOKEN = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))+|`|\$\{|\\/y;
const ARCH_REGEX_LITERAL = /\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/iy;
const ARCH_PREFIX_WORD = /^(?:return|case|throw|in|of|typeof|void|delete|new|else|do|yield|await)$/;
const ARCH_DECISION = /^(?:if|for|while|case|catch|&&|\|\||\?)$/;

// Track token lines and delimiter pairs once. Template text is opaque, interpolations are code.
function architectureJsTokens(source) {
  const tokens = [], stack = [];
  let inTemplate = false, canStartRegex = true, line = 1, pos = 0;
  while (pos < source.length) {
    const scanner = inTemplate ? ARCH_TEMPLATE_TOKEN : ARCH_CODE_TOKEN;
    scanner.lastIndex = pos;
    const match = scanner.exec(source);
    if (!match) break;
    let raw = match[0], value = raw, opens = '', closes = '';
    if (!inTemplate && raw === '/' && canStartRegex) {
      ARCH_REGEX_LITERAL.lastIndex = pos;
      const regex = ARCH_REGEX_LITERAL.exec(source);
      if (regex) { raw = regex[0]; value = 'literal'; }
    }
    const startLine = line;
    for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) === 10) line++;
    pos += raw.length;
    if (inTemplate) {
      if (raw === '`') { closes = 'template'; value = ')'; }
      else if (raw === '${') { opens = 'interpolation'; value = '('; }
      else continue;
      inTemplate = false;
    } else if (/^\s|^\/\/|^\/\*/.test(raw)) {
      continue;
    } else if (raw === '`') {
      opens = 'template'; value = '('; inTemplate = true;
    } else if (raw.startsWith('"') || raw.startsWith("'")) {
      value = 'literal';
    } else if (raw === '(' || raw === '[' || raw === '{') {
      opens = raw;
    } else if (raw === ')' || raw === ']' || raw === '}') {
      closes = raw === ')' ? '(' : raw === ']' ? '[' : '{';
      if (raw === '}' && stack.at(-1)?.kind === 'interpolation') {
        closes = 'interpolation'; value = ')'; inTemplate = true;
      }
    }
    const index = tokens.length;
    tokens.push({ value, line: startLine, endLine: line });
    if (opens) stack.push({ kind: opens, index });
    const pair = closes && stack.at(-1)?.kind === closes ? stack.pop() : null;
    if (pair) tokens[pair.index].end = index;
    const afterControl = closes === '(' && pair && /^(?:if|while|for|with)$/.test(tokens[pair.index - 1]?.value);
    canStartRegex = afterControl || ARCH_PREFIX_WORD.test(value) ||
      (!/^[\w$]|^(?:\+\+|--|[)\]}])$/.test(value));
  }
  return tokens;
}

function scanJsHotspots(fileObj, complexityThreshold, maxFunctionLines) {
  const tokens = architectureJsTokens(fileObj.text);
  const hotspots = [];
  const word = (i) => tokens[i]?.value;
  for (let i = 0; i < tokens.length; i++) {
    let head = i;
    if (word(head) === 'export') head++;
    if (word(head) === 'default') head++;
    if (word(head) === 'async') head++;
    const declaration = word(head) === 'function';
    if (!declaration && !/^(?:const|let|var)$/.test(word(head))) continue;
    const name = word(head + 1);
    if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    let body = head + 2;
    if (!declaration) {
      if (word(body++) !== '=') continue;
      if (word(body) === 'async' && word(body + 1) !== '=>') body++;
    }
    if (word(body) === '(' && tokens[body].end !== undefined) body = tokens[body].end + 1;
    else if (!declaration && word(body + 1) === '=>') body++;
    else continue;
    if (word(body) === ':') {
      // Skip a TypeScript return annotation, including a balanced object type before the body.
      body++;
      while (body < tokens.length && ![';', '=>'].includes(word(body))) {
        if (word(body) === '{' && !['{', '=>', '&', '|'].includes(word(tokens[body].end + 1))) break;
        body = (tokens[body].end ?? body) + 1;
      }
    }
    if (!declaration && word(body++) !== '=>') continue;
    let end = body;
    if (word(body) === '{') {
      end = tokens[body].end;
      if (end === undefined) continue;
    } else if (declaration || !tokens[body]) {
      continue;
    } else {
      // A concise arrow may return a multiline call, grouped expression, array or template.
      while (tokens[end]) {
        end = tokens[end].end ?? end;
        const next = tokens[end + 1];
        if (!next || /^[;,)\]}]$/.test(next.value)) break;
        if (next.line > tokens[end].endLine &&
            !/^(?:[.?:+\-*/%=&|]|&&|\|\||\?\?|\?\.)$/.test(next.value) &&
            !/^(?:[?:+\-*/%=&|]|&&|\|\||\?\?)$/.test(word(end))) break;
        end++;
      }
    }
    const lines = tokens[end].endLine - tokens[i].line + 1;
    let cyclomatic = 1;
    for (let j = i; j <= end; j++) if (ARCH_DECISION.test(word(j))) cyclomatic++;
    if (cyclomatic >= complexityThreshold || lines >= maxFunctionLines) {
      hotspots.push({ file: fileObj.relPosix, name, start_line: tokens[i].line, lines, cyclomatic });
    }
    i = end;
  }
  return hotspots;
}

function scanFunctionHotspots(fileObj, complexityThreshold, maxFunctionLines) {
  const hotspots = [];
  if (fileObj.ext === '.py') {
    const lines = fileObj.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(lines[i]);
      if (!m) continue;
      const baseIndent = m[1].length;
      let endIdx = i;
      let decisions = 0;
      for (let j = i + 1; j < lines.length; j += 1) {
        const trimmed = lines[j].trim();
        if (!trimmed || trimmed.startsWith('#')) { endIdx = j; continue; }
        const curIndent = (lines[j].match(/^([ \t]*)/) || ['', ''])[1].length;
        if (curIndent <= baseIndent) break;
        endIdx = j;
        const hits = lines[j].match(/\b(?:if|elif|for|while|except|and|or)\b/g);
        if (hits) decisions += hits.length;
      }
      const span = endIdx - i + 1;
      const cyclomatic = 1 + decisions;
      if (cyclomatic >= complexityThreshold || span >= maxFunctionLines) {
        hotspots.push({ file: fileObj.relPosix, name: m[2], start_line: i + 1, lines: span, cyclomatic });
      }
    }
    return hotspots;
  }

  return scanJsHotspots(fileObj, complexityThreshold, maxFunctionLines);
}

function detectDuplicateBlocks(files, dupBlockLines = 8) {
  const windowSize = Math.max(4, Math.min(20, Number(dupBlockLines) || 8));
  const seen = new Map();
  for (const f of files) {
    const rawLines = f.text.split(/\r?\n/);
    const normLines = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const norm = rawLines[i].trim().replace(/\s+/g, ' ');
      if (!norm || norm.length <= 2) continue;
      if (/^(?:\/\/|\/\*|\*|#|\{|\}|\);|\]|import\s+|from\s+|export\s+\{)/.test(norm)) continue;
      normLines.push({ line: i + 1, norm });
    }
    if (normLines.length < windowSize) continue;
    for (let idx = 0; idx <= normLines.length - windowSize; idx += 1) {
      const slice = normLines.slice(idx, idx + windowSize);
      const joined = slice.map((s) => s.norm).join('\n');
      if (joined.length < 160) continue;
      const hash = sha256Hex(joined).slice(0, 16);
      if (!seen.has(hash)) {
        seen.set(hash, { sample: slice[0].norm.slice(0, 90), occurrences: [] });
      }
      const bucket = seen.get(hash);
      const last = bucket.occurrences[bucket.occurrences.length - 1];
      const lineNum = slice[0].line;
      if (!last || last.file !== f.relPosix || (lineNum - last.line) >= windowSize) {
        bucket.occurrences.push({ file: f.relPosix, line: lineNum });
      }
    }
  }
  const duplicates = [];
  for (const [hash, info] of seen.entries()) {
    if (info.occurrences.length < 2) continue;
    duplicates.push({
      hash,
      block_lines: windowSize,
      occurrences_count: info.occurrences.length,
      locations: info.occurrences.slice(0, 5),
      sample: info.sample,
    });
  }
  return duplicates.sort((a, b) => b.occurrences_count - a.occurrences_count || a.hash.localeCompare(b.hash)).slice(0, 15);
}

/**
 * Analyze structural codebase health (circular imports, cyclomatic complexity hotspots,
 * duplicated code blocks, and high fan-out god modules) with zero runtime dependencies.
 */
export function analyzeArchitectureHealth(db = null, options = {}) {
  if (!db || options.projectDir) return computeArchitectureHealth(db, options);
  // Indexed-only health uses the project and no filesystem inputs.
  const project = normalizeProjectKey(options.project || 'workspace');
  return cachedGraphQuery(db, JSON.stringify(['health', project]), () => computeArchitectureHealth(db, options));
}

function computeArchitectureHealth(db, {
  project = null,
  projectDir = null,
  workspaceRoot = WORKSPACE_ROOT,
  extraRoots = undefined,
  maxFiles = 200,
  complexityThreshold = 18,
  maxFunctionLines = 120,
  dupBlockLines = 8,
  persistScan = true,
} = {}) {
  let resolvedDir = null;
  if (projectDir) {
    resolvedDir = resolveProjectDir(projectDir, { requireSubdir: false, workspaceRoot, extraRoots }).windows;
  }
  const projName = normalizeProjectKey(project || (resolvedDir ? path.basename(resolvedDir) : 'workspace'));
  const nodesMap = new Map();
  const adjMap = new Map();
  let scannedFilesList = [];
  let dependencyGraphTruncated = false;

  if (resolvedDir) {
    // The index may describe a previous checkout. Use one set of files for both
    // structural findings and code metrics whenever the caller supplies a directory.
    if (db && persistScan && !db.__collabHubSnapshot) {
      const indexed = db.prepare('SELECT 1 FROM asset_nodes WHERE LOWER(project) = ? LIMIT 1').get(projName);
      if (!indexed) scanProjectAssets(db, { projectDir: resolvedDir, project: projName, maxFiles, workspaceRoot, extraRoots });
    }
    ensureKernelPacksBooted();
    const { modulePath: goModulePath } = readGoModulePath(resolvedDir);
    const scan = collectArchSourceFiles(resolvedDir, maxFiles);
    scannedFilesList = scan.files;
    dependencyGraphTruncated = scan.truncated;
    const moduleByPath = new Map();
    for (const { relPosix } of scannedFilesList) {
      nodesMap.set(relPosix, relPosix);
      moduleByPath.set(relPosix.toLowerCase(), { asset_id: relPosix, ref_path: relPosix, kind: 'module' });
    }
    for (const { relPosix, ext, text } of scannedFilesList) {
      const dependencies = [];
      for (const spec of extractCodeAssets(text, ext).relativeImports) {
        const target = resolveRelativeImportAsset(relPosix, spec, moduleByPath, goModulePath);
        if (target) dependencies.push(target.asset_id);
      }
      adjMap.set(relPosix, dependencies);
    }
  } else if (db) {
    const graph = readAssetGraph(db, { project: projName, limit: 500 }, true);
    dependencyGraphTruncated = graph.truncated;
    for (const asset of graph.assets) {
      nodesMap.set(asset.asset_id, asset.ref_path || asset.name);
      adjMap.set(asset.asset_id, []);
    }
    for (const edge of graph.edges) {
      if (edge.relation === 'depends_on' && nodesMap.has(edge.from_asset_id) && nodesMap.has(edge.to_asset_id)) {
        adjMap.get(edge.from_asset_id).push(edge.to_asset_id);
      }
    }
  }

  const circularDependencies = findCyclesKosaraju(nodesMap, adjMap);
  const highFanOutModules = [];
  for (const [id, outs] of adjMap.entries()) {
    const uniqOuts = new Set(outs);
    if (uniqOuts.size >= 12) {
      highFanOutModules.push({ file: nodesMap.get(id) || id, out_degree: uniqOuts.size });
    }
  }
  highFanOutModules.sort((a, b) => b.out_degree - a.out_degree || a.file.localeCompare(b.file));

  const hotspots = scannedFilesList
    .flatMap((f) => scanFunctionHotspots(f, complexityThreshold, maxFunctionLines))
    .sort((a, b) => b.cyclomatic - a.cyclomatic || b.lines - a.lines)
    .slice(0, 15);
  const duplicates = scannedFilesList.length >= 2
    ? detectDuplicateBlocks(scannedFilesList, dupBlockLines)
    : [];

  let penalty = 0;
  penalty += Math.min(36, circularDependencies.length * 12);
  penalty += Math.min(25, hotspots.length * 6);
  penalty += Math.min(18, duplicates.length * 5);
  penalty += Math.min(12, highFanOutModules.length * 4);
  const healthScore = Math.max(0, 100 - penalty);
  const grade = healthScore >= 90 ? 'A' : healthScore >= 80 ? 'B' : healthScore >= 70 ? 'C' : healthScore >= 55 ? 'D' : 'F';

  const recommendations = [];
  if (circularDependencies.length > 0) {
    recommendations.push(`Break ${circularDependencies.length} circular module dependency cycle(s) via shared interface/helper extraction.`);
  }
  if (hotspots.length > 0) {
    recommendations.push(`Split ${hotspots.length} high-complexity/long function(s) (top: ${hotspots[0].file}:${hotspots[0].start_line} ${hotspots[0].name}(), cyclomatic=${hotspots[0].cyclomatic}).`);
  }
  if (duplicates.length > 0) {
    recommendations.push(`Deduplicate ${duplicates.length} repeated ${dupBlockLines}+ line code block(s) into shared helpers.`);
  }
  if (highFanOutModules.length > 0) {
    recommendations.push(`Reduce high outgoing coupling on ${highFanOutModules.slice(0, 3).map((m) => `${m.file}(${m.out_degree})`).join(', ')}.`);
  }
  if (recommendations.length === 0) {
    recommendations.push('Architecture graph is acyclic with zero complexity or duplication hotspots detected.');
  }

  return {
    project: projName,
    project_dir: resolvedDir,
    dependency_graph_source: resolvedDir ? 'working_tree' : (db ? 'asset_index' : 'none'),
    dependency_graph_truncated: dependencyGraphTruncated,
    scanned_files: resolvedDir ? scannedFilesList.length : nodesMap.size,
    health_score: healthScore,
    grade,
    circular_count: circularDependencies.length,
    hotspot_count: hotspots.length,
    duplicate_count: duplicates.length,
    high_fanout_count: highFanOutModules.length,
    circular_dependencies: circularDependencies,
    hotspots,
    duplicates,
    high_fanout_modules: highFanOutModules.slice(0, 10),
    recommendations,
  };
}
