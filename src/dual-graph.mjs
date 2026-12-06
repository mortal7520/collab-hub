/**
 * CollabHub v9.0 — Dual-Graph Engine & Verifiable Evidence Receipts (`src/dual-graph.mjs`)
 * Shared Engineering Asset Graph, Per-Mission Exploration Graph, SHA-256 Receipts,
 * Personalized PageRank, Blast Radius, and Architecture Health Analyzer (zero runtime npm deps).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeArchitectureHealthWithDeps } from './arch-health.mjs';
import { redactArtifactSecrets } from './artifacts.mjs';
import { WORKSPACE_ROOT, loadPolicy, resolveProjectDir } from './config.mjs';
import { getGraphReadVersion, getPreparedStmt, logEvent } from './db.mjs';
import { cachedGraphQuery } from './graph-query-cache.mjs';
import { readGraphAnalysisIndex, selectAnalysisAssets } from './graph-analysis-index.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';
import { makeError, nowIso, runInTx, sha256Hex } from './kernel/util.mjs';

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
const MAX_GO_MOD_BYTES = 64 * 1024;
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '_site', '.next', 'coverage', '.venv', '__pycache__']);
const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs']);
const JS_EXTRACT_EXTS = new Set(['.js', '.mjs', '.ts', '.tsx', '.jsx']);
const SETTLE_WINDOW_NS = 120_000_000n;
const EXTRACTION_BUDGET_BYTES = 16 * 1024 * 1024;

const SETTLED_FILE_READ_CACHE = new Map();
const JS_EXTRACTIONS = new WeakMap();
const SCAN_SNAPSHOT_CACHE = new WeakMap();

function parseJsonObj(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' ? p : fallback;
  } catch { return fallback; }
}

const defaultNodeStatus = (k) => (k === 'fact' || k === 'hint' ? 'active' : k === 'finding' ? 'hypothesis' : 'open');
const normalizeProjectKey = (project) => String(project || '').trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const normProjectForAssetKey = (project) => normalizeProjectKey(project || '*').replaceAll('\\', '/').replace(/\/+$/, '') || '*';

const parseAssetRow = (r) => r && ({
  asset_id: r.asset_id, project: r.project, asset_key: r.asset_key, kind: r.kind, name: r.name,
  ref_path: r.ref_path || '', parent_asset_id: r.parent_asset_id || null, scope_status: r.scope_status || 'in_scope',
  meta: parseJsonObj(r.meta_json, {}), created_at: r.created_at, updated_at: r.updated_at,
});
const parseAssetEdgeRow = (r) => r && ({
  edge_id: r.edge_id, from_asset_id: r.from_asset_id, to_asset_id: r.to_asset_id,
  relation: r.relation, meta: parseJsonObj(r.meta_json, {}), created_at: r.created_at,
});
const parseExplorationNodeRow = (r) => r && ({
  node_id: r.node_id, mission_id: r.mission_id, project: r.project, kind: r.kind, title: r.title,
  detail: r.detail || '', status: r.status, priority: Number(r.priority ?? 50), severity: r.severity || 'info',
  owner_agent: r.owner_agent || null, lease_expires_at: r.lease_expires_at || null,
  linked_task_id: r.linked_task_id || null, verified_receipt_id: r.verified_receipt_id || null,
  dedupe_key: r.dedupe_key || null, meta: parseJsonObj(r.meta_json, {}), created_at: r.created_at, updated_at: r.updated_at,
});
const parseExplorationEdgeRow = (r) => r && ({
  edge_id: r.edge_id, mission_id: r.mission_id, from_node_id: r.from_node_id, to_node_id: r.to_node_id,
  relation: r.relation, note: r.note || '', created_at: r.created_at,
});
const parseAnchorRow = (r) => r && ({
  anchor_id: r.anchor_id, mission_id: r.mission_id, node_id: r.node_id, asset_id: r.asset_id,
  anchor_role: r.anchor_role || 'targets', created_at: r.created_at,
});
const parseReceiptRow = (r, includePayload = true) => r && ({
  receipt_id: r.receipt_id, mission_id: r.mission_id || null, project: r.project || '*',
  task_id: r.task_id || null, node_id: r.node_id || null, asset_id: r.asset_id || null,
  kind: r.kind, actor: r.actor || 'collab-hub', summary: r.summary, command_or_ref: r.command_or_ref || '',
  exit_code: r.exit_code ?? null, payload_sha256: r.payload_sha256, verified: Boolean(r.verified), created_at: r.created_at,
  ...(includePayload ? { payload_text: r.payload_text || '' } : {}),
});

export function canonicalAssetKey(project, kind, ref) {
  const cleanRef = String(ref || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  return `${normProjectForAssetKey(project)}::${String(kind || '').trim().toLowerCase()}::${cleanRef}`;
}

function allocateFreeAssetId(db, assetKey) {
  let candidate = `ast_${sha256Hex(assetKey).slice(0, 12)}`;
  for (let salt = 1; ; salt += 1) {
    const held = getPreparedStmt(db, 'SELECT asset_key FROM asset_nodes WHERE asset_id = ?').get(candidate);
    if (!held || held.asset_key === assetKey) return candidate;
    candidate = `ast_${sha256Hex(`${assetKey}#${salt}`).slice(0, 12)}`;
  }
}

function buildWhere(filters) {
  const conds = [], params = [];
  for (const [sql, ...vals] of filters) { conds.push(sql); params.push(...vals); }
  return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
}

export function upsertAsset(db, {
  project = '*', kind, name, refPath = '', parentAssetId = null,
  scopeStatus = 'in_scope', meta = {}, allowTruncatedMigration = false,
} = {}) {
  const cleanKind = String(kind || '').trim();
  if (!VALID_ASSET_KINDS.has(cleanKind)) throw new Error(`Invalid asset kind "${kind}". Allowed: ${ASSET_KINDS.join(', ')}`);
  const cleanScope = String(scopeStatus || 'in_scope').trim();
  if (!VALID_SCOPE_STATUSES.has(cleanScope)) throw new Error(`Invalid scope_status "${scopeStatus}". Allowed: ${ASSET_SCOPE_STATUSES.join(', ')}`);
  const cleanName = String(name || '').trim().slice(0, 180);
  if (!cleanName) throw new Error('Asset name is required');
  const cleanProj = String(project || '*').trim().slice(0, 120) || '*';
  const cleanRef = String(refPath || cleanName).trim().replaceAll('\\', '/').slice(0, 4096);
  const assetKey = canonicalAssetKey(cleanProj, cleanKind, cleanRef);
  const legacyProj = cleanProj.toLowerCase().replaceAll('\\', '/').replace(/\/+$/, '') || '*';
  const legacyRef = cleanRef.replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const legacyAssetKey = `${legacyProj}::${cleanKind.toLowerCase()}::${legacyRef}`;
  const now = nowIso();
  const metaJson = JSON.stringify(meta && typeof meta === 'object' ? meta : {});
  const cleanProjNorm = normProjectForAssetKey(cleanProj);

  const migrateAssetIdentity = (assetId) => getPreparedStmt(db, `
    UPDATE asset_nodes
    SET asset_key = ?, name = ?, ref_path = ?, parent_asset_id = COALESCE(?, parent_asset_id), scope_status = ?, meta_json = ?, updated_at = ?
    WHERE asset_id = ?
  `).run(assetKey, cleanName, cleanRef, parentAssetId || null, cleanScope, metaJson, now, assetId);

  const row = runInTx(db, () => {
    let existingByKey = getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key = ?').get(assetKey);
    if (existingByKey && normProjectForAssetKey(existingByKey.project) !== cleanProjNorm) {
      const ownerCanonicalKey = canonicalAssetKey(existingByKey.project, existingByKey.kind, existingByKey.ref_path || existingByKey.name);
      let evacKey = ownerCanonicalKey;
      if (evacKey === existingByKey.asset_key || getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_key = ?').get(evacKey)) {
        evacKey = `${ownerCanonicalKey}::legacy::${existingByKey.asset_id}`;
        for (let suffix = 1; evacKey === existingByKey.asset_key || getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_key = ?').get(evacKey); suffix += 1) {
          evacKey = `${ownerCanonicalKey}::legacy::${existingByKey.asset_id}#${suffix}`;
        }
      }
      getPreparedStmt(db, 'UPDATE asset_nodes SET asset_key = ?, updated_at = ? WHERE asset_id = ?').run(evacKey, now, existingByKey.asset_id);
      existingByKey = null;
    }

    let migratedLegacy = false;
    if (!existingByKey && legacyAssetKey !== assetKey) {
      const legacyRow = getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key = ?').get(legacyAssetKey);
      if (legacyRow && normProjectForAssetKey(legacyRow.project) === cleanProjNorm) {
        migrateAssetIdentity(legacyRow.asset_id);
        migratedLegacy = true;
      }
    }
    if (!existingByKey && !migratedLegacy && allowTruncatedMigration && cleanRef.length > 320) {
      const truncRef = cleanRef.slice(0, 320);
      const truncKey = canonicalAssetKey(cleanProj, cleanKind, truncRef);
      const truncLegacyKey = `${legacyProj}::${cleanKind.toLowerCase()}::${truncRef.replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()}`;
      const truncCandidates = getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key IN (?, ?)').all(truncKey, truncLegacyKey)
        .filter((r) => normProjectForAssetKey(r.project) === cleanProjNorm && r.kind === cleanKind && String(r.ref_path || '').length === 320);
      if (truncCandidates.length === 1) {
        const fullSiblings = getPreparedStmt(db, 'SELECT project, ref_path FROM asset_nodes WHERE LOWER(project) = ? AND kind = ? AND LENGTH(ref_path) > 320').all(cleanProjNorm, cleanKind)
          .filter((r) => normProjectForAssetKey(r.project) === cleanProjNorm && canonicalAssetKey(cleanProj, cleanKind, String(r.ref_path || '').slice(0, 320)) === truncKey);
        if (fullSiblings.length === 0) {
          migrateAssetIdentity(truncCandidates[0].asset_id);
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
          name = excluded.name, ref_path = excluded.ref_path, parent_asset_id = COALESCE(excluded.parent_asset_id, asset_nodes.parent_asset_id),
          scope_status = excluded.scope_status, meta_json = excluded.meta_json, updated_at = excluded.updated_at
      `).run(targetAssetId, cleanProj, assetKey, cleanKind, cleanName, cleanRef, parentAssetId || null, cleanScope, metaJson, now, now);
    }
    return parseAssetRow(getPreparedStmt(db, 'SELECT * FROM asset_nodes WHERE asset_key = ?').get(assetKey));
  });

  logEvent(db, { eventType: 'graph.asset_upserted', actor: 'collab-hub', payload: { asset_id: row.asset_id, project: row.project, kind: row.kind, ref_path: row.ref_path } });
  return row;
}

function writeAssetEdge(db, fromAssetId, toAssetId, relation, metaJson) {
  const edgeId = `ae_${sha256Hex(`${fromAssetId}:${toAssetId}:${relation}`).slice(0, 12)}`;
  getPreparedStmt(db, `
    INSERT INTO asset_edges (edge_id, from_asset_id, to_asset_id, relation, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(from_asset_id, to_asset_id, relation) DO UPDATE SET meta_json = excluded.meta_json
  `).run(edgeId, fromAssetId, toAssetId, relation, metaJson, nowIso());
}

export function linkAssets(db, { fromAssetId, toAssetId, relation = 'contains', meta = {}, preserveManual = false } = {}) {
  const cleanRel = String(relation || '').trim();
  if (!VALID_ASSET_RELATIONS.has(cleanRel)) throw new Error(`Invalid asset relation "${relation}". Allowed: ${ASSET_EDGE_RELATIONS.join(', ')}`);
  if (!fromAssetId || !toAssetId) throw new Error('from_asset_id and to_asset_id are required');
  if (!getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_id = ?').get(fromAssetId)) throw new Error(`Source asset not found: ${fromAssetId}`);
  if (!getPreparedStmt(db, 'SELECT asset_id FROM asset_nodes WHERE asset_id = ?').get(toAssetId)) throw new Error(`Target asset not found: ${toAssetId}`);
  if (preserveManual) {
    const existingEdge = getPreparedStmt(db, 'SELECT * FROM asset_edges WHERE from_asset_id = ? AND to_asset_id = ? AND relation = ?').get(fromAssetId, toAssetId, cleanRel);
    if (existingEdge && parseJsonObj(existingEdge.meta_json, {}).scanner_owned !== true) return parseAssetEdgeRow(existingEdge);
  }
  writeAssetEdge(db, fromAssetId, toAssetId, cleanRel, JSON.stringify(meta && typeof meta === 'object' ? meta : {}));
  return parseAssetEdgeRow(getPreparedStmt(db, 'SELECT * FROM asset_edges WHERE from_asset_id = ? AND to_asset_id = ? AND relation = ?').get(fromAssetId, toAssetId, cleanRel));
}

function linkScannedAssets(db, fromAssetId, toAssetId, relation) {
  const edge = getPreparedStmt(db, `
    SELECT source.asset_id AS source_id, target.asset_id AS target_id, edge.from_asset_id AS existing, edge.meta_json
    FROM (SELECT ? AS src, ? AS dst, ? AS rel) AS requested
    LEFT JOIN asset_nodes AS source ON source.asset_id = requested.src
    LEFT JOIN asset_nodes AS target ON target.asset_id = requested.dst
    LEFT JOIN asset_edges AS edge ON edge.from_asset_id = requested.src AND edge.to_asset_id = requested.dst AND edge.relation = requested.rel
  `).get(fromAssetId, toAssetId, relation);
  if (!edge.source_id) throw new Error(`Source asset not found: ${fromAssetId}`);
  if (!edge.target_id) throw new Error(`Target asset not found: ${toAssetId}`);
  if (edge.existing != null && parseJsonObj(edge.meta_json, {}).scanner_owned !== true) return;
  writeAssetEdge(db, fromAssetId, toAssetId, relation, '{"scanner_owned":true}');
}

export const listAssets = (db, options = {}) => readAssetGraph(db, options, false);

function readAssetNodes(db, { project = null, kind = null, limit = 200, measure = null }) {
  const cap = Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 200)));
  const filters = [];
  if (project) filters.push(['LOWER(project) = ?', normalizeProjectKey(project)]);
  if (kind) filters.push(['kind = ?', String(kind).trim()]);
  const { where, params } = buildWhere(filters);
  const assetRows = db.prepare(`SELECT * FROM asset_nodes ${where} ORDER BY updated_at DESC, asset_id ASC LIMIT ?`).all(...params, cap + 1);
  const assetsTruncated = assetRows.length > cap;
  if (assetsTruncated) assetRows.pop();
  const totalAssets = assetsTruncated ? Number(db.prepare(`SELECT COUNT(*) AS c FROM asset_nodes ${where}`).get(...params).c) : assetRows.length;
  if (measure) {
    for (const r of assetRows) {
      measure.bytes += 96 + 2 * (r.meta_json.length + r.asset_key.length + r.name.length + (r.ref_path?.length || 0) + r.project.length + (r.asset_id?.length || 0));
    }
  }
  return { assets: assetRows.map(parseAssetRow), total_assets: totalAssets, assets_truncated: assetsTruncated };
}

function readAssetGraph(db, { project = null, kind = null, limit = 200, edgeLimit = 10000, measure = null }, linksOnly) {
  const { assets, total_assets: totalAssets, assets_truncated: assetsTruncated } = readAssetNodes(db, { project, kind, limit, measure });
  const edgeCap = Math.max(1, Math.min(100000, Math.trunc(Number(edgeLimit) || 10000)));
  const projLow = project ? normalizeProjectKey(project) : null;
  const idSet = new Set(assets.map((a) => a.asset_id));
  const sub = 'SELECT asset_id FROM asset_nodes WHERE LOWER(project) = ?';
  const edgeFrom = projLow ? `FROM asset_edges e WHERE e.from_asset_id IN (${sub}) AND +e.to_asset_id IN (${sub})` : 'FROM asset_edges e';
  const edgeParams = projLow ? [projLow, projLow] : [];
  const rawEdges = db.prepare(`SELECT ${linksOnly ? 'e.from_asset_id, e.to_asset_id, e.relation' : 'e.*'} ${edgeFrom} ORDER BY e.created_at DESC, e.rowid ASC LIMIT ?`).all(...edgeParams, edgeCap + 1);
  const edgesTruncated = rawEdges.length > edgeCap;
  if (edgesTruncated) rawEdges.pop();
  const totalEdges = edgesTruncated ? Number(db.prepare(`SELECT COUNT(*) AS c ${edgeFrom}`).get(...edgeParams).c) : rawEdges.length;
  const visibleEdges = rawEdges.filter((e) => idSet.has(e.from_asset_id) && idSet.has(e.to_asset_id));
  return {
    assets, edges: linksOnly ? visibleEdges : visibleEdges.map(parseAssetEdgeRow),
    total_assets: totalAssets, total_edges: totalEdges,
    assets_truncated: assetsTruncated, edges_truncated: edgesTruncated, truncated: assetsTruncated || edgesTruncated,
  };
}

function classifyFileAssetKind(relPath) {
  const norm = relPath.toLowerCase(), base = path.posix.basename(norm), ext = path.posix.extname(norm);
  if (norm.startsWith('test/') || norm.startsWith('tests/') || norm.includes('/__tests__/') || /\.(?:test|spec)\.[a-z0-9]+$/i.test(base)) return 'test';
  if (norm.startsWith('.github/workflows/') && (ext === '.yml' || ext === '.yaml')) return 'workflow';
  if (ext === '.md' || ext === '.mdx' || ext === '.txt') return 'doc';
  if (base === 'package.json' || base === 'dockerfile' || ext === '.json' || ext === '.yml' || ext === '.yaml' || ext === '.toml') return 'config';
  if (CODE_EXTENSIONS.has(ext) || ext === '.html' || ext === '.css' || ext === '.sh' || ext === '.ps1') return 'module';
  return null;
}

function settledStatKey(lst) {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  if ((nowNs - lst.ctimeNs) < SETTLE_WINDOW_NS || (nowNs - lst.mtimeNs) < SETTLE_WINDOW_NS) return null;
  return `${lst.dev}:${lst.ino}:${lst.size}:${lst.mtimeNs}:${lst.ctimeNs}`;
}

function readContainedRegularFileBounded(realRoot, fullPath, maxBytes, verifiedDirReal = null) {
  try {
    const lst = fs.lstatSync(fullPath, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const rp = fs.realpathSync.native || fs.realpathSync;
    const parentReal = verifiedDirReal || rp(path.dirname(fullPath));
    if (!verifiedDirReal) {
      const pRel = path.relative(realRoot, parentReal);
      if (pRel === '..' || pRel.startsWith(`..${path.sep}`) || path.isAbsolute(pRel)) return null;
    }
    const openPath = path.join(parentReal, path.basename(fullPath));
    const statKey = verifiedDirReal ? settledStatKey(lst) : null;
    if (statKey) {
      const hit = SETTLED_FILE_READ_CACHE.get(`${openPath}\0${maxBytes}`);
      if (hit && hit.statKey === statKey) return hit.value;
    }
    const fd = fs.openSync(openPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const fstat = fs.fstatSync(fd, { bigint: true });
      if (!fstat.isFile() || fstat.dev !== lst.dev || fstat.ino !== lst.ino) return null;
      const postRel = path.relative(realRoot, rp(openPath));
      if (postRel === '..' || postRel.startsWith(`..${path.sep}`) || path.isAbsolute(postRel)) return null;
      const size = Number(fstat.size) || 0;
      let res;
      if (size <= 0) {
        res = { text: '', size: 0, truncated: false, digest: sha256Hex('') };
      } else {
        const len = Math.min(maxBytes, size), buf = Buffer.allocUnsafe(len);
        let totalRead = 0;
        while (totalRead < len) {
          const n = fs.readSync(fd, buf, totalRead, len - totalRead, totalRead);
          if (n <= 0) break;
          totalRead += n;
        }
        const text = buf.toString('utf8', 0, totalRead);
        res = { text, size, truncated: size > maxBytes || totalRead < len, digest: sha256Hex(text) };
      }
      if (statKey && fstat.ctimeNs === lst.ctimeNs && fstat.mtimeNs === lst.mtimeNs && fstat.size === lst.size) {
        if (SETTLED_FILE_READ_CACHE.size >= 4096) SETTLED_FILE_READ_CACHE.delete(SETTLED_FILE_READ_CACHE.keys().next().value);
        SETTLED_FILE_READ_CACHE.set(`${openPath}\0${maxBytes}`, { statKey, value: res });
      }
      return res;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function decodeGoInterpretedString(inner) {
  const bytes = [];
  const pushUtf8 = (str) => { for (const b of Buffer.from(str, 'utf8')) bytes.push(b); };
  const escMap = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"' };
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\') { pushUtf8(inner[i]); continue; }
    const nx = inner[i + 1];
    if (nx === undefined) return null;
    if (nx === 'x') {
      const hex = inner.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16)); i += 3;
    } else if (nx === 'u' || nx === 'U') {
      const len = nx === 'u' ? 4 : 8, hex = inner.slice(i + 2, i + 2 + len);
      if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      pushUtf8(String.fromCodePoint(cp)); i += 1 + len;
    } else if (/[0-7]/.test(nx)) {
      const oct = inner.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(oct)) return null;
      const v = parseInt(oct, 8);
      if (v > 255) return null;
      bytes.push(v); i += 3;
    } else if (Object.prototype.hasOwnProperty.call(escMap, nx)) {
      pushUtf8(escMap[nx]); i += 1;
    } else return null;
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeGoModuleDirective(text) {
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const m = /^module\s+(?:"((?:\\.|[^"\\\r\n])+)"|`([^`\r\n]+)`|([^\s]+))/.exec(line);
    if (!m) continue;
    if (m[1] !== undefined) { const d = decodeGoInterpretedString(m[1]); return d ? d.trim() || null : null; }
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
    try { hasGoMod = fs.lstatSync(goModPath).isFile(); }
    catch (err) { return { modulePath: null, incomplete: err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' }; }
    if (!hasGoMod) return { modulePath: null, incomplete: false };
    const realRoot = (fs.realpathSync.native || fs.realpathSync)(projectRoot);
    const res = readContainedRegularFileBounded(realRoot, goModPath, MAX_GO_MOD_BYTES);
    if (!res || res.truncated) return { modulePath: res ? decodeGoModuleDirective(res.text) : null, incomplete: true };
    return { modulePath: decodeGoModuleDirective(res.text), incomplete: false };
  } catch { return { modulePath: null, incomplete: true }; }
}

const stripJsCommentsForScan = (src) => src.replace(
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g,
  (m) => (m[0] === '/' ? m.replace(/[^\r\n]/g, ' ') : m),
);

function extractCodeAssets(content, fileExt = '') {
  const endpoints = new Set(), tables = new Set(), exports = new Set(), relativeImports = new Set();
  const normExt = String(fileExt || '').trim().toLowerCase();
  const scanSrc = (JS_EXTRACT_EXTS.has(normExt) || normExt === '.cjs' || normExt === '.mts' || normExt === '.cts')
    ? stripJsCommentsForScan(content) : content;

  for (const re of [/(?:url\.pathname|pathname)\s*===\s*['"](\/[A-Za-z0-9_/:.-]+)['"]/g, /\.(?:get|post|put|patch|delete)\(\s*['"](\/[A-Za-z0-9_/:.-]+)['"]/gi]) {
    for (let m; (m = re.exec(scanSrc)) !== null;) if (m[1] && m[1].length <= 140) endpoints.add(m[1]);
  }
  const tableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi;
  for (let m; (m = tableRe.exec(scanSrc)) !== null;) if (m[1]) tables.add(m[1]);

  for (const re of [/export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g, /export\s+(?:const|let|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g, /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/gm, /^class\s+([A-Za-z_][A-Za-z0-9_]*)/gm]) {
    for (let m; (m = re.exec(scanSrc)) !== null;) if (m[1] && exports.size < 60) exports.add(m[1]);
  }
  if (normExt !== '.go') {
    for (const re of [/(?:import|export)\s+[^'"]*?\s+from\s+['"]((?:\.|@\/|~\/)[^'"]+)['"]/g, /import\s+['"]((?:\.|@\/|~\/)[^'"]+)['"]/g, /require\(\s*['"]((?:\.|@\/|~\/)[^'"]+)['"]\s*\)/g, /from\s+(\.+[A-Za-z0-9_.]*)\s+import/g]) {
      for (let m; (m = re.exec(scanSrc)) !== null;) if (m[1]) relativeImports.add(m[1]);
    }
  }
  let providerDetached = false;
  if (normExt === '.py' || normExt === '.rs' || normExt === '.go') {
    const poly = callCapabilitySync('code-graph:extract-polyglot', { source_text: content, ext: normExt }, { fallback: { specifiers: [], detached: true } });
    if (poly?.detached === true) providerDetached = true;
    for (const sp of Array.isArray(poly?.specifiers) ? poly.specifiers : []) relativeImports.add(sp);
  }
  return { endpoints: [...endpoints], tables: [...tables], exports: [...exports], relativeImports: [...relativeImports], providerDetached };
}

function extractScannedCode(db, text, ext, precomputedDigest = null) {
  if (!JS_EXTRACT_EXTS.has(ext)) return extractCodeAssets(text, ext);
  let cache = JS_EXTRACTIONS.get(db);
  if (!cache) { cache = { entries: new Map(), sourceBytes: 0 }; JS_EXTRACTIONS.set(db, cache); }
  const key = `${ext}:${precomputedDigest || sha256Hex(text)}`;
  const existing = cache.entries.get(key);
  if (existing) { cache.entries.delete(key); cache.entries.set(key, existing); return existing.value; }
  const value = extractCodeAssets(text, ext);
  const bytes = text.length * 2;
  if (bytes > EXTRACTION_BUDGET_BYTES) return value;
  while (cache.entries.size >= 1024 || cache.sourceBytes + bytes > EXTRACTION_BUDGET_BYTES) {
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
  const polyResolved = callCapabilitySync('code-graph:resolve-specifier', { from_rel_posix: fromRelPosix, specifier: cleanSpec, module_by_path: scannedMap, go_module_path: goModulePath }, { fallback: null });
  if (polyResolved?.asset) return polyResolved.asset;
  if (cleanSpec.startsWith('.') && !cleanSpec.includes('/')) {
    const pyDots = cleanSpec.match(/^(\.+)(.*)$/);
    if (pyDots) cleanSpec = `${'../'.repeat(Math.max(0, pyDots[1].length - 1)) || './'}${pyDots[2].replaceAll('.', '/')}`;
  }
  const baseDir = path.posix.dirname(fromRelPosix);
  const raw = path.posix.normalize(baseDir === '.' ? cleanSpec : `${baseDir}/${cleanSpec}`);
  for (const suffix of ['', '.mjs', '.js', '.ts', '.tsx', '.jsx', '.py', '/index.mjs', '/index.js', '/index.ts']) {
    const hit = scannedMap.get(`${raw}${suffix}`.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

export function scanProjectAssets(db, { projectDir = null, project = null, maxFiles = 200, workspaceRoot = null, extraRoots = null } = {}) {
  const policy = loadPolicy();
  const rootDir = resolveProjectDir(projectDir || policy.allowedWorkspaceRoot || WORKSPACE_ROOT, { workspaceRoot, extraRoots }).windows;
  const realRoot = (fs.realpathSync.native || fs.realpathSync)(rootDir);
  const projName = String(project || path.basename(rootDir) || 'workspace').trim();
  const cap = Math.max(1, Math.min(1000, Number(maxFiles) || 200));

  let assetsUpserted = 0, edgesUpserted = 0, importEdgesLinked = 0, scannedFiles = 0, hitCap = false, scanHadReadError = false;
  const countsByKind = {};
  const bumpKind = (k) => { countsByKind[k] = (countsByKind[k] || 0) + 1; };

  ensureKernelPacksBooted();
  const preScanDbVersion = !db?.isTransaction ? getGraphReadVersion(db) : null;
  const scanCacheKey = `${normalizeProjectKey(projName)}::${realRoot}::${cap}`;
  const prevScanSnap = preScanDbVersion ? SCAN_SNAPSHOT_CACHE.get(db)?.get(scanCacheKey) : null;

  const queue = [{ dir: rootDir, realDir: realRoot, rel: '', depth: 0 }];
  const unreadableRelPaths = new Set(), truncatedRelPaths = new Set(), scannedMap = new Map(), pendingImportLinks = [], discoveredFiles = [];
  const rp = fs.realpathSync.native || fs.realpathSync;

  while (queue.length > 0) {
    if (discoveredFiles.length >= cap) { hitCap = true; break; }
    const cur = queue.shift();
    let entries = [], curReal = cur.realDir;
    try {
      if (!curReal) {
        const st = fs.lstatSync(cur.dir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        curReal = rp(cur.dir);
        const curRel = path.relative(realRoot, curReal);
        if (curRel === '..' || curRel.startsWith(`..${path.sep}`) || path.isAbsolute(curRel)) continue;
      }
      entries = fs.readdirSync(curReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch { scanHadReadError = true; continue; }

    for (const ent of entries) {
      if (discoveredFiles.length >= cap) { hitCap = true; break; }
      if (ent.isSymbolicLink()) continue;
      const fullPath = path.join(cur.dir, ent.name);
      const relPosix = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name) || ent.name.startsWith('.collabhub-tmp-')) continue;
        let subReal;
        try {
          const st = fs.lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          subReal = rp(fullPath);
          const subRel = path.relative(realRoot, subReal);
          if (subRel === '..' || subRel.startsWith(`..${path.sep}`) || path.isAbsolute(subRel)) continue;
        } catch (err) {
          if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') scanHadReadError = true;
          continue;
        }
        if (cur.depth < 5) queue.push({ dir: fullPath, realDir: subReal, rel: relPosix, depth: cur.depth + 1 });
        continue;
      }
      if (!ent.isFile()) continue;
      const kind = classifyFileAssetKind(relPosix);
      if (!kind) continue;
      discoveredFiles.push({ fullPath, dirReal: curReal, relPosix, entName: ent.name, kind, ext: path.posix.extname(relPosix).toLowerCase() });
    }
  }

  const truncPrefixCounts = new Map(), exactKeySet = new Set();
  for (const item of discoveredFiles) {
    exactKeySet.add(canonicalAssetKey(projName, item.kind, item.relPosix));
    if (item.relPosix.length > 320) {
      const pk = canonicalAssetKey(projName, item.kind, item.relPosix.slice(0, 320));
      truncPrefixCounts.set(pk, (truncPrefixCounts.get(pk) || 0) + 1);
    }
  }

  const preparedItems = [];
  const goModInfo = readGoModulePath(rootDir);
  const fpHash = prevScanSnap ? createHash('sha256') : null;
  if (fpHash) fpHash.update(`gomod\0${goModInfo.modulePath || ''}\0${goModInfo.incomplete ? '1' : '0'}\n`);
  let polyglotMatch = true;
  for (const item of discoveredFiles) {
    const { fullPath, dirReal, relPosix, kind, ext } = item;
    let extracted = null, wasTruncated = false, contentDigest = '';
    if (CODE_EXTENSIONS.has(ext) && (kind === 'module' || kind === 'test')) {
      const readRes = readContainedRegularFileBounded(realRoot, fullPath, MAX_SCAN_FILE_BYTES, dirReal);
      if (!readRes) {
        let stillPresent = false;
        try { fs.lstatSync(fullPath); stillPresent = true; } catch (stErr) { stillPresent = stErr?.code !== 'ENOENT'; }
        if (stillPresent) { unreadableRelPaths.add(relPosix.toLowerCase()); scanHadReadError = true; }
        continue;
      }
      wasTruncated = Boolean(readRes.truncated);
      if (wasTruncated) truncatedRelPaths.add(relPosix.toLowerCase());
      contentDigest = readRes.digest || sha256Hex(readRes.text);
      extracted = extractScannedCode(db, readRes.text, ext, contentDigest);
      if (extracted.providerDetached) truncatedRelPaths.add(relPosix.toLowerCase());
      if ((ext === '.py' || ext === '.rs' || ext === '.go') && prevScanSnap) {
        if (prevScanSnap.polyglotSpecs?.get(relPosix) !== JSON.stringify(extracted.relativeImports)) polyglotMatch = false;
      }
    }
    if (fpHash) fpHash.update(`${relPosix}\0${kind}\0${wasTruncated ? '1' : '0'}\0${contentDigest}\n`);
    preparedItems.push({ item, extracted, wasTruncated, contentDigest });
  }

  const finalFp = fpHash && !scanHadReadError && polyglotMatch ? fpHash.digest('hex') : null;
  if (prevScanSnap && finalFp && preScanDbVersion && prevScanSnap.dbVersion === preScanDbVersion && prevScanSnap.filesFingerprint === finalFp && prevScanSnap.hitCap === hitCap) {
    return structuredClone(prevScanSnap.result);
  }

  const startedBatchTx = Boolean(db && !db.isTransaction);
  const scanResult = runInTx(db, () => {
    const repoAsset = upsertAsset(db, { project: projName, kind: 'repo', name: projName, refPath: '.', meta: { project_dir: rootDir } });
    assetsUpserted += 1; bumpKind('repo');

    for (const { item, extracted, wasTruncated } of preparedItems) {
      const { relPosix, entName, kind } = item;
      scannedFiles += 1;
      const pk = relPosix.length > 320 ? canonicalAssetKey(projName, kind, relPosix.slice(0, 320)) : null;
      let exactTruncOnDisk = false;
      if (pk) { try { exactTruncOnDisk = fs.existsSync(path.join(rootDir, relPosix.slice(0, 320))); } catch { exactTruncOnDisk = true; } }
      const allowTruncMig = Boolean(!hitCap && !scanHadReadError && pk && truncPrefixCounts.get(pk) === 1 && !exactKeySet.has(pk) && !exactTruncOnDisk);
      const fileAsset = upsertAsset(db, {
        project: projName, kind, name: entName, refPath: relPosix, parentAssetId: repoAsset.asset_id,
        meta: extracted?.exports?.length ? { exports: extracted.exports } : {}, allowTruncatedMigration: allowTruncMig,
      });
      assetsUpserted += 1; bumpKind(kind);
      scannedMap.set(relPosix.toLowerCase(), fileAsset);

      getPreparedStmt(db, "DELETE FROM asset_edges WHERE to_asset_id = ? AND from_asset_id != ? AND relation = 'contains' AND json_extract(meta_json, '$.scanner_owned') = 1").run(fileAsset.asset_id, repoAsset.asset_id);
      linkScannedAssets(db, repoAsset.asset_id, fileAsset.asset_id, 'contains');
      edgesUpserted += 1;

      if (extracted) {
        if (extracted.relativeImports.length > 0) pendingImportLinks.push({ relPosix, fileAsset, relativeImports: extracted.relativeImports });
        if (!wasTruncated) {
          getPreparedStmt(db, "DELETE FROM asset_edges WHERE from_asset_id = ? AND relation IN ('exposes', 'reads_writes') AND json_extract(meta_json, '$.scanner_owned') = 1").run(fileAsset.asset_id);
        }
        if (kind === 'module') {
          for (const ep of extracted.endpoints) {
            const epAsset = upsertAsset(db, { project: projName, kind: 'endpoint', name: ep, refPath: ep, parentAssetId: fileAsset.asset_id, meta: { source_file: relPosix } });
            assetsUpserted += 1; bumpKind('endpoint');
            linkScannedAssets(db, fileAsset.asset_id, epAsset.asset_id, 'exposes');
            edgesUpserted += 1;
          }
          for (const tbl of extracted.tables) {
            const tblAsset = upsertAsset(db, { project: projName, kind: 'table', name: tbl, refPath: `table:${tbl}`, parentAssetId: fileAsset.asset_id, meta: { source_file: relPosix } });
            assetsUpserted += 1; bumpKind('table');
            linkScannedAssets(db, fileAsset.asset_id, tblAsset.asset_id, 'reads_writes');
            edgesUpserted += 1;
          }
        }
      }
    }

    const clearScannerDepEdgesStmt = getPreparedStmt(db, "DELETE FROM asset_edges WHERE from_asset_id = ? AND relation IN ('depends_on', 'verifies') AND json_extract(meta_json, '$.scanner_owned') = 1");
    const clearAbsentOutEdgesStmt = getPreparedStmt(db, "DELETE FROM asset_edges WHERE from_asset_id = ? AND relation IN ('depends_on', 'verifies', 'exposes', 'reads_writes') AND json_extract(meta_json, '$.scanner_owned') = 1");
    const clearAbsentContainsStmt = getPreparedStmt(db, "DELETE FROM asset_edges WHERE to_asset_id = ? AND relation = 'contains' AND json_extract(meta_json, '$.scanner_owned') = 1");
    const resolutionMap = new Map(scannedMap);

    for (const oldNode of getPreparedStmt(db, "SELECT asset_id, ref_path, kind, name FROM asset_nodes WHERE LOWER(project) = ? AND kind NOT IN ('repo', 'endpoint', 'table')").all(normalizeProjectKey(projName))) {
      const oldKey = String(oldNode.ref_path || '').replaceAll('\\', '/').toLowerCase();
      if (!oldKey || scannedMap.has(oldKey)) continue;
      if (String(oldNode.ref_path || '').replaceAll('\\', '/').split('/').slice(0, -1).some((part) => part.startsWith('.collabhub-tmp-'))) {
        getPreparedStmt(db, "DELETE FROM asset_edges WHERE (from_asset_id = ? OR to_asset_id = ?) AND json_extract(meta_json, '$.scanner_owned') = 1").run(oldNode.asset_id, oldNode.asset_id);
        continue;
      }
      let provenAbsent = false;
      if (!hitCap && !unreadableRelPaths.has(oldKey)) {
        try { fs.lstatSync(path.join(rootDir, oldNode.ref_path)); }
        catch (err) { if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') provenAbsent = true; }
      }
      if (provenAbsent) { clearAbsentOutEdgesStmt.run(oldNode.asset_id); clearAbsentContainsStmt.run(oldNode.asset_id); }
      else if ((oldNode.kind === 'module' || oldNode.kind === 'test') && !resolutionMap.has(oldKey)) resolutionMap.set(oldKey, oldNode);
    }

    if (goModInfo.incomplete) for (const relKey of scannedMap.keys()) if (relKey.endsWith('.go')) truncatedRelPaths.add(relKey);
    const resolverDetached = Boolean(callCapabilitySync('code-graph:resolve-specifier', { from_rel_posix: '', specifier: '', module_by_path: new Map() }, { fallback: { detached: true } })?.detached);
    const resolvedPendingLinks = [];
    for (const pending of pendingImportLinks) {
      let unresolvedDetached = false;
      for (const spec of pending.relativeImports) {
        const targetAsset = resolveRelativeImportAsset(pending.relPosix, spec, resolutionMap, goModInfo.modulePath);
        if (targetAsset && targetAsset.asset_id !== pending.fileAsset.asset_id) resolvedPendingLinks.push({ pending, targetAsset });
        else if (resolverDetached) unresolvedDetached = true;
      }
      if (unresolvedDetached) truncatedRelPaths.add(pending.relPosix.toLowerCase());
    }
    for (const [relKey, fileAsset] of scannedMap.entries()) {
      if (!truncatedRelPaths.has(relKey) && CODE_EXTENSIONS.has(path.posix.extname(relKey).toLowerCase()) && (fileAsset.kind === 'module' || fileAsset.kind === 'test')) {
        clearScannerDepEdgesStmt.run(fileAsset.asset_id);
      }
    }
    for (const { pending, targetAsset } of resolvedPendingLinks) {
      linkScannedAssets(db, pending.fileAsset.asset_id, targetAsset.asset_id, pending.fileAsset.kind === 'test' && targetAsset.kind === 'module' ? 'verifies' : 'depends_on');
      edgesUpserted += 1; importEdgesLinked += 1;
    }

    logEvent(db, {
      eventType: 'graph.assets_scanned', actor: 'collab-hub',
      payload: { project: projName, project_dir: rootDir, scanned_files: scannedFiles, assets_upserted: assetsUpserted, import_edges_linked: importEdgesLinked },
    });
    return { project: projName, project_dir: rootDir, scanned_files: scannedFiles, assets_upserted: assetsUpserted, edges_upserted: edgesUpserted, import_edges_linked: importEdgesLinked, counts_by_kind: countsByKind, repo_asset: repoAsset };
  });

  if (startedBatchTx && !scanHadReadError) {
    const postDbVersion = getGraphReadVersion(db);
    if (postDbVersion) {
      const postHash = createHash('sha256'), polyglotSpecs = new Map();
      postHash.update(`gomod\0${goModInfo.modulePath || ''}\0${goModInfo.incomplete ? '1' : '0'}\n`);
      for (const p of preparedItems) {
        postHash.update(`${p.item.relPosix}\0${p.item.kind}\0${p.wasTruncated ? '1' : '0'}\0${p.contentDigest}\n`);
        if (p.extracted && (p.item.ext === '.py' || p.item.ext === '.rs' || p.item.ext === '.go')) {
          polyglotSpecs.set(p.item.relPosix, JSON.stringify(p.extracted.relativeImports));
        }
      }
      let map = SCAN_SNAPSHOT_CACHE.get(db);
      if (!map) { map = new Map(); SCAN_SNAPSHOT_CACHE.set(db, map); }
      if (map.size >= 16) map.delete(map.keys().next().value);
      map.set(scanCacheKey, { dbVersion: postDbVersion, hitCap, filesFingerprint: postHash.digest('hex'), polyglotSpecs, result: structuredClone(scanResult) });
    }
  }
  return scanResult;
}

function assertReceiptCompatibleWithFinding(db, { findingNodeId = null, missionId = null, project = '*', receiptId } = {}) {
  const receipt = receiptId ? db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(String(receiptId)) : null;
  if (!receipt) throw makeError('FINDING_REQUIRES_EVIDENCE_RECEIPT', 'FINDING_REQUIRES_EVIDENCE_RECEIPT: Finding cannot be marked verified without a valid evidence_receipt');
  const nodeProj = normalizeProjectKey(project || '*'), rcpProj = normalizeProjectKey(receipt.project || '*');
  if (nodeProj !== '*' && rcpProj !== '*' && nodeProj !== rcpProj) {
    throw makeError('RECEIPT_PROJECT_MISMATCH', `RECEIPT_PROJECT_MISMATCH: Receipt ${receipt.receipt_id} belongs to project="${receipt.project}", expected "${project}"`);
  }
  if (missionId && receipt.mission_id && receipt.mission_id !== missionId) {
    throw makeError('RECEIPT_MISSION_MISMATCH', `RECEIPT_MISSION_MISMATCH: Receipt ${receipt.receipt_id} belongs to mission="${receipt.mission_id}", expected "${missionId}"`);
  }
  if (receipt.node_id && receipt.node_id !== findingNodeId) {
    const boundNode = db.prepare('SELECT node_id, kind FROM exploration_nodes WHERE node_id = ?').get(receipt.node_id);
    if (boundNode && boundNode.kind === 'finding') {
      throw makeError('RECEIPT_ALREADY_BOUND', `RECEIPT_ALREADY_BOUND: Receipt ${receipt.receipt_id} is already bound to finding ${boundNode.node_id}`);
    }
  }
  return receipt;
}

function bindReceiptToFinding(db, receipt, findingNodeId) {
  if (!receipt || receipt.node_id) return;
  const res = db.prepare('UPDATE evidence_receipts SET node_id = ? WHERE receipt_id = ? AND (node_id IS NULL OR node_id = ?)').run(findingNodeId, receipt.receipt_id, findingNodeId);
  if (Number(res.changes || 0) !== 1) throw makeError('RECEIPT_ALREADY_BOUND', `RECEIPT_ALREADY_BOUND: Receipt ${receipt.receipt_id} was claimed concurrently`);
}

export function upsertExplorationNode(db, {
  nodeId = null, missionId, project = '*', kind, title, detail = '', status = null,
  priority = 50, severity = 'info', ownerAgent = null, linkedTaskId = null, verifiedReceiptId = null, dedupeKey = null, meta = {},
} = {}) {
  const cleanMission = String(missionId || '').trim().slice(0, 80);
  if (!cleanMission) throw new Error('mission_id is required');
  const cleanKind = String(kind || '').trim();
  if (!VALID_NODE_KINDS.has(cleanKind)) throw new Error(`Invalid exploration node kind "${kind}". Allowed: ${EXPLORATION_NODE_KINDS.join(', ')}`);
  const cleanTitle = String(title || '').trim().slice(0, 220);
  if (!cleanTitle) throw new Error('Node title is required');

  const cleanDedupe = dedupeKey ? String(dedupeKey).trim().slice(0, 120) : null;
  const cleanProj = String(project || '*').trim().slice(0, 120) || '*';
  const cleanDetail = redactArtifactSecrets(String(detail || '')).text.slice(0, 8000);
  const cleanPri = Math.max(0, Math.min(100, Math.round(Number(priority ?? 50))));
  const cleanSev = ['critical', 'high', 'medium', 'low', 'info'].includes(String(severity || 'info')) ? String(severity || 'info') : 'info';
  const now = nowIso();

  return runInTx(db, () => {
    let existing = null;
    if (nodeId) existing = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId));
    else if (cleanDedupe) existing = db.prepare('SELECT * FROM exploration_nodes WHERE LOWER(project) = ? AND mission_id = ? AND dedupe_key = ?').get(normalizeProjectKey(cleanProj), cleanMission, cleanDedupe);

    if (existing && cleanMission && existing.mission_id && cleanMission !== existing.mission_id) {
      throw makeError('NODE_MISSION_MISMATCH', `NODE_MISSION_MISMATCH: Existing node ${existing.node_id} belongs to mission="${existing.mission_id}", not "${cleanMission}"`);
    }
    if (existing && project && cleanProj !== '*' && existing.project && existing.project !== '*' && normalizeProjectKey(cleanProj) !== normalizeProjectKey(existing.project)) {
      throw makeError('NODE_PROJECT_MISMATCH', `NODE_PROJECT_MISMATCH: Existing node ${existing.node_id} belongs to project="${existing.project}", not "${cleanProj}"`);
    }

    const effectiveMission = existing?.mission_id || cleanMission;
    const effectiveProj = existing ? (existing.project || cleanProj) : cleanProj;
    const targetStatus = String(status || existing?.status || defaultNodeStatus(cleanKind)).trim();
    const effectiveReceiptId = verifiedReceiptId ?? existing?.verified_receipt_id ?? null;
    const id = existing?.node_id || (nodeId ? String(nodeId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) : `exp_${cleanKind.slice(0, 3)}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`);
    const verifiedReceiptRow = (cleanKind === 'finding' && targetStatus === 'verified')
      ? assertReceiptCompatibleWithFinding(db, { findingNodeId: id, missionId: effectiveMission, project: existing?.project || effectiveProj, receiptId: effectiveReceiptId })
      : null;

    if (existing) {
      db.prepare(`
        UPDATE exploration_nodes
        SET project = ?, kind = ?, title = ?, detail = ?, status = ?, priority = ?, severity = ?,
            owner_agent = COALESCE(?, owner_agent), linked_task_id = COALESCE(?, linked_task_id),
            verified_receipt_id = ?, meta_json = ?, updated_at = ?
        WHERE node_id = ?
      `).run(effectiveProj, cleanKind, cleanTitle, cleanDetail, targetStatus, cleanPri, cleanSev, ownerAgent || null, linkedTaskId || null, effectiveReceiptId, JSON.stringify(meta && typeof meta === 'object' ? meta : parseJsonObj(existing.meta_json, {})), now, id);
    } else {
      db.prepare(`
        INSERT INTO exploration_nodes (node_id, mission_id, project, kind, title, detail, status, priority, severity, owner_agent, linked_task_id, verified_receipt_id, dedupe_key, meta_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, effectiveMission, effectiveProj, cleanKind, cleanTitle, cleanDetail, targetStatus, cleanPri, cleanSev, ownerAgent || null, linkedTaskId || null, effectiveReceiptId, cleanDedupe, JSON.stringify(meta && typeof meta === 'object' ? meta : {}), now, now);
    }

    bindReceiptToFinding(db, verifiedReceiptRow, id);
    const row = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(id));
    logEvent(db, { eventType: 'graph.node_upserted', actor: ownerAgent || 'collab-hub', payload: { node_id: row.node_id, mission_id: row.mission_id, kind: row.kind, status: row.status } });
    return row;
  });
}

export function linkExplorationNodes(db, { missionId = null, fromNodeId, toNodeId, relation = 'spawns', note = '' } = {}) {
  const cleanRel = String(relation || '').trim();
  if (!VALID_EDGE_RELATIONS.has(cleanRel)) throw new Error(`Invalid exploration relation "${relation}". Allowed: ${EXPLORATION_EDGE_RELATIONS.join(', ')}`);
  const fromNode = db.prepare('SELECT node_id, mission_id FROM exploration_nodes WHERE node_id = ?').get(String(fromNodeId || ''));
  const toNode = db.prepare('SELECT node_id, mission_id FROM exploration_nodes WHERE node_id = ?').get(String(toNodeId || ''));
  if (!fromNode) throw new Error(`From node not found: ${fromNodeId}`);
  if (!toNode) throw new Error(`To node not found: ${toNodeId}`);
  const effectiveMission = missionId || fromNode.mission_id;
  if (fromNode.mission_id !== effectiveMission || toNode.mission_id !== effectiveMission) {
    throw new Error(`Cross-mission edge disallowed (${fromNode.mission_id} vs ${toNode.mission_id})`);
  }
  const edgeId = `ee_${sha256Hex(`${effectiveMission}:${fromNodeId}:${toNodeId}:${cleanRel}`).slice(0, 12)}`;
  db.prepare(`
    INSERT INTO exploration_edges (edge_id, mission_id, from_node_id, to_node_id, relation, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(mission_id, from_node_id, to_node_id, relation) DO UPDATE SET note = excluded.note
  `).run(edgeId, effectiveMission, fromNodeId, toNodeId, cleanRel, redactArtifactSecrets(String(note || '').slice(0, 400)).text, nowIso());
  return parseExplorationEdgeRow(db.prepare('SELECT * FROM exploration_edges WHERE mission_id = ? AND from_node_id = ? AND to_node_id = ? AND relation = ?').get(effectiveMission, fromNodeId, toNodeId, cleanRel));
}

export function anchorNodeToAsset(db, { missionId = null, nodeId, assetId, anchorRole = 'targets' } = {}) {
  const cleanRole = String(anchorRole || 'targets').trim();
  if (!VALID_ANCHOR_ROLES.has(cleanRole)) throw new Error(`Invalid anchor_role "${anchorRole}". Allowed: ${ANCHOR_ROLES.join(', ')}`);
  const node = db.prepare('SELECT node_id, mission_id FROM exploration_nodes WHERE node_id = ?').get(String(nodeId || ''));
  const asset = db.prepare('SELECT asset_id FROM asset_nodes WHERE asset_id = ?').get(String(assetId || ''));
  if (!node) throw new Error(`Exploration node not found: ${nodeId}`);
  if (!asset) throw new Error(`Asset not found: ${assetId}`);
  const anchorId = `anc_${sha256Hex(`${node.node_id}:${asset.asset_id}:${cleanRole}`).slice(0, 12)}`;
  db.prepare('INSERT INTO exploration_anchors (anchor_id, mission_id, node_id, asset_id, anchor_role, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(node_id, asset_id, anchor_role) DO NOTHING')
    .run(anchorId, missionId || node.mission_id, node.node_id, asset.asset_id, cleanRole, nowIso());
  return parseAnchorRow(db.prepare('SELECT * FROM exploration_anchors WHERE node_id = ? AND asset_id = ? AND anchor_role = ?').get(node.node_id, asset.asset_id, cleanRole));
}

export function expireStaleIntentLeases(db, ts = nowIso()) {
  const res = db.prepare("UPDATE exploration_nodes SET status = 'open', owner_agent = NULL, lease_expires_at = NULL, updated_at = ? WHERE kind = 'intent' AND status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?").run(ts, ts);
  return { expired_count: Number(res.changes || 0), checked_at: ts };
}

export function claimIntent(db, { nodeId, ownerAgent, ttlMinutes = 30 } = {}) {
  const cleanOwner = String(ownerAgent || '').trim().slice(0, 64);
  if (!cleanOwner) throw new Error('owner_agent is required to claim an intent');
  const clampedTtl = Math.max(1, Math.min(240, Number(ttlMinutes) || 30));
  const nowMs = Date.now(), ts = new Date(nowMs).toISOString(), expiresAt = new Date(nowMs + clampedTtl * 60_000).toISOString();

  runInTx(db, () => {
    expireStaleIntentLeases(db, ts);
    const node = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId || ''));
    if (!node) throw makeError('INTENT_NOT_FOUND', `Intent not found: ${nodeId}`);
    if (node.kind !== 'intent') throw new Error(`Node ${nodeId} is kind="${node.kind}", only "intent" nodes can be claimed`);
    if (node.status === 'completed' || node.status === 'cancelled') throw makeError('INTENT_TERMINAL', `Intent ${nodeId} is already terminal (${node.status})`);
    if (node.status === 'claimed' && node.owner_agent && node.owner_agent !== cleanOwner) {
      throw makeError('INTENT_ALREADY_CLAIMED', `INTENT_ALREADY_CLAIMED: Intent ${nodeId} is currently claimed by ${node.owner_agent} until ${node.lease_expires_at}`);
    }
    db.prepare("UPDATE exploration_nodes SET status = 'claimed', owner_agent = ?, lease_expires_at = ?, updated_at = ? WHERE node_id = ?").run(cleanOwner, expiresAt, ts, node.node_id);
  });

  const updated = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId)));
  logEvent(db, { eventType: 'graph.intent_claimed', actor: cleanOwner, payload: { node_id: updated.node_id, mission_id: updated.mission_id, lease_expires_at: updated.lease_expires_at } });
  return updated;
}

export function recordEvidenceReceipt(db, {
  missionId = null, project = '*', taskId = null, nodeId = null, assetId = null,
  kind = 'command_output', actor = 'collab-hub', summary, commandOrRef = '', exitCode = null, payloadText = '',
} = {}) {
  const cleanKind = String(kind || 'command_output').trim();
  if (!VALID_RECEIPT_KINDS.has(cleanKind)) throw new Error(`Invalid receipt kind "${kind}". Allowed: ${RECEIPT_KINDS.join(', ')}`);
  const sumRed = redactArtifactSecrets(String(summary || '').trim());
  const cleanSummary = sumRed.text.slice(0, 300);
  if (!cleanSummary) throw new Error('Receipt summary is required');
  const cmdRed = redactArtifactSecrets(String(commandOrRef || ''));
  const payloadRed = redactArtifactSecrets(String(payloadText ?? ''));
  let boundedText = payloadRed.text;
  if (Buffer.byteLength(boundedText, 'utf8') > MAX_RECEIPT_BYTES) boundedText = Buffer.from(boundedText, 'utf8').subarray(0, MAX_RECEIPT_BYTES).toString('utf8');

  const receiptId = `rcp_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const cleanActor = String(actor || 'collab-hub').trim().slice(0, 64) || 'collab-hub';
  const cleanProj = String(project || '*').trim().slice(0, 120) || '*';
  db.prepare(`
    INSERT INTO evidence_receipts (receipt_id, mission_id, project, task_id, node_id, asset_id, kind, actor, summary, command_or_ref, exit_code, payload_sha256, payload_text, verified, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(receiptId, missionId || null, cleanProj, taskId || null, nodeId || null, assetId || null, cleanKind, cleanActor, cleanSummary, cmdRed.text.slice(0, 500), exitCode == null ? null : Number(exitCode), sha256Hex(boundedText || cleanSummary), boundedText, nowIso());

  const row = parseReceiptRow(db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(receiptId), true);
  logEvent(db, { taskId: taskId || null, eventType: 'evidence.recorded', actor: cleanActor, payload: { receipt_id: row.receipt_id, mission_id: row.mission_id, node_id: row.node_id, asset_id: row.asset_id, kind: row.kind, payload_sha256: row.payload_sha256 } });
  return { ...row, secrets_redacted: Boolean(sumRed.redacted || cmdRed.redacted || payloadRed.redacted) };
}

export const getEvidenceReceipt = (db, receiptId) => parseReceiptRow(db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(String(receiptId || '')), true);

export function listEvidenceReceipts(db, { missionId = null, project = null, nodeId = null, assetId = null, taskId = null, limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const filters = [];
  if (missionId) filters.push(['mission_id = ?', String(missionId)]);
  if (project) filters.push(['LOWER(project) = ?', normalizeProjectKey(project)]);
  if (nodeId) filters.push(['node_id = ?', String(nodeId)]);
  if (assetId) filters.push(['asset_id = ?', String(assetId)]);
  if (taskId) filters.push(['task_id = ?', String(taskId)]);
  const { where, params } = buildWhere(filters);
  return db.prepare(`SELECT * FROM evidence_receipts ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, cap).map((r) => parseReceiptRow(r, true));
}

export function verifyFindingWithReceipt(db, { findingNodeId, receiptId, actor = 'collab-hub', note = '' } = {}) {
  const { updated, receipt, goalRollups } = runInTx(db, () => {
    const node = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(findingNodeId || ''));
    if (!node) throw new Error(`Finding node not found: ${findingNodeId}`);
    if (node.kind !== 'finding') throw new Error(`Node ${findingNodeId} is kind="${node.kind}", expected "finding"`);
    const rcp = assertReceiptCompatibleWithFinding(db, { findingNodeId: node.node_id, missionId: node.mission_id, project: node.project, receiptId });
    const meta = parseJsonObj(node.meta_json, {});
    if (note) meta.verification_note = redactArtifactSecrets(String(note)).text.slice(0, 400);
    meta.verified_by = String(actor || 'collab-hub').slice(0, 64);
    bindReceiptToFinding(db, rcp, node.node_id);
    db.prepare("UPDATE exploration_nodes SET status = 'verified', verified_receipt_id = ?, meta_json = ?, updated_at = ? WHERE node_id = ?")
      .run(rcp.receipt_id, JSON.stringify(meta), nowIso(), node.node_id);
    const upd = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(node.node_id));
    logEvent(db, { eventType: 'evidence.finding_verified', actor: String(actor || 'collab-hub'), payload: { finding_node_id: upd.node_id, receipt_id: rcp.receipt_id, mission_id: upd.mission_id } });
    return { updated: upd, receipt: rcp, goalRollups: rollupGoalProgress(db, { missionId: upd.mission_id, project: upd.project }) };
  });
  return { finding: updated, receipt: parseReceiptRow(db.prepare('SELECT * FROM evidence_receipts WHERE receipt_id = ?').get(receipt.receipt_id), true), goal_rollups: goalRollups };
}

export function completeIntent(db, { nodeId, ownerAgent = null, status = 'completed', outcomeSummary = '', yieldedNodes = [], receipt = null, force = false } = {}) {
  if (typeof force !== 'boolean') throw makeError('INVALID_FORCE_FLAG', 'force must be a strict boolean');
  const targetStatus = String(status || 'completed').trim();
  if (!['completed', 'failed', 'cancelled'].includes(targetStatus)) throw new Error(`Invalid intent completion status "${status}". Allowed: completed, failed, cancelled`);

  const now = nowIso();
  const list = Array.isArray(yieldedNodes) ? yieldedNodes.slice(0, 20) : [];

  return runInTx(db, () => {
    expireStaleIntentLeases(db, now);
    const node = db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(String(nodeId || ''));
    if (!node) throw makeError('INTENT_NOT_FOUND', `Intent not found: ${nodeId}`);
    if (node.kind !== 'intent') throw new Error(`Node ${nodeId} is kind="${node.kind}", only "intent" nodes can be completed`);

    const cleanCaller = ownerAgent ? String(ownerAgent).trim().slice(0, 64) : '';
    if (node.status === 'claimed' && node.owner_agent && !force && (!cleanCaller || cleanCaller !== node.owner_agent)) {
      throw makeError('INTENT_OWNER_MISMATCH', `INTENT_OWNER_MISMATCH: Intent ${nodeId} is claimed by ${node.owner_agent}, caller="${cleanCaller || 'none'}"`);
    }

    const effectiveOwner = cleanCaller || node.owner_agent || 'collab-hub';
    const cleanOutcome = redactArtifactSecrets(String(outcomeSummary || '')).text.slice(0, 4000);
    const mergedDetail = cleanOutcome ? (node.detail ? `${node.detail}\n\n[Outcome] ${cleanOutcome}` : cleanOutcome) : node.detail;

    const recordedReceipt = (receipt && typeof receipt === 'object' && receipt.summary) ? recordEvidenceReceipt(db, {
      missionId: node.mission_id, project: node.project, taskId: receipt.task_id || node.linked_task_id || null,
      nodeId: node.node_id, assetId: receipt.asset_id || null, kind: receipt.kind || 'command_output',
      actor: effectiveOwner, summary: receipt.summary, commandOrRef: receipt.command_or_ref || receipt.command || '',
      exitCode: receipt.exit_code ?? null, payloadText: receipt.payload_text || '',
    }) : null;

    const expectedOwner = node.status === 'claimed' ? (cleanCaller || null) : (node.owner_agent || null);
    const casRes = db.prepare(`
      UPDATE exploration_nodes
      SET status = ?, owner_agent = ?, lease_expires_at = NULL, detail = ?, verified_receipt_id = COALESCE(?, verified_receipt_id), updated_at = ?
      WHERE node_id = ? AND status = ? AND updated_at = ? AND (owner_agent IS ? OR ? = 1)
    `).run(targetStatus, effectiveOwner, mergedDetail, recordedReceipt?.receipt_id || null, now, node.node_id, node.status, node.updated_at, expectedOwner, force ? 1 : 0);
    if (Number(casRes.changes || 0) !== 1) throw makeError('INTENT_CONCURRENT_MODIFICATION', `INTENT_CONCURRENT_MODIFICATION: Intent ${node.node_id} was modified concurrently`);

    const intentAnchors = db.prepare('SELECT * FROM exploration_anchors WHERE node_id = ?').all(node.node_id).map(parseAnchorRow);
    const createdNodes = [];
    for (const item of list) {
      if (!item || !item.title || !item.kind) continue;
      const child = upsertExplorationNode(db, {
        missionId: node.mission_id, project: node.project, kind: item.kind, title: item.title, detail: item.detail || '',
        status: item.status || null, priority: item.priority ?? 50, severity: item.severity || 'info',
        ownerAgent: item.owner_agent || (item.kind === 'intent' ? null : effectiveOwner),
        linkedTaskId: item.linked_task_id || node.linked_task_id || null,
        verifiedReceiptId: item.verified_receipt_id || (item.use_receipt && recordedReceipt ? recordedReceipt.receipt_id : null),
        dedupeKey: item.dedupe_key || null, meta: item.meta || {},
      });
      linkExplorationNodes(db, { missionId: node.mission_id, fromNodeId: node.node_id, toNodeId: child.node_id, relation: item.kind === 'intent' ? 'spawns' : 'yields' });
      for (const anc of intentAnchors) anchorNodeToAsset(db, { missionId: node.mission_id, nodeId: child.node_id, assetId: anc.asset_id, anchorRole: item.kind === 'finding' ? 'impacts' : anc.anchor_role });
      if (Array.isArray(item.asset_ids)) {
        for (const aId of item.asset_ids) anchorNodeToAsset(db, { missionId: node.mission_id, nodeId: child.node_id, assetId: aId, anchorRole: item.kind === 'finding' ? 'impacts' : 'targets' });
      }
      createdNodes.push(child);
    }

    const updated = parseExplorationNodeRow(db.prepare('SELECT * FROM exploration_nodes WHERE node_id = ?').get(node.node_id));
    logEvent(db, { eventType: 'graph.intent_completed', actor: effectiveOwner, payload: { node_id: updated.node_id, mission_id: updated.mission_id, status: updated.status, yielded_count: createdNodes.length } });
    return { intent: updated, receipt: recordedReceipt, yielded_nodes: createdNodes, goal_rollups: rollupGoalProgress(db, { missionId: updated.mission_id, project: updated.project }) };
  });
}

export const computeAssetCoverage = (db, { project = null, missionId = null, limit = 5000 } = {}) =>
  computeCoverageForAssets(db, readAssetNodes(db, { project, limit }), project, missionId);

function computeCoverageForAssets(db, assetRes, project, missionId) {
  const assets = assetRes.assets;
  const projLow = project ? normalizeProjectKey(project) : null;

  const ancF = buildWhere([...(missionId ? [['a.mission_id = ?', String(missionId)]] : []), ...(projLow ? [['LOWER(n.project) = ? AND LOWER(ast.project) = ?', projLow, projLow]] : [])]);
  const anchorRows = db.prepare(`SELECT a.* FROM exploration_anchors a JOIN exploration_nodes n ON n.node_id = a.node_id JOIN asset_nodes ast ON ast.asset_id = a.asset_id ${ancF.where}`).all(...ancF.params).map(parseAnchorRow);
  const simpleF = buildWhere([...(missionId ? [['mission_id = ?', String(missionId)]] : []), ...(projLow ? [['LOWER(project) = ?', projLow]] : [])]);
  const nodeRows = db.prepare(`SELECT * FROM exploration_nodes ${simpleF.where}`).all(...simpleF.params).map(parseExplorationNodeRow);
  const receiptRows = db.prepare(`SELECT receipt_id, asset_id, node_id FROM evidence_receipts ${simpleF.where}`).all(...simpleF.params);

  const nodeMap = new Map(nodeRows.map((n) => [n.node_id, n]));
  const anchorsByAsset = new Map(), receiptsByAsset = new Map();
  for (const a of anchorRows) {
    let arr = anchorsByAsset.get(a.asset_id);
    if (!arr) { arr = []; anchorsByAsset.set(a.asset_id, arr); }
    arr.push(a);
  }
  for (const r of receiptRows) if (r.asset_id) receiptsByAsset.set(r.asset_id, (receiptsByAsset.get(r.asset_id) || 0) + 1);

  let inScopeAssets = 0, coveredAssets = 0, inProgressAssets = 0, flaggedAssets = 0, unexploredAssets = 0;
  const byKind = {};
  const enriched = assets.map((asset) => {
    const linkedNodes = (anchorsByAsset.get(asset.asset_id) || []).map((a) => nodeMap.get(a.node_id)).filter(Boolean);
    const directReceipts = receiptsByAsset.get(asset.asset_id) || 0;
    const coverageStatus = linkedNodes.some((n) => n.kind === 'finding' && (n.status === 'hypothesis' || n.status === 'verified')) ? 'flagged'
      : (directReceipts > 0 || linkedNodes.some((n) => (n.kind === 'intent' && n.status === 'completed') || (n.kind === 'fact' && n.status === 'active'))) ? 'covered'
      : linkedNodes.some((n) => (n.kind === 'intent' || n.kind === 'goal') && (n.status === 'open' || n.status === 'claimed' || n.status === 'in_progress')) ? 'in_progress'
      : 'unexplored';

    if (asset.scope_status !== 'out_of_scope') {
      inScopeAssets += 1;
      if (coverageStatus === 'flagged') flaggedAssets += 1;
      else if (coverageStatus === 'covered') coveredAssets += 1;
      else if (coverageStatus === 'in_progress') inProgressAssets += 1;
      else unexploredAssets += 1;
    }
    const bk = byKind[asset.kind] || (byKind[asset.kind] = { total: 0, covered: 0, flagged: 0, in_progress: 0, unexplored: 0 });
    bk.total += 1; bk[coverageStatus] += 1;
    return { ...asset, coverage_status: coverageStatus, anchored_nodes_count: linkedNodes.length, receipt_count: directReceipts };
  });

  return {
    project: project || null, mission_id: missionId || null, total_assets: assetRes.total_assets,
    returned_assets: assets.length, truncated: Boolean(assetRes.assets_truncated), in_scope_assets: inScopeAssets,
    covered_assets: coveredAssets, in_progress_assets: inProgressAssets, flagged_assets: flaggedAssets,
    unexplored_assets: unexploredAssets, coverage_pct: inScopeAssets > 0 ? Math.round(((coveredAssets + flaggedAssets) / inScopeAssets) * 100) : 0,
    by_kind: byKind, assets: enriched,
  };
}

export function getMissionGraph(db, { missionId = null, project = null, limit = 200 } = {}) {
  expireStaleIntentLeases(db);
  const cap = Math.max(1, Math.min(500, Number(limit) || 200));
  const projLow = project ? normalizeProjectKey(project) : null;
  const missions = projLow
    ? db.prepare('SELECT mission_id, project, COUNT(*) AS node_count, MAX(updated_at) AS updated_at FROM exploration_nodes WHERE LOWER(project) = ? GROUP BY mission_id, project ORDER BY updated_at DESC LIMIT 30').all(projLow)
    : db.prepare('SELECT mission_id, project, COUNT(*) AS node_count, MAX(updated_at) AS updated_at FROM exploration_nodes GROUP BY mission_id, project ORDER BY updated_at DESC LIMIT 30').all();

  if (missionId && projLow) {
    const missionProjects = db.prepare('SELECT DISTINCT LOWER(project) AS proj FROM exploration_nodes WHERE mission_id = ?').all(String(missionId)).map((r) => r.proj);
    if (missionProjects.length > 0 && !missionProjects.includes(projLow)) {
      throw makeError('CROSS_PROJECT_MISSION_MISMATCH', `CROSS_PROJECT_MISSION_MISMATCH: Mission "${missionId}" does not belong to project "${project}"`);
    }
  }

  const activeMissionId = missionId || missions[0]?.mission_id || null;
  const assetGraph = listAssets(db, { project, limit: Math.max(cap, 1000) });
  const nodes = activeMissionId ? (projLow
    ? db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ? AND LOWER(project) = ? ORDER BY priority DESC, created_at ASC LIMIT ?').all(activeMissionId, projLow, cap)
    : db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ? ORDER BY priority DESC, created_at ASC LIMIT ?').all(activeMissionId, cap)
  ).map(parseExplorationNodeRow) : [];
  const edges = activeMissionId ? (projLow
    ? db.prepare('SELECT e.* FROM exploration_edges e JOIN exploration_nodes n1 ON n1.node_id = e.from_node_id JOIN exploration_nodes n2 ON n2.node_id = e.to_node_id WHERE e.mission_id = ? AND LOWER(n1.project) = ? AND LOWER(n2.project) = ? ORDER BY e.created_at ASC LIMIT ?').all(activeMissionId, projLow, projLow, cap * 2)
    : db.prepare('SELECT * FROM exploration_edges WHERE mission_id = ? ORDER BY created_at ASC LIMIT ?').all(activeMissionId, cap * 2)
  ).map(parseExplorationEdgeRow) : [];
  const anchors = activeMissionId ? (projLow
    ? db.prepare('SELECT a.* FROM exploration_anchors a JOIN exploration_nodes n ON n.node_id = a.node_id JOIN asset_nodes ast ON ast.asset_id = a.asset_id WHERE a.mission_id = ? AND LOWER(n.project) = ? AND LOWER(ast.project) = ? ORDER BY a.created_at ASC LIMIT ?').all(activeMissionId, projLow, projLow, cap * 2)
    : db.prepare('SELECT * FROM exploration_anchors WHERE mission_id = ? ORDER BY created_at ASC LIMIT ?').all(activeMissionId, cap * 2)
  ).map(parseAnchorRow) : [];

  return {
    mission_id: activeMissionId, missions, assets: assetGraph.assets, asset_edges: assetGraph.edges,
    assets_truncated: Boolean(assetGraph.assets_truncated), edges_truncated: Boolean(assetGraph.edges_truncated),
    nodes, edges, anchors,
    receipts: listEvidenceReceipts(db, { missionId: activeMissionId, project, limit: 60 }),
    coverage: computeAssetCoverage(db, { project, missionId: activeMissionId }),
  };
}

export function rollupGoalProgress(db, { missionId, project = null } = {}) {
  if (!missionId) return [];
  const cleanMission = String(missionId), projLow = project ? normalizeProjectKey(project) : null;
  const allNodes = (projLow
    ? db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ? AND LOWER(project) = ?').all(cleanMission, projLow)
    : db.prepare('SELECT * FROM exploration_nodes WHERE mission_id = ?').all(cleanMission)
  ).map(parseExplorationNodeRow);
  const goals = allNodes.filter((n) => n.kind === 'goal');
  if (goals.length === 0) return [];

  const allEdges = projLow
    ? db.prepare("SELECT e.* FROM exploration_edges e JOIN exploration_nodes n1 ON n1.node_id = e.from_node_id JOIN exploration_nodes n2 ON n2.node_id = e.to_node_id WHERE e.mission_id = ? AND e.relation IN ('spawns', 'yields') AND LOWER(n1.project) = ? AND LOWER(n2.project) = ?").all(cleanMission, projLow, projLow)
    : db.prepare("SELECT e.* FROM exploration_edges e JOIN exploration_nodes n1 ON n1.node_id = e.from_node_id JOIN exploration_nodes n2 ON n2.node_id = e.to_node_id WHERE e.mission_id = ? AND e.relation IN ('spawns', 'yields') AND LOWER(n1.project) = LOWER(n2.project)").all(cleanMission);
  const adj = new Map();
  for (const e of allEdges) {
    let arr = adj.get(e.from_node_id);
    if (!arr) { arr = []; adj.set(e.from_node_id, arr); }
    arr.push(e.to_node_id);
  }
  const nodeById = new Map(allNodes.map((n) => [n.node_id, n]));
  const now = nowIso(), out = [];

  for (const g of goals) {
    const goalProjLow = normalizeProjectKey(g.project || '*') || '*';
    const visited = new Set([g.node_id]), queue = [g.node_id], reachableIntents = [], reachableFindings = [];
    for (let qi = 0; qi < queue.length; qi += 1) {
      for (const nxtId of (adj.get(queue[qi]) || [])) {
        if (visited.has(nxtId)) continue;
        visited.add(nxtId);
        const nxt = nodeById.get(nxtId);
        if (!nxt || (normalizeProjectKey(nxt.project || '*') || '*') !== goalProjLow) continue;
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
    let nextStatus = g.status;
    if (g.status !== 'cancelled' && total > 0) {
      nextStatus = (completed === total && unverifiedFindings === 0) ? 'achieved'
        : failed === total ? 'failed'
        : (completed > 0 || claimed > 0 || failed > 0 || unverifiedFindings > 0) ? 'in_progress' : 'open';
    }
    const progress = { total, completed, claimed, failed, open, pct: total > 0 ? Math.round((completed / total) * 100) : 0, unverified_findings: unverifiedFindings };
    db.prepare('UPDATE exploration_nodes SET status = ?, meta_json = ?, updated_at = ? WHERE node_id = ? AND LOWER(project) = ?')
      .run(nextStatus, JSON.stringify({ ...(g.meta && typeof g.meta === 'object' ? g.meta : {}), progress }), now, g.node_id, goalProjLow);
    if (nextStatus === 'achieved' && g.status !== 'achieved') {
      logEvent(db, { eventType: 'graph.goal_achieved', actor: 'collab-hub', payload: { mission_id: cleanMission, project: g.project, goal_id: g.node_id, completed, total } });
    }
    out.push({ goal_id: g.node_id, project: g.project, status: nextStatus, previous_status: g.status, progress });
  }
  return out;
}

const readAnalysisIndex = (db, project) => readGraphAnalysisIndex(db, project, () => {
  const measure = { bytes: 0 };
  return { ...readAssetGraph(db, { project, limit: 5000, edgeLimit: 100000, measure }, true), assetBytes: measure.bytes };
});

export function rankAssetsPageRank(db, { project = null, focusAssets = [], damping = 0.85, iterations = 20, limit = 50 } = {}) {
  const queries = Array.isArray(focusAssets) ? focusAssets : [focusAssets].filter(Boolean);
  const d = Math.max(0.5, Math.min(0.95, Number(damping) || 0.85));
  const iters = Math.max(5, Math.min(50, Math.round(Number(iterations) || 20)));
  const cap = Math.max(1, Math.min(500, Number(limit) || 50));
  const compute = () => computePageRank(db, project, queries, d, iters, cap);
  if ((project !== null && typeof project !== 'string') || !queries.every((q) => typeof q === 'string')) return compute();
  return cachedGraphQuery(db, JSON.stringify(['rank', project, queries, d, iters, cap]), compute);
}

function computePageRank(db, project, focusQueries, d, iters, cap) {
  const graph = readAnalysisIndex(db, project);
  const { assets, inDegree, assets_truncated, edges_truncated, truncated } = graph;
  const covMap = new Map(computeCoverageForAssets(db, graph, project, null).assets.map((a) => [a.asset_id, a.coverage_status]));
  const n = assets.length;
  if (n === 0) return { project: project || null, total_ranked: 0, focus_matched: 0, truncated: false, assets: [] };

  const { offsets, targets: destinations } = graph.rank;
  const focusIdx = selectAnalysisAssets(graph, focusQueries);
  const personal = new Float64Array(n).fill(focusIdx.length > 0 ? 0.15 / n : 1 / n);
  if (focusIdx.length > 0) {
    const boost = 0.85 / focusIdx.length;
    for (const fi of focusIdx) personal[fi] += boost;
  }

  let rank = new Float64Array(n).fill(1 / n), next = new Float64Array(n);
  for (let step = 0; step < iters; step += 1) {
    next.fill(0);
    let danglingMass = 0;
    for (let u = 0; u < n; u += 1) {
      const start = offsets[u], end = offsets[u + 1];
      if (start === end) danglingMass += rank[u];
      else {
        const share = (d * rank[u]) / (end - start);
        for (let edge = start; edge < end; edge += 1) next[destinations[edge]] += share;
      }
    }
    const teleport = 1 - d + d * danglingMass;
    for (let i = 0; i < n; i += 1) next[i] += teleport * personal[i];
    [rank, next] = [next, rank];
  }

  const ranked = assets
    .map((a, i) => ({
      asset_id: a.asset_id, project: a.project, kind: a.kind, name: a.name, ref_path: a.ref_path,
      rank_score: Number(rank[i].toFixed(4)), in_degree: inDegree[i], out_degree: offsets[i + 1] - offsets[i],
      coverage_status: covMap.get(a.asset_id) || 'unexplored', exports: Array.isArray(a.meta?.exports) ? a.meta.exports : [],
    }))
    .sort((a, b) => (b.rank_score - a.rank_score) || (b.in_degree - a.in_degree) || a.asset_id.localeCompare(b.asset_id))
    .slice(0, cap)
    .map((asset) => ({ ...asset, exports: structuredClone(asset.exports) }));

  return {
    project: project || null, total_ranked: assets.length, focus_matched: focusIdx.length,
    assets_truncated: Boolean(assets_truncated), edges_truncated: Boolean(edges_truncated), truncated: Boolean(truncated), assets: ranked,
  };
}

export function computeBlastRadius(db, { project = null, targetAssets = [], maxDepth = 4 } = {}) {
  const queries = (Array.isArray(targetAssets) ? targetAssets : [targetAssets]).filter(Boolean);
  if (queries.length === 0) throw new Error('target_assets must contain at least one asset_id, ref_path, or name');
  const depthCap = Math.max(1, Math.min(8, Math.round(Number(maxDepth) || 4)));
  const compute = () => traverseBlastRadius(db, project, queries, depthCap);
  if ((project !== null && typeof project !== 'string') || !queries.every((q) => typeof q === 'string')) return compute();
  return cachedGraphQuery(db, JSON.stringify(['blast', project, queries, depthCap]), compute);
}

function traverseBlastRadius(db, project, queries, depthCap) {
  const graph = readAnalysisIndex(db, project);
  const { assets, callers, provides, verifiers, assets_truncated, edges_truncated, truncated } = graph;
  const selected = selectAnalysisAssets(graph, queries);
  if (selected.length === 0) throw new Error(`No matching assets found for target_assets=${JSON.stringify(queries)}`);

  const targets = selected.map((id) => assets[id]);
  const visited = new Set(selected), bfsQueue = selected.map((id) => ({ id, depth: 0 }));
  const directDependents = [], transitiveDependents = [];
  for (let i = 0; i < bfsQueue.length; i += 1) {
    const cur = bfsQueue[i];
    if (cur.depth >= depthCap) continue;
    for (const cid of callers[cur.id] || []) {
      if (visited.has(cid)) continue;
      visited.add(cid);
      const nextDepth = cur.depth + 1;
      (nextDepth === 1 ? directDependents : transitiveDependents).push(assets[cid]);
      bfsQueue.push({ id: cid, depth: nextDepth });
    }
  }

  const endpointIds = new Set(), tableIds = new Set(), testIds = new Set();
  for (const id of visited) {
    const self = assets[id];
    if (self?.kind === 'endpoint') endpointIds.add(id);
    if (self?.kind === 'table') tableIds.add(id);
    if (self?.kind === 'test') testIds.add(id);
    for (const pid of (provides[id] || [])) {
      if (assets[pid]?.kind === 'endpoint') endpointIds.add(pid);
      else if (assets[pid]?.kind === 'table') tableIds.add(pid);
    }
    for (const tid of (verifiers[id] || [])) if (assets[tid]?.kind === 'test') testIds.add(tid);
  }

  const affectedEndpoints = [...endpointIds].map((id) => assets[id]);
  const affectedTables = [...tableIds].map((id) => assets[id]);
  const requiredTests = [...testIds].map((id) => assets[id]);
  const totalImpacted = directDependents.length + transitiveDependents.length + affectedEndpoints.length + affectedTables.length;
  const blastRiskLevel = (totalImpacted >= 10 || affectedTables.length >= 2) ? 'critical'
    : (totalImpacted >= 5 || affectedEndpoints.length >= 2) ? 'high'
    : (totalImpacted >= 2 || requiredTests.length >= 1) ? 'medium' : 'low';

  return structuredClone({
    project: project || targets[0]?.project || null, targets, direct_dependents: directDependents,
    transitive_dependents: transitiveDependents, affected_endpoints: affectedEndpoints,
    affected_tables: affectedTables, required_tests: requiredTests, total_impacted: totalImpacted,
    blast_risk_level: blastRiskLevel, assets_truncated: Boolean(assets_truncated),
    edges_truncated: Boolean(edges_truncated), truncated: Boolean(truncated),
  });
}

export function distillGraphContext(db, { missionId = null, project = null, focusFiles = [], maxChars = 1800 } = {}) {
  const cap = Math.max(256, Math.min(8000, Number(maxChars) || 1800));
  const g = getMissionGraph(db, { missionId, project, limit: 150 });
  const ranked = rankAssetsPageRank(db, { project: project ?? g.assets?.[0]?.project ?? null, focusAssets: focusFiles, limit: 6 }).assets
    .filter((a) => a.kind !== 'repo')
    .sort((a, b) => (b.rank_score - a.rank_score) || String(a.ref_path || a.name).localeCompare(String(b.ref_path || b.name)))
    .slice(0, 5);
  const goals = g.nodes.filter((n) => n.kind === 'goal');
  const intents = g.nodes.filter((n) => n.kind === 'intent' && (n.status === 'open' || n.status === 'claimed'));
  const findings = g.nodes.filter((n) => n.kind === 'finding');
  const facts = g.nodes.filter((n) => n.kind === 'fact').slice(0, 6);
  const unexplored = g.coverage.assets.filter((a) => a.coverage_status === 'unexplored' && a.kind !== 'repo').slice(0, 6);

  const lines = [`[Dual-Graph Distilled Context${g.mission_id ? ` | mission=${g.mission_id}` : ''}${project ? ` | project=${project}` : ''}]`];
  if (ranked.length) {
    lines.push('- Key Structural Assets (PageRank):', ...ranked.map((ra) => `  * ${ra.kind}:${ra.ref_path || ra.name} (rank=${ra.rank_score})${ra.exports?.length ? ` [exports: ${ra.exports.slice(0, 4).join(', ')}]` : ''}`));
  }
  if (goals.length) lines.push('- Active Goals:', ...goals.slice(0, 4).map((gl) => `  * [${gl.status}] ${gl.title} (${gl.node_id})`));
  if (findings.length) {
    const seen = new Set();
    lines.push('- Findings:');
    for (const fn of findings) {
      const key = `${fn.severity}:${fn.status}:${String(fn.title || '').trim().toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 6) break;
      lines.push(`  * [${fn.severity}/${fn.verified_receipt_id ? `verified:${fn.verified_receipt_id}` : fn.status}] ${fn.title} (${fn.node_id})`);
    }
  }
  if (facts.length) {
    const seen = new Set(), fl = [];
    for (const fc of facts) {
      const cleanFact = String(fc.title || '').replace(/\s+/g, ' ').trim();
      if (!cleanFact || seen.has(cleanFact.toLowerCase())) continue;
      seen.add(cleanFact.toLowerCase());
      fl.push(`  * ${cleanFact}`);
    }
    if (fl.length) lines.push('- Verified Facts:', ...fl);
  }
  if (intents.length) lines.push('- Open / Claimed Intents:', ...intents.slice(0, 6).map((it) => `  * [${it.status}${it.owner_agent ? `@${it.owner_agent}` : ''}] p${it.priority} ${it.title} (${it.node_id})`));
  lines.push(`- Asset Coverage: ${g.coverage.coverage_pct}% (${g.coverage.covered_assets} covered, ${g.coverage.flagged_assets} flagged, ${g.coverage.in_progress_assets} in_progress, ${g.coverage.unexplored_assets} unexplored / ${g.coverage.in_scope_assets} in-scope)`);
  if (unexplored.length) lines.push(`- Unexplored Assets: ${[...new Set(unexplored.map((u) => `${u.kind}:${u.ref_path || u.name}`))].join(', ')}`);

  const clean = redactArtifactSecrets(lines.join('\n')).text;
  return clean.length <= cap ? clean : `${clean.slice(0, Math.max(0, cap - 16))}\n... [truncated]`;
}

export function analyzeArchitectureHealth(db = null, options = {}) {
  const run = () => computeArchitectureHealthWithDeps(db, options, {
    normalizeProjectKey, scanProjectAssets, readGoModulePath, readFileBounded: readContainedRegularFileBounded,
    skipDirs: SKIP_SCAN_DIRS, extractCodeAssets, resolveRelativeImportAsset, readAssetGraph,
  });
  if (!db || options.projectDir) return run();
  return cachedGraphQuery(db, JSON.stringify(['health', normalizeProjectKey(options.project || 'workspace')]), run);
}
