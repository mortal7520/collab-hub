import { getGraphReadVersion } from './db.mjs';

const indexByDb = new WeakMap();
const rankRelations = new Set(['depends_on', 'verifies', 'exposes', 'reads_writes']);
const empty = Object.freeze([]);
const lower = (value) => String(value || '').toLowerCase();
const queryToken = (value) => String(value || '').trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');

function buildNameIndex(assets) {
  // Very long historical paths keep the original matcher without retaining a
  // potentially oversized suffix index.
  if (assets.some(({ ref_path }) => String(ref_path || '').length > 512)) return null;
  const names = new Map();
  let size = 0;
  const add = (value, index) => {
    if (!value) return;
    let indexes = names.get(value);
    if (!indexes) names.set(value, indexes = []);
    if (indexes.at(-1) !== index) {
      indexes.push(index);
      size += value.length + 24;
    }
  };
  for (const [index, asset] of assets.entries()) {
    const ref = lower(asset.ref_path);
    for (const token of [lower(asset.asset_id), lower(asset.name), ref]) add(token, index);
    for (let at = ref.indexOf('/'); at !== -1; at = ref.indexOf('/', at + 1)) add(ref.slice(at + 1), index);
    if (size > 2 * 1024 * 1024) return null;
  }
  return names;
}

export function selectAnalysisAssets({ assets, names }, queries) {
  if (!queries.length) return [];
  const stringQueries = queries.every((query) => typeof query === 'string');
  const tokens = stringQueries ? queries.map(queryToken).filter(Boolean) : null;
  if (!names || !stringQueries) {
    const matches = [];
    for (const [index, asset] of assets.entries()) {
      const ref = lower(asset.ref_path);
      const id = lower(asset.asset_id), name = lower(asset.name);
      if ((tokens || queries).some((query) => {
        const token = tokens ? query : queryToken(query);
        return token && (token === id || token === name ||
          token === ref || ref.endsWith('/' + token));
      })) matches.push(index);
    }
    return matches;
  }
  const matches = new Set();
  for (const token of tokens) {
    for (const index of names.get(token) || empty) matches.add(index);
  }
  return [...matches].sort((a, b) => a - b);
}

function csr(lists) {
  const offsets = new Uint32Array(lists.length + 1);
  for (let i = 0; i < lists.length; i++) offsets[i + 1] = offsets[i] + (lists[i]?.length || 0);
  const targets = new Uint32Array(offsets.at(-1));
  for (let i = 0; i < lists.length; i++) if (lists[i]) targets.set(lists[i], offsets[i]);
  return { offsets, targets };
}

function append(lists, from, to) {
  (lists[from] ??= []).push(to);
}

function buildIndex({ assets, edges, ...selection }) {
  const byId = new Map(assets.map((asset, index) => [asset.asset_id, index]));
  const size = assets.length;
  const rankNeighbors = new Array(size);
  const callers = new Array(size), provides = new Array(size), verifiers = new Array(size);
  const inDegree = new Uint32Array(size);
  for (const edge of edges) {
    const from = byId.get(edge.from_asset_id);
    const to = byId.get(edge.to_asset_id);
    if (from === undefined || to === undefined) continue;
    const relation = edge.relation;
    if (from !== to && rankRelations.has(relation)) {
      append(rankNeighbors, from, to);
      inDegree[to] += 1;
    }
    if (relation === 'depends_on') append(callers, to, from);
    else if (relation === 'exposes' || relation === 'reads_writes') append(provides, from, to);
    else if (relation === 'verifies') append(verifiers, to, from);
  }
  return { ...selection, assets, names: undefined, rank: csr(rankNeighbors),
    inDegree, callers, provides, verifiers };
}

// Keep one private, bounded topology per connection. Transactional and
// authorized reads bypass reuse. API results are detached by the callers.
export function readGraphAnalysisIndex(db, project, load) {
  const version = project === null || typeof project === 'string' ? getGraphReadVersion(db) : null;
  if (version === null) return buildIndex(load());
  const cached = indexByDb.get(db);
  if (cached?.version === version && cached.project === project) {
    if (cached.index.names === undefined) cached.index.names = buildNameIndex(cached.index.assets);
    return cached.index;
  }
  const index = buildIndex(load());
  if (getGraphReadVersion(db) === version && index.assetBytes <= 2 * 1024 * 1024) {
    indexByDb.set(db, { version, project, index });
  } else if (cached?.version !== version) {
    indexByDb.delete(db);
  }
  return index;
}
