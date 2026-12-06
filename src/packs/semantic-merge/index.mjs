import { sha256Hex } from '../../kernel/contracts.mjs';
import { independentPrivateAdditions } from './private-additions.mjs';
import { typedMerge } from './typed-merge.mjs';
import { withModuleSyntax } from '../../kernel/ecmascript.mjs';
import { closedDataModule, entityReferences, jsEntities, orderedImports } from './module-entities.mjs';
import { stripJsSource, validModule } from './source-lexing.mjs';
import { dataInitializers, onlyConstantCalls } from './data-initializer.mjs';
import { eagerMemberReceivers, priorReceiverEffects } from './member-receivers.mjs';

const IMPORT_LINE_RE = /^\s*(?:import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?|import\s+['"][^'"]+['"]\s*;?|from\s+[A-Za-z0-9_.]+\s+import\s+[^\n]+)\s*$/;
const ENTITY_START_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(function|class|const|let|interface|type|enum|def|fn|func)\s+([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)(?![$\u200c\u200d\p{ID_Continue}])/u;
const LEXICAL_TDZ_KINDS = new Set(['const', 'let', 'class']);
const JS_KEYWORDS = new Set(['await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield']);
const UNICODE_IDENT_ESC_RE = /\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})/;
const normalizeLf = (s) => String(s ?? '').replace(/\r\n/g, '\n');

function findMatchingEnd(s, startIdx, openCh, closeCh) {
  let d = 0; for (let j = startIdx; j < s.length; j += 1) { if (s[j] === openCh) d += 1; else if (s[j] === closeCh) { d -= 1; if (d === 0) return j; } } return -1;
}
function hasTopLevelDelimiter(s) {
  let d = 0;
  for (let i = 0; i < s.length; i += 1) { const ch = s[i]; if (ch === '(' || ch === '[' || ch === '{') d += 1; else if (ch === ')' || ch === ']' || ch === '}') d = Math.max(0, d - 1); else if (d === 0 && (ch === ',' || ch === ';' || ch === '\n' || ch === '\r')) return true; }
  return false;
}
function extractClassEagerSource(strippedClass) {
  const bodyIdx = strippedClass.indexOf('{'); if (bodyIdx < 0) return strippedClass;
  const body = strippedClass.slice(bodyIdx + 1), parts = [strippedClass.slice(0, bodyIdx)]; let i = 0, memberHead = '';
  while (i < body.length) {
    const ch = body[i]; if (ch === '}') break;
    if (ch === ';') { parts.push(memberHead); memberHead = ''; i += 1; continue; }
    if (ch === '{') {
      const trimmedHead = memberHead.trim(), end = findMatchingEnd(body, i, '{', '}'), block = end >= 0 ? body.slice(i, end + 1) : body.slice(i);
      let beforeParams = trimmedHead;
      if (trimmedHead.endsWith(')')) { let pd = 0; for (let k = trimmedHead.length - 1; k >= 0; k -= 1) { if (trimmedHead[k] === ')') pd += 1; else if (trimmedHead[k] === '(') { pd -= 1; if (pd === 0) { beforeParams = trimmedHead.slice(0, k); break; } } } }
      if (/(?:^|\n)\s*static\s*$/.test(trimmedHead) || beforeParams.includes('=')) parts.push(trimmedHead, block); else parts.push(beforeParams);
      memberHead = ''; i = end >= 0 ? end + 1 : body.length; continue;
    }
    memberHead += ch; i += 1;
  }
  if (memberHead.trim()) parts.push(memberHead); return parts.join(' ');
}
function isLazyFunctionExpression(rawExpr) {
  let clean = stripJsSource(rawExpr, true).trim().replace(/;+\s*$/, '').trim(); if (!clean) return false;
  const checkArrowBody = (bp) => (bp.startsWith('{') ? findMatchingEnd(bp, 0, '{', '}') === bp.length - 1 : !hasTopLevelDelimiter(bp));
  if (/^async\s+\(/.test(clean)) clean = clean.replace(/^async\s+/, '');
  if (clean.startsWith('(')) {
    const closeIdx = findMatchingEnd(clean, 0, '(', ')'); if (closeIdx < 0) return false;
    const after = clean.slice(closeIdx + 1).trim(); if (after.startsWith('(')) return false;
    return after.startsWith('=>') ? checkArrowBody(after.slice(2).trim()) : (after === '' && isLazyFunctionExpression(clean.slice(1, closeIdx)));
  }
  if (/^(?:async\s+)?function\b/.test(clean)) { const bStart = clean.indexOf('{'); return bStart >= 0 && findMatchingEnd(clean, bStart, '{', '}') === clean.length - 1; }
  const arrowM = /^(?:async\s+)?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\s*=>([\s\S]+)$/u.exec(clean); return arrowM ? checkArrowBody(arrowM[1].trim()) : false;
}
function collectIdents(strippedText, excludeName = null) {
  const refs = new Set(); for (const m of strippedText.matchAll(/(?:(?<=\.\.\.)|(?<![.$\u200c\u200d\p{ID_Continue}]))([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)(?![$\u200c\u200d\p{ID_Continue}])/gu)) if (m[1] !== excludeName && !JS_KEYWORDS.has(m[1])) refs.add(m[1]); return refs;
}
const hasEagerInvocation = (delimText) => /(?:(?:\?\.|[$\u200c\u200d\p{ID_Continue})\]}])\s*[(\[]|(?:^|[{,]\s*)\[[^\]]*\]\s*:|(?<![$\u200c\u200d\p{ID_Continue}])(?:new|in|instanceof)(?![$\u200c\u200d\p{ID_Continue}])|[$\u200c\u200d\p{ID_Continue})\]]\s*`|\$\{|[!=]=|[+\-*/%<>^~&|]|\.\.\.)/u.test(String(delimText || '').replace(/[!=]==|&&|\|\||\?\?/g, ' '));
const CTRL_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
function stripLazyObjBodies(stripped) {
  let out = '', i = 0;
  while (i < stripped.length) {
    if (stripped[i] === '(') {
      const endP = findMatchingEnd(stripped, i, '(', ')'); if (endP < 0) { out += stripped.slice(i); break; }
      const pre = out.trimEnd(), kwM = /([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)$/u.exec(pre);
      let j = endP + 1; while (j < stripped.length && /\s/.test(stripped[j])) j += 1;
      const isArrow = stripped.slice(j, j + 2) === '=>', inParen = pre.endsWith('(') || (kwM?.[1] === 'function' && pre.slice(0, -8).trimEnd().endsWith('('));
      if (isArrow) { j += 2; while (j < stripped.length && /\s/.test(stripped[j])) j += 1; }
      if (!inParen && (isArrow || (stripped[j] === '{' && (!kwM || !CTRL_KW.has(kwM[1])))) && stripped[j] === '{') {
        const endB = findMatchingEnd(stripped, j, '{', '}'), nxt = endB >= 0 ? stripped.slice(endB + 1).trimStart() : '';
        if (!nxt.startsWith('(') && !nxt.startsWith('?.(')) { out += pre.endsWith(']') ? ' : ' : ' '; i = endB >= 0 ? endB + 1 : stripped.length; continue; }
      }
      if (!inParen && isArrow) {
        let d = 0; while (j < stripped.length) { const c = stripped[j]; if (c === '(' || c === '[' || c === '{') d += 1; else if (c === ')' || c === ']' || c === '}') { if (d === 0) break; d -= 1; } else if (d === 0 && (c === ',' || c === ';' || c === '\n')) break; j += 1; }
        out += ' '; i = j; continue;
      }
    }
    out += stripped[i]; i += 1;
  }
  return out;
}
function extractTopLevelEagerSource(entityCode, selfName, mode = true) {
  if (selfName.startsWith('\0exp:')) return '';
  const head = ENTITY_START_RE.exec(entityCode), kind = head?.[1] || '';
  if (!LEXICAL_TDZ_KINDS.has(kind)) {
    if (!selfName.startsWith('\0')) return '';
    if (selfName === '\0default') { const rhs = entityCode.replace(/^\s*export\s+default\s+/, ''); return isLazyFunctionExpression(rhs) ? '' : stripLazyObjBodies(stripJsSource(rhs, mode)); }
    return stripLazyObjBodies(stripJsSource(entityCode, mode));
  }
  if (kind === 'class') return extractClassEagerSource(stripJsSource(entityCode, mode));
  const eqIdx = entityCode.indexOf('='), expr = eqIdx >= 0 ? entityCode.slice(eqIdx + 1) : '';
  return isLazyFunctionExpression(expr) ? '' : stripLazyObjBodies(stripJsSource(expr, mode));
}
function extractTopLevelEagerIdentifiers(entityCode, selfName) {
  const kind = ENTITY_START_RE.exec(entityCode)?.[1] || '', src = extractTopLevelEagerSource(entityCode, selfName, true); return src ? collectIdents(src, kind === 'class' ? selfName : null) : new Set();
}
function extractImportLocalBindings(impLine) {
  const bindings = [], m = /^import\s+([\s\S]+?)\s+from\s+['"][^'"]+['"]/.exec(String(impLine || '').trim()); if (!m) return bindings;
  let clause = m[1].trim(); const braceMatch = /\{([\s\S]*)\}/.exec(clause);
  if (braceMatch) { for (const part of braceMatch[1].split(',')) { const p = part.trim(); if (!p) continue; const asM = /\bas\s+([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)$/u.exec(p); bindings.push(asM ? asM[1] : p.replace(/^type\s+/, '').trim()); } clause = clause.replace(braceMatch[0], '').replace(/,/g, ' ').trim(); }
  const nsM = /\*\s+as\s+([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)/u.exec(clause); if (nsM) { bindings.push(nsM[1]); clause = clause.replace(nsM[0], '').replace(/,/g, ' ').trim(); }
  if (/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(clause)) bindings.push(clause); return bindings.filter(Boolean);
}
function extractDeclaredBindingsStrict(code, kw) {
  const stripped = stripJsSource(code, true), kwIdx = stripped.indexOf(kw);
  if (kwIdx < 0) return null;
  const names = [], nameAt = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/uy; let d = 0, expectName = true, prevNonWs = '', i = kwIdx + kw.length;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (d === 0 && ch === ';') break;
    if (d === 0 && ch === '\n' && !expectName && prevNonWs && !'=,+?:|&'.includes(prevNonWs)) { const rest = stripped.slice(i + 1).trimStart(); if (!rest || !rest.startsWith(',')) break; }
    if (d === 0 && expectName && (ch === '{' || ch === '[')) return null;
    if (ch === '(' || ch === '[' || ch === '{') { d += 1; prevNonWs = ch; i += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { d = Math.max(0, d - 1); prevNonWs = ch; i += 1; continue; }
    if (d === 0 && ch === ',') { expectName = true; prevNonWs = ch; i += 1; continue; }
    if (d === 0 && ch === '=') { expectName = false; prevNonWs = ch; i += 1; continue; }
    if (d === 0 && expectName) {
      nameAt.lastIndex = i;
      const ident = nameAt.exec(stripped);
      if (ident) { names.push(ident[0]); expectName = false; prevNonWs = 'I'; i = nameAt.lastIndex; continue; }
    }
    if (!/\s/.test(ch)) prevNonWs = ch;
    i += 1;
  }
  return names.length > 0 ? names : null;
}
function extractDeclaredLexicalBindings(code) {
  const m = ENTITY_START_RE.exec(code);
  if (!m || !LEXICAL_TDZ_KINDS.has(m[1])) return [];
  return m[1] === 'class' ? [m[2]] : extractDeclaredBindingsStrict(code, m[1]);
}
function orderMergedEntitiesSafely(survivingMap, pBase, pOurs, pTheirs) {
  const survivingNames = [...survivingMap.keys()], survivingSet = new Set(survivingNames);
  const adj = new Map(survivingNames.map((n) => [n, new Set()])), indeg = new Map(survivingNames.map((n) => [n, 0]));
  const addEdge = (u, v) => { if (u !== v && survivingSet.has(u) && survivingSet.has(v) && !adj.get(u).has(v)) { adj.get(u).add(v); indeg.set(v, indeg.get(v) + 1); } };
  for (const branchOrder of [pOurs.order, pTheirs.order]) { const filt = branchOrder.filter((n) => survivingSet.has(n)); for (let i = 0; i < filt.length - 1; i += 1) addEdge(filt[i], filt[i + 1]); }
  const tdzBindingOwner = new Map(), allBindingOwner = new Map(), bodyRefs = new Map(), eagerRefs = new Map(), eagerCalls = new Map(), entityKind = new Map(), eagerReceivers = new Map();
  const analyzeData = dataInitializers(survivingMap), opaqueEffects = new Map(), readBindings = new Map(), opaqueReads = new Set(), transfers = [];
  const closedCalls = !pOurs.imports.length && !pTheirs.imports.length && onlyConstantCalls(survivingMap);
  const inheritedEffects = new Set();
  for (const [name, code] of survivingMap.entries()) {
    const lexBindings = extractDeclaredLexicalBindings(code);
    if (lexBindings === null) return { ok: false, conflicts: [{ entity: name, reason: 'unsupported_destructuring_binding' }] };
    for (const binding of lexBindings) {
      if (tdzBindingOwner.has(binding) && tdzBindingOwner.get(binding) !== name) return { ok: false, conflicts: [{ entity: binding, reason: 'duplicate_lexical_binding' }] };
      tdzBindingOwner.set(binding, name); allBindingOwner.set(binding, name);
    }
    const hm = ENTITY_START_RE.exec(code); entityKind.set(name, hm?.[1] || '');
    if (hm && !allBindingOwner.has(hm[2])) allBindingOwner.set(hm[2], name);
    bodyRefs.set(name, entityReferences(code) ?? collectIdents(stripJsSource(code, true)));
    const eRefs = extractTopLevelEagerIdentifiers(code, name);
    eagerRefs.set(name, eRefs);
    const eagerSrc = extractTopLevelEagerSource(code, name, 'delims');
    const data = analyzeData(name);
    const receivers = data ?? eagerMemberReceivers(eagerSrc, collectIdents);
    if (receivers.uncertain) return { ok: false, conflicts: [{ entity: name, reason: 'unresolved_eager_member_receiver' }] };
    eagerReceivers.set(name, receivers.refs);
    const unknownCall = !data && eagerSrc && hasEagerInvocation(eagerSrc);
    if ((unknownCall && !closedCalls) || receivers.refs.size || receivers.inheritedRead) opaqueReads.add(name);
    const mayStore = unknownCall || (!data && /(?<![=!<>])=(?!=|>)/.test(eagerSrc));
    if (receivers.refs.size || receivers.inheritedRead || data?.coercions.size || mayStore) {
      const affected = new Set([...eRefs, ...receivers.refs, ...(data?.coercions ?? [])]);
      if (mayStore) transfers.push(new Set([...affected, ...bodyRefs.get(name)]));
      else if (receivers.inheritedRead && !receivers.refs.size && !data?.coercions.size) inheritedEffects.add(name);
      opaqueEffects.set(name, affected);
    }
    readBindings.set(name, data?.bindings ?? (unknownCall ? new Set([...receivers.refs, ...eRefs]) : receivers.refs));
    eagerCalls.set(name, data?.coercions ?? (unknownCall ? eRefs : new Set()));
  }
  const past = new Map(), baseData = dataInitializers(pBase.entities);
  for (const [name, code] of pBase.entities) {
    if (code === survivingMap.get(name) || name.startsWith('\0trivia:') || name === '\0trailing') continue;
    const source = extractTopLevelEagerSource(code, name, 'delims');
    if (!source || source === extractTopLevelEagerSource(survivingMap.get(name) ?? '', name, 'delims')) continue;
    const data = baseData(name);
    if (data && !data.refs.size && !data.coercions.size && !data.inheritedRead) continue;
    const previous = Symbol(name), refs = collectIdents(stripJsSource(code, true), name);
    past.set(previous, name);
    opaqueEffects.set(previous, refs);
    transfers.push(refs);
  }
  let closedData;
  const isClosedData = () => closedData ??= !pOurs.imports.length && !pTheirs.imports.length && closedDataModule(survivingMap);
  const priorEffects = priorReceiverEffects(opaqueEffects, bodyRefs, readBindings, opaqueReads, eagerReceivers, [pBase, pOurs, pTheirs], transfers, inheritedEffects, past, isClosedData);
  const reachableTdzOwners = (startEntity) => {
    const owners = new Set(), visited = new Set([startEntity]), isClass = entityKind.get(startEntity) === 'class';
    const callQueue = [...eagerCalls.get(startEntity), ...eagerReceivers.get(startEntity), ...priorEffects.get(startEntity).prior];
    for (const ref of (eagerRefs.get(startEntity) || [])) {
      const tdzOwner = tdzBindingOwner.get(ref);
      if (tdzOwner && (tdzOwner !== startEntity || !isClass)) owners.add(tdzOwner);
    }
    while (callQueue.length > 0) {
      const ref = callQueue.pop(), callee = allBindingOwner.get(ref) ?? ref;
      if (visited.has(callee) || !bodyRefs.has(callee)) continue;
      visited.add(callee);
      for (const r of (bodyRefs.get(callee) || [])) {
        const tdzOwner = tdzBindingOwner.get(r);
        if (tdzOwner) owners.add(tdzOwner);
        if (allBindingOwner.has(r)) callQueue.push(r);
      }
    }
    return owners;
  };
  for (const name of survivingNames) {
    const owners = reachableTdzOwners(name);
    if (owners.has(name)) return { ok: false, conflicts: [{ entity: name, reason: 'self_tdz_initialization' }] };
    if (priorEffects.get(name).unresolved) return { ok: false, conflicts: [{ entity: name, reason: 'unresolved_eager_member_receiver' }] };
    for (const owner of owners) addEdge(owner, name);
  }
  const prefRank = new Map([...new Set([...pBase.order, ...pOurs.order, ...pTheirs.order])].map((n, idx) => [n, idx]));
  const ready = survivingNames.filter((n) => indeg.get(n) === 0).sort((a, b) => (prefRank.get(a) ?? 9999) - (prefRank.get(b) ?? 9999)), ordered = [];
  while (ready.length > 0) {
    const cur = ready.shift(); ordered.push(cur);
    for (const nxt of adj.get(cur)) { const d = indeg.get(nxt) - 1; indeg.set(nxt, d); if (d === 0) { ready.push(nxt); ready.sort((a, b) => (prefRank.get(a) ?? 9999) - (prefRank.get(b) ?? 9999)); } }
  }
  if (ordered.length !== survivingNames.length) return { ok: false, conflicts: survivingNames.filter((n) => !ordered.includes(n)).map((entity) => ({ entity, reason: 'ordering_or_tdz_conflict' })) };
  const pos = new Map(ordered.map((n, idx) => [n, idx]));
  for (const name of ordered) for (const owner of reachableTdzOwners(name)) if (pos.get(owner) >= pos.get(name)) return { ok: false, conflicts: [{ entity: name, reason: `tdz_forward_reference:${owner}` }] };
  return { ok: true, ordered };
}

function normalizeJsonLexeme(raw) {
  let out = '', inStr = false;
  for (let i = 0; i < raw.length; i += 1) { const ch = raw[i]; if (inStr) { out += ch; if (ch === '\\' && i + 1 < raw.length) { out += raw[i + 1]; i += 1; } else if (ch === '"') inStr = false; } else if (ch === '"') { inStr = true; out += ch; } else if (!/\s/.test(ch)) out += ch; }
  return out;
}
function scanJsonString(s, start) { let i = start + 1; while (i < s.length) { if (s[i] === '\\') { i += 2; continue; } if (s[i] === '"') return i + 1; i += 1; } return -1; }
function hasDuplicateJsonKeysDeep(str) {
  const s = String(str), stk = []; let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1; if (i >= s.length) break;
    const ch = s[i], top = stk[stk.length - 1];
    if (ch === '{') { stk.push({ t: 'o', k: new Set(), exp: true }); i += 1; } else if (ch === '[') { stk.push({ t: 'a' }); i += 1; } else if (ch === '}' || ch === ']') { stk.pop(); i += 1; }
    else if (ch === ',') { if (top?.t === 'o') top.exp = true; i += 1; } else if (ch === ':') { if (top?.t === 'o') top.exp = false; i += 1; }
    else if (ch === '"') { const end = scanJsonString(s, i); if (end < 0) return true; if (top?.t === 'o' && top.exp) { const k = JSON.parse(s.slice(i, end)); if (top.k.has(k)) return true; top.k.add(k); top.exp = false; } i = end; }
    else i += 1;
  }
  return false;
}
function parseJsonObjectRawEntries(str) {
  const parsed = JSON.parse(str); if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || hasDuplicateJsonKeysDeep(str)) return null;
  const s = String(str), entries = new Map(); let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i += 1; };
  ws(); if (s[i] !== '{') return null; i += 1; ws();
  while (i < s.length && s[i] !== '}') {
    if (s[i] !== '"') return null; const kEnd = scanJsonString(s, i); if (kEnd < 0) return null;
    const key = JSON.parse(s.slice(i, kEnd)); if (entries.has(key)) return null; i = kEnd;
    ws(); if (s[i] !== ':') return null; i += 1; ws(); const vs = i;
    if (s[i] === '"') { const vEnd = scanJsonString(s, i); if (vEnd < 0) return null; i = vEnd; }
    else if (s[i] === '{' || s[i] === '[') { let d = 0; while (i < s.length) { if (s[i] === '"') { const vEnd = scanJsonString(s, i); if (vEnd < 0) return null; i = vEnd; continue; } if (s[i] === '{' || s[i] === '[') d += 1; else if (s[i] === '}' || s[i] === ']') { d -= 1; if (d === 0) { i += 1; break; } } i += 1; } }
    else { while (i < s.length && !/[\s,}]/.test(s[i])) i += 1; }
    const rawVal = s.slice(vs, i); entries.set(key, { rawVal, normVal: normalizeJsonLexeme(rawVal) });
    ws(); if (s[i] === ',') { i += 1; ws(); } else if (s[i] !== '}') return null;
  }
  return entries;
}
function mergeJsonThreeWay(baseStr, oursStr, theirsStr) {
  const [bMap, oMap, tMap] = [parseJsonObjectRawEntries(baseStr), parseJsonObjectRawEntries(oursStr), parseJsonObjectRawEntries(theirsStr)];
  if (!bMap || !oMap || !tMap) return null;
  const kept = [], conflicts = [];
  for (const k of [...new Set([...bMap.keys(), ...oMap.keys(), ...tMap.keys()])]) {
    const [b, o, t] = [bMap.get(k), oMap.get(k), tMap.get(k)];
    if (o?.normVal === t?.normVal) { if (o) kept.push({ k, rawVal: o.rawVal }); } else if (o?.normVal === b?.normVal) { if (t) kept.push({ k, rawVal: t.rawVal }); } else if (t?.normVal === b?.normVal) { if (o) kept.push({ k, rawVal: o.rawVal }); } else conflicts.push({ entity: `json_key:${k}`, ours: o?.rawVal, theirs: t?.rawVal });
  }
  if (conflicts.length > 0) return { clean: false, merged_text: null, strategy: 'json-entity-3way', conflicts };
  const mergedText = kept.length > 0 ? `{\n${kept.map(({ k, rawVal }) => `  ${JSON.stringify(k)}: ${rawVal}`).join(',\n')}\n}\n` : '{}\n';
  JSON.parse(mergedText); return { clean: true, merged_text: mergedText, strategy: 'json-entity-3way', conflicts: [] };
}
function parseModuleEntities(text) {
  if (UNICODE_IDENT_ESC_RE.test(stripJsSource(text, true))) return null;
  const lines = normalizeLf(text).split('\n'), imports = [], entities = new Map(), order = []; let idx = 0;
  while (idx < lines.length) { const ln = lines[idx]; if (!ln.trim()) { idx += 1; continue; } if (IMPORT_LINE_RE.test(ln)) { imports.push(ln.trim()); idx += 1; continue; } if (/^\s*import\b/.test(ln)) return null; break; }
  let currentName = '\0preamble', currentKind = '', currentLines = [], braceDepth = 0, parenDepth = 0, brackDepth = 0, seenBlockOpen = false, stmtCounter = 0;
  const flush = () => { const body = currentLines.join('\n').trimEnd(); if (!body.trim()) return true; if (entities.has(currentName)) return false; entities.set(currentName, body); order.push(currentName); return true; };
  const startEntity = (kind, name, ln) => { if (!flush()) return false; currentKind = kind; currentName = name; currentLines = [ln]; braceDepth = 0; parenDepth = 0; brackDepth = 0; seenBlockOpen = false; return true; };
  const structure = stripJsSource(normalizeLf(text), 'structure').split('\n');
  const updateDepth = () => {
    const clean = structure[idx]; let closedAt = -1;
    for (let k = 0; k < clean.length; k += 1) {
      const ch = clean[k];
      if (ch === '{') { braceDepth += 1; seenBlockOpen = true; } else if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); if (braceDepth === 0 && parenDepth === 0 && brackDepth === 0 && seenBlockOpen && closedAt === -1) closedAt = k; }
      else if (ch === '(') parenDepth += 1; else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1); else if (ch === '[') brackDepth += 1; else if (ch === ']') brackDepth = Math.max(0, brackDepth - 1);
      else if (ch === ';' && braceDepth === 0 && parenDepth === 0 && brackDepth === 0 && clean.slice(k + 1).replace(/[;\s]/g, '').length > 0) return false;
    }
    return !((currentKind === 'function' || currentKind === 'class') && closedAt >= 0 && clean.slice(closedAt + 1).replace(/[;\s]/g, '').length > 0);
  };
  for (; idx < lines.length; idx += 1) {
    const ln = lines[idx], top = braceDepth === 0 && parenDepth === 0 && brackDepth === 0;
    if (top && (/^\s*import\b/.test(ln) || /^\s*export\s+\*/.test(ln) || /^\s*(?:export\s+)?(?:const|let|var)\s*[\[{]/.test(ln) || /^\s*(?:export\s+)?var\b/.test(ln))) return null;
    const m = top ? ENTITY_START_RE.exec(ln) : null;
    if (m) { if (!startEntity(m[1], m[2], ln) || !updateDepth()) return null; }
    else if (top && /^\s*export\s+default\b/.test(ln)) { if (!startEntity('default', '\0default', ln) || !updateDepth()) return null; }
    else if (top && /^\s*export\s*\{/.test(ln)) { if (!startEntity('export_list', `\0exp:${ln.trim()}`, ln) || !updateDepth() || braceDepth !== 0) return null; }
    else if (top && seenBlockOpen && (currentKind === 'function' || currentKind === 'class') && ln.trim().length > 0 && !ln.trim().startsWith('//')) { stmtCounter += 1; if (!startEntity('', `\0stmt:${stmtCounter}`, ln) || !updateDepth()) return null; }
    else { currentLines.push(ln); if (!updateDepth()) return null; }
  }
  return (braceDepth === 0 && parenDepth === 0 && brackDepth === 0 && flush()) ? { imports, entities, order } : null;
}

const MERGE_RESULT_LRU = new Map();
const MAX_MERGE_LRU = 256;

export function semanticThreeWayMerge(input) {
  const { base_text = '', ours_text = '', theirs_text = '', file_path = '' } = input || {};
  const [b, o, t] = [String(base_text ?? ''), String(ours_text ?? ''), String(theirs_text ?? '')];
  const fp = String(file_path ?? '');
  const cacheable = (b.length + o.length + t.length) <= 262144;
  const key = cacheable ? `${fp}\0${b.length}\0${o.length}\0${t.length}\0${sha256Hex(`${b}\0${o}\0${t}`)}` : '';
  if (cacheable) {
    const hit = MERGE_RESULT_LRU.get(key);
    if (hit && hit.fp === fp && hit.b === b && hit.o === o && hit.t === t) {
      MERGE_RESULT_LRU.delete(key);
      MERGE_RESULT_LRU.set(key, hit);
      return { ...hit.res, conflicts: hit.res.conflicts.map((c) => ({ ...c })) };
    }
  }
  const res = withModuleSyntax(() => mergeSources(input));
  if (cacheable) {
    if (MERGE_RESULT_LRU.size >= MAX_MERGE_LRU) MERGE_RESULT_LRU.delete(MERGE_RESULT_LRU.keys().next().value);
    MERGE_RESULT_LRU.set(key, { fp, b, o, t, res: { ...res, conflicts: res.conflicts.map((c) => ({ ...c })) } });
  }
  return res;
}

function mergeSources({ base_text = '', ours_text = '', theirs_text = '', file_path = '' } = {}) {
  const [base, ours, theirs] = [base_text, ours_text, theirs_text].map(text => String(text ?? ''));
  if (String(file_path).toLowerCase().endsWith('.json')) {
    try {
      JSON.parse(base); JSON.parse(ours); JSON.parse(theirs);
      if (hasDuplicateJsonKeysDeep(base) || hasDuplicateJsonKeysDeep(ours) || hasDuplicateJsonKeysDeep(theirs)) return { clean: false, merged_text: null, strategy: 'json-entity-3way', conflicts: [{ entity: 'duplicate_json_key' }] };
      if (ours === theirs) return { clean: true, merged_text: ours, strategy: 'identical', conflicts: [] };
      if (ours === base) return { clean: true, merged_text: theirs, strategy: 'fast_forward_theirs', conflicts: [] };
      if (theirs === base) return { clean: true, merged_text: ours, strategy: 'fast_forward_ours', conflicts: [] };
      const j = mergeJsonThreeWay(base, ours, theirs); if (j) return j;
    } catch (err) { void err; }
    return { clean: false, merged_text: null, strategy: 'json-entity-3way', conflicts: [{ entity: 'invalid_or_duplicate_json' }] };
  }
  const typed = /\.(?:[cm]?ts|tsx|jsx)$/i.test(file_path);
  if (typed) {
    const result = typedMerge(file_path, base, ours, theirs);
    if (result) return result;
  }
  if (ours === theirs) return { clean: true, merged_text: ours, strategy: 'identical', conflicts: [] };
  if (ours === base) return { clean: true, merged_text: theirs, strategy: 'fast_forward_theirs', conflicts: [] };
  if (theirs === base) return { clean: true, merged_text: ours, strategy: 'fast_forward_ours', conflicts: [] };
  const javascript = typed || /\.(?:[cm]?js)$/i.test(file_path) || (!file_path && [base, ours, theirs].every(validModule));
  if (javascript) {
    const appended = independentPrivateAdditions(base, ours, theirs);
    if (appended !== null) return { clean: true, merged_text: appended, strategy: 'entity-3way', conflicts: [] };
  }
  const parse = javascript ? text => jsEntities(text, IMPORT_LINE_RE, ENTITY_START_RE) : parseModuleEntities;
  const [pBase, pOurs, pTheirs] = [base, ours, theirs].map(parse);
  if (!pBase || !pOurs || !pTheirs) return { clean: false, merged_text: null, strategy: 'unstructured_fallback', conflicts: [{ entity: 'duplicate_or_unparseable' }] };
  const choose = (a, b, c) => b === c || a === c ? b : a === b ? c : null;
  const mergedImports = orderedImports(pBase.imports, pOurs.imports, pTheirs.imports);
  const header = choose(...[pBase, pOurs, pTheirs].map(branch => branch.header ?? ''));
  const statements = branch => JSON.stringify(branch.order.filter(name => name.startsWith('\0stmt:')).map(name => branch.entities.get(name)));
  if (mergedImports === null || header === null || choose(...[pBase, pOurs, pTheirs].map(statements)) === null) {
    return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts: [{ entity: 'module', reason: 'divergent_module_sequence' }] };
  }
  const surviving = new Map(), conflicts = [];
  for (const name of [...new Set([...pBase.order, ...pOurs.order, ...pTheirs.order])]) {
    const [bVal, oVal, tVal] = [pBase.entities.get(name), pOurs.entities.get(name), pTheirs.entities.get(name)];
    if (oVal === tVal) { if (oVal !== undefined) surviving.set(name, oVal); }
    else if (oVal === bVal) { if (tVal !== undefined) surviving.set(name, tVal); }
    else if (tVal === bVal) { if (oVal !== undefined) surviving.set(name, oVal); }
    else conflicts.push({ entity: name, reason: bVal === undefined ? 'duplicate_concurrent_addition' : 'divergent_entity_body' });
  }
  const allEntityBindings = new Set();
  for (const [name, code] of surviving.entries()) { if (!name.startsWith('\0')) allEntityBindings.add(name); const named = ENTITY_START_RE.exec(code)?.[2]; if (named) allEntityBindings.add(named); const lex = extractDeclaredLexicalBindings(code); if (lex === null) conflicts.push({ entity: name, reason: 'unsupported_destructuring_binding' }); else for (const b of lex) allEntityBindings.add(b); }
  const seenLocalBindings = new Set();
  for (const imp of mergedImports) for (const b of extractImportLocalBindings(imp)) { if (seenLocalBindings.has(b) || allEntityBindings.has(b)) conflicts.push({ entity: b, reason: 'duplicate_local_binding' }); seenLocalBindings.add(b); }
  const deletedBindings = new Set();
  for (const imp of pBase.imports) for (const b of extractImportLocalBindings(imp)) if (!seenLocalBindings.has(b) && !allEntityBindings.has(b)) deletedBindings.add(b);
  for (const [, code] of pBase.entities.entries()) { const hm = ENTITY_START_RE.exec(code); if (hm && !allEntityBindings.has(hm[2]) && !seenLocalBindings.has(hm[2])) deletedBindings.add(hm[2]); for (const b of (extractDeclaredLexicalBindings(code) || [])) if (!allEntityBindings.has(b) && !seenLocalBindings.has(b)) deletedBindings.add(b); }
  if (deletedBindings.size > 0) for (const [name, code] of surviving.entries()) for (const ref of entityReferences(code) ?? collectIdents(stripJsSource(code, true), name)) if (ref !== name && deletedBindings.has(ref)) conflicts.push({ entity: name, reason: `deleted_binding_referenced:${ref}` });
  if (conflicts.length > 0) return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts };
  const orderRes = orderMergedEntitiesSafely(surviving, pBase, pOurs, pTheirs);
  if (!orderRes.ok) return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts: orderRes.conflicts };
  for (let i = 0; i < orderRes.ordered.length - 1; i += 1) {
    const prevCode = surviving.get(orderRes.ordered[i]), nextCode = surviving.get(orderRes.ordered[i + 1]);
    const prevClean = stripJsSource(prevCode, 'delims').trimEnd(), nextClean = stripJsSource(nextCode, 'delims').trimStart(), prevKind = ENTITY_START_RE.exec(prevCode)?.[1] || '';
    if (/^[(\[`/+-]/.test(nextClean) && !(prevClean.endsWith(';') || ((prevKind === 'function' || prevKind === 'class') && prevClean.endsWith('}')))) return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts: [{ entity: orderRes.ordered[i + 1], reason: 'asi_boundary_hazard' }] };
  }
  const eol = (base || ours || theirs).match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const sections = [header, mergedImports.join(eol), orderRes.ordered.map(n => surviving.get(n)).join(eol + eol)].filter(Boolean);
  const mergedText = sections.join(eol + eol) + eol;
  if (javascript && !validModule(mergedText)) return { clean: false, merged_text: null, strategy: 'entity-3way', conflicts: [{ entity: 'syntax_check', reason: 'merged_output_syntax_invalid' }] };
  return { clean: true, merged_text: mergedText, strategy: 'entity-3way', conflicts: [] };
}
export function detectDuplicateSignatures({ source_text = '' } = {}) {
  const seen = new Set(), duplicates = [];
  for (const ln of normalizeLf(source_text).split('\n')) { const m = ENTITY_START_RE.exec(ln); if (m) { if (seen.has(m[2])) duplicates.push(m[2]); seen.add(m[2]); } }
  return { ok: duplicates.length === 0, duplicates };
}
export function registerPack({ registerCapability }) {
  registerCapability('semantic-merge:three-way', semanticThreeWayMerge, { privileged: false });
  registerCapability('semantic-merge:duplicate-sig-check', detectDuplicateSignatures, { privileged: false });
}
