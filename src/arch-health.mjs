/**
 * CollabHub v9.0 — Architecture Health Analyzer (`src/arch-health.mjs`)
 * Kosaraju SCC cycle detection, cyclomatic complexity hotspots, and dual rolling-hash duplicate blocks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT, resolveProjectDir } from './config.mjs';
import { ensureKernelPacksBooted } from './kernel/index.mjs';
import { sha256Hex } from './kernel/util.mjs';

const ARCH_COMPLEXITY_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.go']);
const ARCH_TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__)\/|(?:\.test|\.spec)\.[^.]+$/i;
const ARCH_FILE_ANALYSIS_CACHE = new Map();
const ARCH_HEALTH_RESULT_CACHE = new Map();

const ARCH_CODE_TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[A-Za-z_$][\w$]*|[0-9][\w.]*|=>|\+\+|--|&&|\|\||\?\?|\?\.|[^\s]/y;
const ARCH_TEMPLATE_TOKEN = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))+|`|\$\{|\\/y;
const ARCH_REGEX_LITERAL = /\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/iy;
const ARCH_PREFIX_WORD = /^(?:return|case|throw|in|of|typeof|void|delete|new|else|do|yield|await)$/;
const ARCH_DECISION = /^(?:if|for|while|case|catch|&&|\|\||\?)$/;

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
        const nxt = neighbors[top[1]++];
        if (!visited.has(nxt) && nodesMap.has(nxt)) { visited.add(nxt); stack.push([nxt, 0]); }
      } else { order.push(top[0]); stack.pop(); }
    }
  }
  const revAdj = new Map();
  for (const [u, outs] of adjMap.entries()) {
    for (const v of outs) {
      let arr = revAdj.get(v);
      if (!arr) revAdj.set(v, (arr = []));
      arr.push(u);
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
      for (const prev of (revAdj.get(cur) || [])) if (!visited2.has(prev)) { visited2.add(prev); stack.push(prev); }
    }
    if (comp.length >= 2 || (comp.length === 1 && (adjMap.get(comp[0]) || []).includes(comp[0]))) {
      const labels = comp.map((id) => nodesMap.get(id) || id).sort();
      cycles.push({ files: labels, length: labels.length });
    }
  }
  return cycles.sort((a, b) => b.length - a.length || a.files[0].localeCompare(b.files[0])).slice(0, 20);
}

function collectArchSourceFiles(rootDir, maxFiles, { skipDirs, readFileBounded }) {
  const results = [];
  const cap = Math.max(1, Math.min(800, Math.trunc(Number(maxFiles) || 200)));
  const rp = fs.realpathSync.native || fs.realpathSync;
  let realRoot;
  try { realRoot = rp(rootDir); } catch { return { files: results, truncated: false }; }
  const walk = (dir, curReal) => {
    if (results.length > cap) return;
    let entries = [];
    try {
      if (!curReal) {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) return;
        curReal = rp(dir);
        const curRel = path.relative(realRoot, curReal);
        if (curRel === '..' || curRel.startsWith(`..${path.sep}`) || path.isAbsolute(curRel)) return;
      }
      entries = fs.readdirSync(curReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch { return; }
    for (const ent of entries) {
      if (results.length > cap) return;
      if (ent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, ent.name);
      const relPosix = path.relative(rootDir, fullPath).replaceAll('\\', '/');
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name) && !ent.name.startsWith('.') && !ARCH_TEST_PATH_RE.test(`${relPosix}/`)) walk(fullPath, null);
        continue;
      }
      if (!ent.isFile() || ARCH_TEST_PATH_RE.test(relPosix)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!ARCH_COMPLEXITY_EXTS.has(ext)) continue;
      const readRes = readFileBounded(realRoot, fullPath, 256 * 1024, curReal);
      if (!readRes || readRes.size > 256 * 1024 || readRes.text.includes('\0')) continue;
      results.push({ fullPath, relPosix, ext, text: readRes.text, digest: readRes.digest || sha256Hex(readRes.text) });
    }
  };
  walk(rootDir, realRoot);
  return { files: results.slice(0, cap), truncated: results.length > cap };
}

function architectureJsTokens(source) {
  const tokens = [];
  const stack = [];
  let inTemplate = false;
  let canStartRegex = true;
  let line = 1;
  let pos = 0;
  while (pos < source.length) {
    const scanner = inTemplate ? ARCH_TEMPLATE_TOKEN : ARCH_CODE_TOKEN;
    scanner.lastIndex = pos;
    const match = scanner.exec(source);
    if (!match) break;
    let raw = match[0];
    let value = raw;
    let opens = '';
    let closes = '';
    if (!inTemplate && raw === '/' && canStartRegex) {
      ARCH_REGEX_LITERAL.lastIndex = pos;
      const regex = ARCH_REGEX_LITERAL.exec(source);
      if (regex) { raw = regex[0]; value = 'literal'; }
    }
    const startLine = line;
    for (let i = 0; i < raw.length; i += 1) if (raw.charCodeAt(i) === 10) line += 1;
    pos += raw.length;
    if (inTemplate) {
      if (raw === '`') { closes = 'template'; value = ')'; }
      else if (raw === '${') { opens = 'interpolation'; value = '('; }
      else continue;
      inTemplate = false;
    } else if (/^\s|^\/\/|^\/\*/.test(raw)) continue;
    else if (raw === '`') { opens = 'template'; value = '('; inTemplate = true; }
    else if (raw.startsWith('"') || raw.startsWith("'")) value = 'literal';
    else if (raw === '(' || raw === '[' || raw === '{') opens = raw;
    else if (raw === ')' || raw === ']' || raw === '}') {
      closes = raw === ')' ? '(' : raw === ']' ? '[' : '{';
      if (raw === '}' && stack.at(-1)?.kind === 'interpolation') { closes = 'interpolation'; value = ')'; inTemplate = true; }
    }
    const index = tokens.length;
    tokens.push({ value, line: startLine, endLine: line });
    if (opens) stack.push({ kind: opens, index });
    const pair = closes && stack.at(-1)?.kind === closes ? stack.pop() : null;
    if (pair) tokens[pair.index].end = index;
    const afterControl = closes === '(' && pair && /^(?:if|while|for|with)$/.test(tokens[pair.index - 1]?.value);
    canStartRegex = afterControl || ARCH_PREFIX_WORD.test(value) || (!/^[\w$]|^(?:\+\+|--|[)\]}])$/.test(value));
  }
  return tokens;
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
        if (((lines[j].match(/^([ \t]*)/) || ['', ''])[1].length) <= baseIndent) break;
        endIdx = j;
        const hits = lines[j].match(/\b(?:if|elif|for|while|except|and|or)\b/g);
        if (hits) decisions += hits.length;
      }
      const span = endIdx - i + 1;
      const cyclomatic = 1 + decisions;
      if (cyclomatic >= complexityThreshold || span >= maxFunctionLines) hotspots.push({ file: fileObj.relPosix, name: m[2], start_line: i + 1, lines: span, cyclomatic });
    }
    return hotspots;
  }

  const tokens = architectureJsTokens(fileObj.text);
  const word = (i) => tokens[i]?.value;
  for (let i = 0; i < tokens.length; i += 1) {
    let head = i;
    if (word(head) === 'export') head += 1;
    if (word(head) === 'default') head += 1;
    if (word(head) === 'async') head += 1;
    const declaration = word(head) === 'function';
    if (!declaration && !/^(?:const|let|var)$/.test(word(head))) continue;
    const name = word(head + 1);
    if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    let body = head + 2;
    if (!declaration) {
      if (word(body++) !== '=') continue;
      if (word(body) === 'async' && word(body + 1) !== '=>') body += 1;
    }
    if (word(body) === '(' && tokens[body].end !== undefined) body = tokens[body].end + 1;
    else if (!declaration && word(body + 1) === '=>') body += 1;
    else continue;
    if (word(body) === ':') {
      body += 1;
      while (body < tokens.length && word(body) !== ';' && word(body) !== '=>') {
        if (word(body) === '{' && !['{', '=>', '&', '|'].includes(word(tokens[body].end + 1))) break;
        body = (tokens[body].end ?? body) + 1;
      }
    }
    if (!declaration && word(body++) !== '=>') continue;
    let end = body;
    if (word(body) === '{') { end = tokens[body].end; if (end === undefined) continue; }
    else if (declaration || !tokens[body]) continue;
    else {
      while (tokens[end]) {
        end = tokens[end].end ?? end;
        const next = tokens[end + 1];
        if (!next || /^[;,)\]}]$/.test(next.value)) break;
        if (next.line > tokens[end].endLine && !/^(?:[.?:+\-*/%=&|]|&&|\|\||\?\?|\?\.)$/.test(next.value) && !/^(?:[?:+\-*/%=&|]|&&|\|\||\?\?)$/.test(word(end))) break;
        end += 1;
      }
    }
    const lines = tokens[end].endLine - tokens[i].line + 1;
    let cyclomatic = 1;
    for (let j = i; j <= end; j += 1) if (ARCH_DECISION.test(word(j))) cyclomatic += 1;
    if (cyclomatic >= complexityThreshold || lines >= maxFunctionLines) hotspots.push({ file: fileObj.relPosix, name, start_line: tokens[i].line, lines, cyclomatic });
    i = end;
  }
  return hotspots;
}

function hashLinePair(str) {
  let h1 = 2166136261 | 0;
  let h2 = 0x9e3779b9 | 0;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ (c + i), 2246822519);
  }
  return [h1 >>> 0, h2 >>> 0];
}

function normalizeAndHashLines(text) {
  const rawLines = text.split(/\r?\n/);
  const normLines = [];
  const lineH1 = [];
  const lineH2 = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const norm = rawLines[i].trim().replace(/\s+/g, ' ');
    if (!norm || norm.length <= 2 || /^(?:\/\/|\/\*|\*|#|\{|\}|\);|\]|import\s+|from\s+|export\s+\{)/.test(norm)) continue;
    normLines.push({ line: i + 1, norm });
    const [h1, h2] = hashLinePair(norm);
    lineH1.push(h1);
    lineH2.push(h2);
  }
  return { normLines, lineH1, lineH2 };
}

function getCachedArchFileInfo(fileObj, complexityThreshold, maxFunctionLines, extractCodeAssets) {
  const key = `${fileObj.ext}:${complexityThreshold}:${maxFunctionLines}:${fileObj.digest || sha256Hex(fileObj.text)}`;
  let info = ARCH_FILE_ANALYSIS_CACHE.get(key);
  if (info) { ARCH_FILE_ANALYSIS_CACHE.delete(key); ARCH_FILE_ANALYSIS_CACHE.set(key, info); return info; }
  const relativeImports = extractCodeAssets(fileObj.text, fileObj.ext).relativeImports;
  const rawHotspots = scanFunctionHotspots(fileObj, complexityThreshold, maxFunctionLines).map(({ name, start_line, lines, cyclomatic }) => ({ name, start_line, lines, cyclomatic }));
  info = { relativeImports, rawHotspots, ...normalizeAndHashLines(fileObj.text) };
  if (ARCH_FILE_ANALYSIS_CACHE.size >= 1024) ARCH_FILE_ANALYSIS_CACHE.delete(ARCH_FILE_ANALYSIS_CACHE.keys().next().value);
  ARCH_FILE_ANALYSIS_CACHE.set(key, info);
  return info;
}

function detectDuplicateBlocks(files, dupBlockLines = 8, infoByFile = null) {
  const windowSize = Math.max(4, Math.min(20, Number(dupBlockLines) || 8));
  const B1 = 1315423911 | 0;
  const B2 = 2654435761 | 0;
  let p1 = 1 | 0;
  let p2 = 1 | 0;
  for (let i = 1; i < windowSize; i += 1) { p1 = Math.imul(p1, B1); p2 = Math.imul(p2, B2); }

  const fpBuckets = new Map();
  for (const f of files) {
    const { normLines, lineH1, lineH2 } = infoByFile?.get(f) || normalizeAndHashLines(f.text);
    if (normLines.length < windowSize) continue;
    let r1 = 0 | 0;
    let r2 = 0 | 0;
    let charLen = windowSize - 1;
    for (let i = 0; i < windowSize; i += 1) {
      r1 = (Math.imul(r1, B1) + (lineH1[i] | 0)) | 0;
      r2 = (Math.imul(r2, B2) + (lineH2[i] | 0)) | 0;
      charLen += normLines[i].norm.length;
    }
    for (let idx = 0; idx <= normLines.length - windowSize; idx += 1) {
      if (charLen >= 160) {
        const key = (r1 & 0x1fffff) * 4294967296 + (r2 >>> 0);
        let arr = fpBuckets.get(key);
        if (!arr) fpBuckets.set(key, (arr = []));
        arr.push({ relPosix: f.relPosix, normLines, idx });
      }
      if (idx + windowSize < normLines.length) {
        r1 = (Math.imul((r1 - Math.imul(lineH1[idx] | 0, p1)) | 0, B1) + (lineH1[idx + windowSize] | 0)) | 0;
        r2 = (Math.imul((r2 - Math.imul(lineH2[idx] | 0, p2)) | 0, B2) + (lineH2[idx + windowSize] | 0)) | 0;
        charLen += normLines[idx + windowSize].norm.length - normLines[idx].norm.length;
      }
    }
  }

  const seen = new Map();
  for (const candidates of fpBuckets.values()) {
    if (candidates.length < 2) continue;
    for (const c of candidates) {
      let joined = c.normLines[c.idx].norm;
      for (let k = 1; k < windowSize; k += 1) joined += `\n${c.normLines[c.idx + k].norm}`;
      const hash = sha256Hex(joined).slice(0, 16);
      let bucket = seen.get(hash);
      if (!bucket) seen.set(hash, (bucket = { sample: c.normLines[c.idx].norm.slice(0, 90), occurrences: [] }));
      const last = bucket.occurrences[bucket.occurrences.length - 1];
      const lineNum = c.normLines[c.idx].line;
      if (!last || last.file !== c.relPosix || (lineNum - last.line) >= windowSize) bucket.occurrences.push({ file: c.relPosix, line: lineNum });
    }
  }
  const duplicates = [];
  for (const [hash, info] of seen.entries()) {
    if (info.occurrences.length >= 2) duplicates.push({ hash, block_lines: windowSize, occurrences_count: info.occurrences.length, locations: info.occurrences.slice(0, 5), sample: info.sample });
  }
  return duplicates.sort((a, b) => b.occurrences_count - a.occurrences_count || a.hash.localeCompare(b.hash)).slice(0, 15);
}

export function computeArchitectureHealthWithDeps(db, {
  project = null, projectDir = null, workspaceRoot = WORKSPACE_ROOT, extraRoots = undefined,
  maxFiles = 200, complexityThreshold = 18, maxFunctionLines = 120, dupBlockLines = 8, persistScan = true,
} = {}, deps = {}) {
  const { normalizeProjectKey, scanProjectAssets, readGoModulePath, readFileBounded, skipDirs, extractCodeAssets, resolveRelativeImportAsset, readAssetGraph } = deps;
  const resolvedDir = projectDir ? resolveProjectDir(projectDir, { requireSubdir: false, workspaceRoot, extraRoots }).windows : null;
  const projName = normalizeProjectKey(project || (resolvedDir ? path.basename(resolvedDir) : 'workspace'));
  const nodesMap = new Map();
  const adjMap = new Map();
  let scannedFilesList = [];
  let dependencyGraphTruncated = false;
  let archResultCacheKey = null;
  let archInfoByFile = null;

  if (resolvedDir) {
    if (db && persistScan && !db.__collabHubSnapshot && !db.prepare('SELECT 1 FROM asset_nodes WHERE LOWER(project) = ? LIMIT 1').get(projName)) {
      scanProjectAssets(db, { projectDir: resolvedDir, project: projName, maxFiles, workspaceRoot, extraRoots });
    }
    ensureKernelPacksBooted();
    const { modulePath: goModulePath } = readGoModulePath(resolvedDir);
    const scan = collectArchSourceFiles(resolvedDir, maxFiles, { skipDirs, readFileBounded });
    scannedFilesList = scan.files;
    dependencyGraphTruncated = scan.truncated;
    archResultCacheKey = `${projName}|${resolvedDir}|${goModulePath || ''}|${scan.truncated ? 1 : 0}|${complexityThreshold}|${maxFunctionLines}|${dupBlockLines}|${sha256Hex(scannedFilesList.map((f) => `${f.relPosix}:${f.digest}`).join('\n'))}`;
    const cachedResult = ARCH_HEALTH_RESULT_CACHE.get(archResultCacheKey);
    if (cachedResult) {
      ARCH_HEALTH_RESULT_CACHE.delete(archResultCacheKey);
      ARCH_HEALTH_RESULT_CACHE.set(archResultCacheKey, cachedResult);
      return structuredClone(cachedResult);
    }
    const moduleByPath = new Map();
    for (const { relPosix } of scannedFilesList) {
      nodesMap.set(relPosix, relPosix);
      moduleByPath.set(relPosix.toLowerCase(), { asset_id: relPosix, ref_path: relPosix, kind: 'module' });
    }
    archInfoByFile = new Map();
    for (const fileObj of scannedFilesList) {
      const info = getCachedArchFileInfo(fileObj, complexityThreshold, maxFunctionLines, extractCodeAssets);
      archInfoByFile.set(fileObj, info);
      const depsList = [];
      for (const spec of info.relativeImports) {
        const target = resolveRelativeImportAsset(fileObj.relPosix, spec, moduleByPath, goModulePath);
        if (target) depsList.push(target.asset_id);
      }
      adjMap.set(fileObj.relPosix, depsList);
    }
  } else if (db) {
    const graph = readAssetGraph(db, { project: projName, limit: 500 }, true);
    dependencyGraphTruncated = graph.truncated;
    for (const a of graph.assets) { nodesMap.set(a.asset_id, a.ref_path || a.name); adjMap.set(a.asset_id, []); }
    for (const e of graph.edges) if (e.relation === 'depends_on' && nodesMap.has(e.from_asset_id) && nodesMap.has(e.to_asset_id)) adjMap.get(e.from_asset_id).push(e.to_asset_id);
  }

  const circularDependencies = findCyclesKosaraju(nodesMap, adjMap);
  const highFanOutModules = [...adjMap.entries()]
    .map(([id, outs]) => ({ file: nodesMap.get(id) || id, out_degree: new Set(outs).size }))
    .filter((m) => m.out_degree >= 12)
    .sort((a, b) => b.out_degree - a.out_degree || a.file.localeCompare(b.file));
  const hotspots = scannedFilesList
    .flatMap((f) => {
      const info = archInfoByFile?.get(f);
      return info ? info.rawHotspots.map((h) => ({ file: f.relPosix, ...h })) : scanFunctionHotspots(f, complexityThreshold, maxFunctionLines);
    })
    .sort((a, b) => b.cyclomatic - a.cyclomatic || b.lines - a.lines)
    .slice(0, 15);
  const duplicates = scannedFilesList.length >= 2 ? detectDuplicateBlocks(scannedFilesList, dupBlockLines, archInfoByFile) : [];

  const penalty = Math.min(36, circularDependencies.length * 12) + Math.min(25, hotspots.length * 6) + Math.min(18, duplicates.length * 5) + Math.min(12, highFanOutModules.length * 4);
  const healthScore = Math.max(0, 100 - penalty);
  const grade = healthScore >= 90 ? 'A' : healthScore >= 80 ? 'B' : healthScore >= 70 ? 'C' : healthScore >= 55 ? 'D' : 'F';
  const recommendations = [];
  if (circularDependencies.length > 0) recommendations.push(`Break ${circularDependencies.length} circular module dependency cycle(s) via shared interface/helper extraction.`);
  if (hotspots.length > 0) recommendations.push(`Split ${hotspots.length} high-complexity/long function(s) (top: ${hotspots[0].file}:${hotspots[0].start_line} ${hotspots[0].name}(), cyclomatic=${hotspots[0].cyclomatic}).`);
  if (duplicates.length > 0) recommendations.push(`Deduplicate ${duplicates.length} repeated ${dupBlockLines}+ line code block(s) into shared helpers.`);
  if (highFanOutModules.length > 0) recommendations.push(`Reduce high outgoing coupling on ${highFanOutModules.slice(0, 3).map((m) => `${m.file}(${m.out_degree})`).join(', ')}.`);
  if (recommendations.length === 0) recommendations.push('Architecture graph is acyclic with zero complexity or duplication hotspots detected.');

  const out = {
    project: projName, project_dir: resolvedDir, dependency_graph_source: resolvedDir ? 'working_tree' : (db ? 'asset_index' : 'none'),
    dependency_graph_truncated: dependencyGraphTruncated, scanned_files: resolvedDir ? scannedFilesList.length : nodesMap.size,
    health_score: healthScore, grade, circular_count: circularDependencies.length, hotspot_count: hotspots.length,
    duplicate_count: duplicates.length, high_fanout_count: highFanOutModules.length,
    circular_dependencies: circularDependencies, hotspots, duplicates, high_fanout_modules: highFanOutModules.slice(0, 10), recommendations,
  };
  if (archResultCacheKey) {
    if (ARCH_HEALTH_RESULT_CACHE.size >= 32) ARCH_HEALTH_RESULT_CACHE.delete(ARCH_HEALTH_RESULT_CACHE.keys().next().value);
    ARCH_HEALTH_RESULT_CACHE.set(archResultCacheKey, structuredClone(out));
  }
  return out;
}
