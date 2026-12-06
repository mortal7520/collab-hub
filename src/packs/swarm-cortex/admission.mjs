import { clampInt } from '../../kernel/util.mjs';
import { PROVIDER_FAMILIES, normalizePathList } from './schema.mjs';

const BOOST_HINT_RE = /\b(?:race|deadlock|bug|root[- ]?cause|debug|crash|algorithm|optimi[sz]|security|audit|flaky|leak)\b/i;
const DEFAULT_AUTHOR_POOL = ['codex', 'claude', 'agy', 'dsh'];

export function pickCrossFamilyVerifier(authorProviders = [], availableProviders = ['claude', 'codex', 'agy']) {
  const usedFamilies = new Set(
    (authorProviders || []).map((p) => PROVIDER_FAMILIES[String(p || '').toLowerCase()] || String(p || '').toLowerCase()),
  );
  const candidates = (availableProviders || []).map((p) => String(p || '').toLowerCase()).filter(Boolean);
  for (const cand of candidates) {
    const fam = PROVIDER_FAMILIES[cand] || cand;
    if (!usedFamilies.has(fam)) return cand;
  }
  const fallbackOrder = ['claude', 'codex', 'agy', 'muse', 'dsh'];
  for (const cand of fallbackOrder) {
    const fam = PROVIDER_FAMILIES[cand] || cand;
    if (!usedFamilies.has(fam)) return cand;
  }
  return candidates[0] || 'claude';
}

function loadAssetCouplingEdges(db, projectDir, candidateFiles) {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    const hasNodes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'asset_nodes'").get();
    const hasEdges = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'asset_edges'").get();
    if (!hasNodes || !hasEdges) return [];
    const projBase = String(projectDir || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLowerCase() || '';
    const rows = projBase
      ? db.prepare('SELECT asset_id, ref_path, name FROM asset_nodes WHERE LOWER(project) = ?').all(projBase)
      : db.prepare('SELECT asset_id, ref_path, name FROM asset_nodes LIMIT 400').all();
    const idToPath = new Map();
    const wantSet = new Set(candidateFiles);
    for (const r of rows) {
      const p = String(r.ref_path || r.name || '').replaceAll('\\', '/').replace(/^\.\//, '');
      if (!p) continue;
      if (!wantSet.size || wantSet.has(p)) idToPath.set(r.asset_id, p);
    }
    if (idToPath.size < 2) return [];
    const edges = [];
    for (const e of db.prepare("SELECT from_asset_id, to_asset_id FROM asset_edges WHERE relation = 'depends_on'").all()) {
      const from = idToPath.get(e.from_asset_id);
      const to = idToPath.get(e.to_asset_id);
      if (from && to && from !== to) edges.push([from, to]);
    }
    return edges;
  } catch (err) {
    void err;
    return [];
  }
}

function buildConnectedClusters(files, edges) {
  const parent = new Map(files.map((f) => [f, f]));
  const find = (x) => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      parent.set(cur, parent.get(parent.get(cur)));
      cur = parent.get(cur);
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const [u, v] of edges) {
    if (parent.has(u) && parent.has(v)) union(u, v);
  }
  const byRoot = new Map();
  for (const f of files) {
    const r = find(f);
    if (!byRoot.has(r)) byRoot.set(r, []);
    byRoot.get(r).push(f);
  }
  return [...byRoot.values()].map((list) => list.sort()).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

function groupByDirectoryBuckets(files, maxShards) {
  const buckets = new Map();
  for (const f of files) {
    const parts = f.split('/');
    const key = parts.length >= 2 ? parts.slice(0, 2).join('/') : parts[0];
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(f);
  }
  const groups = [...buckets.values()].map((g) => g.sort()).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  if (groups.length <= maxShards) return groups;
  const merged = groups.slice(0, maxShards).map((g) => [...g]);
  for (let i = maxShards; i < groups.length; i += 1) {
    merged.sort((a, b) => a.length - b.length);
    merged[0].push(...groups[i]);
  }
  return merged.map((g) => g.sort());
}

/**
 * Deterministic Swarm-vs-Single Admission Gate (arXiv:2512.08296 + Dual-Graph coupling):
 * Refuses costly swarm fan-out on tightly coupled or single-file sequential work;
 * emits disjoint file-ownership shards and cross-family @verifier + @monitor assignments otherwise.
 */
export function evaluateSwarmAdmission({
  db = null,
  project_dir = '',
  goal = '',
  candidate_files = [],
  edges = null,
  max_workers = 4,
  available_providers = DEFAULT_AUTHOR_POOL,
} = {}) {
  const files = normalizePathList(candidate_files);
  const maxW = clampInt(max_workers, 2, 8, 4);
  const rawEdges = Array.isArray(edges)
    ? edges.map((e) => (Array.isArray(e) ? [String(e[0] || ''), String(e[1] || '')] : [String(e?.from || ''), String(e?.to || '')]))
      .map(([u, v]) => [u.replaceAll('\\', '/').replace(/^\.\//, ''), v.replaceAll('\\', '/').replace(/^\.\//, '')])
      .filter(([u, v]) => u && v && u !== v)
    : loadAssetCouplingEdges(db, project_dir, files);

  const fileSet = new Set(files);
  for (const [u, v] of rawEdges) {
    if (!files.length) { fileSet.add(u); fileSet.add(v); }
  }
  const allFiles = [...fileSet].sort();
  const activeEdges = rawEdges.filter(([u, v]) => fileSet.has(u) && fileSet.has(v));
  const wantsBoost = BOOST_HINT_RE.test(String(goal || ''));

  if (allFiles.length <= 1) {
    const mode = wantsBoost ? 'boost' : 'single';
    return {
      ok: true,
      should_swarm: false,
      recommended_mode: mode,
      file_count: allFiles.length,
      edge_count: activeEdges.length,
      disjoint_clusters: allFiles.length,
      coupling_ratio: activeEdges.length > 0 ? 1 : 0,
      rationale: allFiles.length <= 1
        ? `Only ${allFiles.length} target file(s); single-agent or adversarial boost avoids multi-agent coordination tax (-70% risk on sequential tasks).`
        : 'Insufficient independent scope for parallel fan-out.',
      shards: [],
      verifier: null,
      monitor: null,
    };
  }

  let clusters = activeEdges.length > 0
    ? buildConnectedClusters(allFiles, activeEdges)
    : groupByDirectoryBuckets(allFiles, maxW);

  if (clusters.length > maxW) {
    const buckets = clusters.slice(0, maxW).map((c) => [...c]);
    for (let i = maxW; i < clusters.length; i += 1) {
      buckets.sort((a, b) => a.length - b.length);
      buckets[0].push(...clusters[i]);
    }
    clusters = buckets.map((b) => b.sort());
  }

  const fileToCluster = new Map();
  clusters.forEach((cl, idx) => cl.forEach((f) => fileToCluster.set(f, idx)));
  const maxPossibleEdges = (allFiles.length * (allFiles.length - 1)) / 2;
  const edgeDensity = maxPossibleEdges > 0 ? Number((activeEdges.length / maxPossibleEdges).toFixed(3)) : 0;
  let crossClusterEdges = 0;
  for (const [u, v] of activeEdges) {
    if (fileToCluster.get(u) !== fileToCluster.get(v)) crossClusterEdges += 1;
  }
  const couplingRatio = activeEdges.length > 0
    ? Number((crossClusterEdges / activeEdges.length).toFixed(3))
    : 0;
  const largestShare = Number(((clusters[0]?.length || 0) / allFiles.length).toFixed(3));

  const singleCoupledBlob = clusters.length < 2 || (activeEdges.length > 0 && largestShare >= 0.85 && clusters.length <= 2);
  if (singleCoupledBlob || couplingRatio > 0.35) {
    const mode = wantsBoost ? 'boost' : 'single';
    return {
      ok: true,
      should_swarm: false,
      recommended_mode: mode,
      file_count: allFiles.length,
      edge_count: activeEdges.length,
      edge_density: edgeDensity,
      disjoint_clusters: clusters.length,
      coupling_ratio: couplingRatio,
      largest_cluster_share: largestShare,
      rationale: `High import coupling (${clusters.length} cluster(s), largest share ${(largestShare * 100).toFixed(0)}%, cross-edge ratio ${couplingRatio}); recommend ${mode} instead of parallel swarm to prevent merge collisions and coordination loss.`,
      shards: [],
      verifier: null,
      monitor: null,
    };
  }

  const providers = (available_providers || DEFAULT_AUTHOR_POOL).map((p) => String(p).toLowerCase()).filter(Boolean);
  const shards = clusters.map((ownedPaths, idx) => {
    const provider = providers[idx % providers.length] || 'codex';
    const label = ownedPaths[0].split('/').slice(0, 2).join('-').replace(/[^a-z0-9_-]/gi, '-').toLowerCase().slice(0, 18);
    const handle = `worker-${idx + 1}`;
    const forbidden = allFiles.filter((f) => !ownedPaths.includes(f));
    return {
      handle,
      title: `Shard ${idx + 1}: ${label || handle}`,
      provider,
      workspace_mode: 'share',
      owned_paths: ownedPaths,
      forbidden_paths: forbidden,
    };
  });

  const verifierProvider = pickCrossFamilyVerifier(shards.map((s) => s.provider), providers);
  const verifierCount = Math.max(1, Math.ceil(shards.length / 4));
  const verifiers = Array.from({ length: verifierCount }, (_, i) => ({
    handle: verifierCount === 1 ? 'verifier' : `verifier-${i + 1}`,
    role: 'verifier',
    provider: verifierProvider,
    workspace_mode: 'inherit',
    read_only: true,
  }));

  return {
    ok: true,
    should_swarm: true,
    recommended_mode: 'swarm',
    file_count: allFiles.length,
    edge_count: activeEdges.length,
    edge_density: edgeDensity,
    disjoint_clusters: clusters.length,
    coupling_ratio: couplingRatio,
    largest_cluster_share: largestShare,
    max_concurrency: shards.length,
    rationale: `Cleanly decomposable into ${clusters.length} disjoint cluster(s) (coupling=${couplingRatio}); spawning ${shards.length} isolated worktree worker(s) + ${verifierCount} cross-family @verifier (${verifierProvider}) + dormant @monitor.`,
    shards,
    verifier: verifiers[0],
    verifiers,
    monitor: { handle: 'monitor', role: 'monitor', state: 'waiting', token_cost_while_idle: 0 },
  };
}
