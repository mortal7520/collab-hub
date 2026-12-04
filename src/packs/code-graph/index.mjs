import path from 'node:path';

const PY_ABS_IMPORT_RE = /^\s*(?:from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b|import\s+([A-Za-z_][A-Za-z0-9_.]*))/gm;
const RUST_MOD_USE_RE = /^\s*(?:mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;|use\s+crate::([A-Za-z0-9_:]+))/gm;

const GO_IDENT_START_RE = /^[\p{L}_]$/u;
const GO_IDENT_CONT_RE = /^[\p{L}\p{N}_]$/u;
function tokenizeGoSource(src) {
  const toks = []; let i = 0;
  while (i < src.length) {
    const cp = src.codePointAt(i), ch = String.fromCodePoint(cp), step = cp > 0xffff ? 2 : 1;
    if (/\s/.test(ch)) { i += step; continue; }
    if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 2; continue; }
    if (ch === '`') { const s = i + 1; i += 1; while (i < src.length && src[i] !== '`') i += 1; toks.push({ type: 'raw', value: src.slice(s, i) }); if (i < src.length) i += 1; continue; }
    if (ch === '"') { const s = i + 1; i += 1; while (i < src.length && src[i] !== '"') { if (src[i] === '\\' && i + 1 < src.length) i += 2; else i += 1; } toks.push({ type: 'str', value: src.slice(s, i) }); if (i < src.length) i += 1; continue; }
    if (ch === '\'') { i += 1; while (i < src.length && src[i] !== '\'') { if (src[i] === '\\' && i + 1 < src.length) i += 2; else i += 1; } if (i < src.length) i += 1; toks.push({ type: 'rune' }); continue; }
    if (GO_IDENT_START_RE.test(ch)) {
      const s = i; i += step;
      while (i < src.length) { const ncp = src.codePointAt(i), nch = String.fromCodePoint(ncp); if (!GO_IDENT_CONT_RE.test(nch)) break; i += ncp > 0xffff ? 2 : 1; }
      toks.push({ type: 'ident', value: src.slice(s, i) }); continue;
    }
    if ('{}();.'.includes(ch)) { toks.push({ type: 'punct', value: ch }); i += step; continue; }
    toks.push({ type: 'other', value: ch }); i += step;
  }
  return toks;
}
function extractGoImportSpecs(src, specs) {
  const toks = tokenizeGoSource(src); let depth = 0;
  const pushTok = (t) => { const raw = t.type === 'str' ? decodeGoImportLiteral(t.value) : t.value; const pkg = String(raw || '').trim(); if (pkg) specs.add(`go-pkg:${pkg}`); };
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.type === 'punct' && t.value === '{') { depth += 1; continue; }
    if (t.type === 'punct' && t.value === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || t.type !== 'ident' || t.value !== 'import') continue;
    let j = i + 1;
    if (toks[j]?.type === 'punct' && toks[j].value === '(') {
      j += 1;
      while (j < toks.length && !(toks[j].type === 'punct' && toks[j].value === ')')) {
        if (toks[j].type === 'str' || toks[j].type === 'raw') pushTok(toks[j]);
        j += 1;
      }
      i = j;
    } else {
      if (toks[j] && ((toks[j].type === 'punct' && toks[j].value === '.') || toks[j].type === 'ident')) j += 1;
      if (toks[j]?.type === 'str' || toks[j]?.type === 'raw') { pushTok(toks[j]); i = j; }
    }
  }
}

function decodeGoImportLiteral(inner) {
  const bytes = [];
  const pushUtf8 = (s) => { for (const b of Buffer.from(s, 'utf8')) bytes.push(b); };
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\') {
      const cp = inner.codePointAt(i);
      if (cp > 0xffff) { pushUtf8(inner.slice(i, i + 2)); i += 1; continue; }
      pushUtf8(inner[i]); continue;
    }
    const nx = inner[i + 1]; if (nx === undefined) return null;
    if (nx === 'x') { const h = inner.slice(i + 2, i + 4); if (!/^[0-9a-fA-F]{2}$/.test(h)) return null; bytes.push(parseInt(h, 16)); i += 3; }
    else if (nx === 'u') { const h = inner.slice(i + 2, i + 6); if (!/^[0-9a-fA-F]{4}$/.test(h)) return null; const cp = parseInt(h, 16); if (cp >= 0xd800 && cp <= 0xdfff) return null; pushUtf8(String.fromCodePoint(cp)); i += 5; }
    else if (nx === 'U') { const h = inner.slice(i + 2, i + 10); if (!/^[0-9a-fA-F]{8}$/.test(h)) return null; const cp = parseInt(h, 16); if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null; pushUtf8(String.fromCodePoint(cp)); i += 9; }
    else if (/[0-7]/.test(nx)) { const o = inner.slice(i + 1, i + 4); if (!/^[0-7]{3}$/.test(o)) return null; const v = parseInt(o, 8); if (v > 255) return null; bytes.push(v); i += 3; }
    else { const map = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"' }; if (!Object.prototype.hasOwnProperty.call(map, nx)) return null; pushUtf8(map[nx]); i += 1; }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Polyglot specifier resolver fixing TS ESM `./foo.js -> foo.ts`, `@/*` aliases,
 * Python absolute imports, and Rust/Go local module edges.
 */
export function resolvePolyglotSpecifier({
  from_rel_posix = '',
  specifier = '',
  module_by_path = new Map(),
  go_module_path = null,
} = {}) {
  const spec = String(specifier || '').trim();
  if (!spec) return null;

  const candidates = [];
  const baseDir = path.posix.dirname(String(from_rel_posix || '').replaceAll('\\', '/'));

  if (spec.startsWith('.')) {
    const joined = path.posix.normalize(path.posix.join(baseDir, spec));
    candidates.push({ base: joined, tier: 'import_narrowed' });
    // TypeScript ESM convention: import './schema.js' -> resolves './schema.ts' / './schema.tsx'
    if (/\.[cm]?jsx?$/i.test(joined)) {
      const stripped = joined.replace(/\.[cm]?jsx?$/i, '');
      candidates.push({ base: stripped, tier: 'ts_esm_mapped' });
    }
  } else if (spec.startsWith('@/') || spec.startsWith('~/')) {
    const sub = spec.slice(2);
    candidates.push({ base: `src/${sub}`, tier: 'alias_resolved' });
    candidates.push({ base: `web/src/${sub}`, tier: 'alias_resolved' });
    candidates.push({ base: sub, tier: 'alias_resolved' });
  } else if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(spec) && spec.includes('.')) {
    // Python package dotted path: app.services.auth -> app/services/auth.py
    candidates.push({ base: spec.replaceAll('.', '/'), tier: 'python_package' });
  } else if (spec.startsWith('crate::')) {
    const rsPath = `src/${spec.slice(7).split('::')[0]}`;
    candidates.push({ base: rsPath, tier: 'rust_crate_mod' });
  } else if (spec.startsWith('go-pkg:')) {
    const pkgPath = spec.slice(7).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    const cleanMod = go_module_path ? String(go_module_path).trim().replace(/^\/+|\/+$/g, '') : '';
    const pickGoPkgRep = (targetDir) => {
      const matches = [];
      for (const [k, hit] of module_by_path.entries()) {
        if (!k.endsWith('.go') || k.endsWith('_test.go')) continue;
        if (path.posix.dirname(k) === targetDir) matches.push([k, hit]);
      }
      matches.sort((a, b) => a[0].localeCompare(b[0]));
      return matches.length > 0 ? matches[0][1] : null;
    };
    if (cleanMod) {
      if (pkgPath !== cleanMod && !pkgPath.startsWith(`${cleanMod}/`)) return null;
      const relPkg = pkgPath === cleanMod ? '.' : pkgPath.slice(cleanMod.length + 1).toLowerCase();
      const hit = pickGoPkgRep(relPkg);
      return hit ? { asset: hit, confidence_tier: 'go_mod_package_dir' } : null;
    }
    const segs = pkgPath.split('/').filter(Boolean);
    // Without go.mod, only resolve domain-qualified module imports (prevents stdlib net/http matching top-level http/)
    if (!segs[0]?.includes('.')) return null;
    for (let i = 1; i < segs.length; i += 1) {
      const suffix = segs.slice(i).join('/').toLowerCase();
      const hit = pickGoPkgRep(suffix);
      if (hit) return { asset: hit, confidence_tier: 'go_package_dir' };
    }
    return null;
  } else {
    return null;
  }

  const exts = [
    '', '.ts', '.tsx', '.mts', '.cts', '.mjs', '.js', '.jsx', '.cjs',
    '.py', '.rs', '.go', '/index.ts', '/index.tsx', '/index.mjs', '/index.js',
    '/__init__.py', '/mod.rs',
  ];

  for (const cand of candidates) {
    for (const ext of exts) {
      const key = `${cand.base}${ext}`.toLowerCase();
      const hit = module_by_path.get(key);
      if (hit) {
        return { asset: hit, confidence_tier: cand.tier };
      }
    }
  }
  return null;
}

export function extractPolyglotImports({ source_text = '', ext = '' } = {}) {
  const text = String(source_text || '');
  const specs = new Set();

  if (ext === '.py') {
    for (const m of text.matchAll(PY_ABS_IMPORT_RE)) {
      const target = (m[1] || m[2] || '').trim();
      if (target) specs.add(target);
    }
  } else if (ext === '.rs') {
    for (const m of text.matchAll(RUST_MOD_USE_RE)) {
      if (m[1]) specs.add(`./${m[1]}`);
      if (m[2]) specs.add(`crate::${m[2]}`);
    }
  } else if (ext === '.go') {
    extractGoImportSpecs(text, specs);
  }
  return { specifiers: [...specs] };
}

export function computeGraphBlastRadius({
  db,
  project = null,
  project_dir = null,
  target_files = [],
  max_depth = 3,
} = {}) {
  if (!db) throw new Error('db handle is required for code-graph:blast-radius');
  const normTargets = (Array.isArray(target_files) ? target_files : [target_files])
    .map((f) => String(f || '').trim().replaceAll('\\', '/'))
    .filter(Boolean);
  const depthCap = Math.min(8, Math.max(1, Math.trunc(Number(max_depth) || 3)));
  const projectFilter = project ? String(project) : (project_dir ? path.basename(String(project_dir)) : null);

  const nodeRows = projectFilter
    ? db.prepare('SELECT asset_id, project, name, ref_path, kind FROM asset_nodes WHERE project = ?').all(projectFilter)
    : db.prepare('SELECT asset_id, project, name, ref_path, kind FROM asset_nodes').all();
  const edgeRows = projectFilter
    ? db.prepare(`
        SELECT e.from_asset_id, e.to_asset_id, e.relation
        FROM asset_nodes n JOIN asset_edges e ON e.from_asset_id = n.asset_id
        WHERE n.project = ? ORDER BY e.from_asset_id, e.to_asset_id, e.relation
      `).all(projectFilter)
    : db.prepare('SELECT from_asset_id, to_asset_id, relation FROM asset_edges').all();

  const idToRel = new Map();
  const seedIds = new Set();
  for (const n of nodeRows) {
    if (String(n.kind || '').toLowerCase() === 'repo') continue;
    const rel = String(n.ref_path || n.name || n.asset_id).replaceAll('\\', '/');
    idToRel.set(n.asset_id, rel);
    const relLow = rel.toLowerCase();
    for (const t of normTargets) {
      const tLow = t.toLowerCase();
      if (relLow === tLow || relLow.endsWith(`/${tLow}`)) {
        seedIds.add(n.asset_id);
      }
    }
  }

  const STRUCTURAL_RELATIONS = new Set(['contains', 'belongs_to', 'in_repo']);
  const adj = new Map();
  let scopedEdgeCount = 0;
  for (const e of edgeRows) {
    if (STRUCTURAL_RELATIONS.has(String(e.relation || '').toLowerCase())) continue;
    if (!idToRel.has(e.from_asset_id) || !idToRel.has(e.to_asset_id)) continue;
    scopedEdgeCount += 1;
    if (!adj.has(e.to_asset_id)) adj.set(e.to_asset_id, []);
    adj.get(e.to_asset_id).push({ next: e.from_asset_id, dir: 'upstream', rel: e.relation });
    if (!adj.has(e.from_asset_id)) adj.set(e.from_asset_id, []);
    adj.get(e.from_asset_id).push({ next: e.to_asset_id, dir: 'downstream', rel: e.relation });
  }

  const visited = new Map();
  const queue = [];
  for (const sid of seedIds) {
    visited.set(sid, 0);
    queue.push({ id: sid, depth: 0 });
  }

  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (cur.depth >= depthCap) continue;
    for (const edge of (adj.get(cur.id) || [])) {
      if (!visited.has(edge.next)) {
        visited.set(edge.next, cur.depth + 1);
        queue.push({ id: edge.next, depth: cur.depth + 1 });
      }
    }
  }

  const hopMap = Object.create(null);
  const impacted = [];
  for (const [id, hop] of visited.entries()) {
    const rel = idToRel.get(id) || id;
    hopMap[rel] = hop;
    if (hop > 0) impacted.push({ file: rel, hop });
  }
  impacted.sort((a, b) => (a.hop - b.hop) || a.file.localeCompare(b.file));

  const riskLevel = impacted.length >= 15 ? 'high' : impacted.length >= 5 ? 'medium' : 'low';
  return {
    ok: true,
    target_files: normTargets,
    matched_seeds: seedIds.size,
    impacted_files: impacted,
    hop_map: { ...hopMap },
    edge_count: scopedEdgeCount,
    risk_level: riskLevel,
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('code-graph:resolve-specifier', resolvePolyglotSpecifier, { privileged: false });
  registerCapability('code-graph:extract-polyglot', extractPolyglotImports, { privileged: false });
  registerCapability('code-graph:blast-radius', computeGraphBlastRadius, { privileged: false });
}
