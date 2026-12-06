import path from 'node:path';

// Archive member names always use POSIX separators. Node treats backslashes
// in CommonJS filenames as separators on Windows and as filename bytes on Unix.
const commonJsPath = spec => process.platform === 'win32' ? spec.replaceAll('\\', '/') : spec;

// Resolve against the supplied member inventory. An archived pack may have no
// corresponding directory on disk. A package entry is data and is never loaded.
export function packDependencyChecker(id, members, sourceFor, kernelFiles) {
  const root = '/src/packs/' + id;
  const kernel = '/src/kernel';
  const within = (file, dir) => file === dir || file.startsWith(dir + '/');
  const manifests = new Map();
  const has = target => members.has(target.slice(1)) || kernelFiles.has(target.slice(1));
  const asFile = target => has(target) || has(target + '.js') || has(target + '.json');
  const asIndex = dir => has(path.posix.join(dir, 'index.js')) || has(path.posix.join(dir, 'index.json'));
  function asDirectory(dir) {
    const manifest = path.posix.join(dir, 'package.json');
    if (has(manifest)) {
      if (!manifests.has(manifest)) {
        let main;
        const key = manifest.slice(1);
        const source = within(manifest, kernel) ? kernelFiles.get(key) : sourceFor(key);
        if (typeof source !== 'string') return false;
        try {
          main = JSON.parse(source.replace(/^\ufeff/, '')).main;
        } catch (err) {
          if (!(err instanceof SyntaxError || err instanceof TypeError)) throw err;
          return false;
        }
        manifests.set(manifest, main);
      }
      const main = manifests.get(manifest);
      if (typeof main === 'string' && main) {
        const target = path.posix.resolve(dir, commonJsPath(main));
        if (!within(target, within(dir, kernel) ? kernel : root)) return false;
        if (asFile(target) || asIndex(target)) return true;
      }
    }
    return asIndex(dir);
  }
  return function missingLocalImports(file, source) {
    if (file.endsWith('.json')) return [];
    const missing = [];
    for (const { kind, spec: literal } of extractImportSpecifiers(source)) {
      const spec = kind === 'require' ? commonJsPath(literal) : literal;
      if (!/^(?:\.{1,2})(?:\/|$)/.test(spec)) continue;
      const target = kind === 'require'
        ? path.posix.resolve('/', path.posix.dirname(file), spec)
        : decodeURIComponent(new URL(spec, 'file:///' + file.split('/').map(encodeURIComponent).join('/')).pathname);
      if (!within(target, root) && !within(target, kernel)) continue;
      const resolved = kind === 'require'
        ? (!/(?:\/|(?:^|\/)\.{1,2})$/.test(spec) && asFile(target)) || asDirectory(target)
        : has(target);
      if (!resolved) missing.push(target);
    }
    return missing;
  };
}

const REGEX_PRECEDING_KW = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do']);
const CTRL_PAREN_KW = new Set(['if', 'while', 'for', 'with']);
const LINE_END = /[\r\n\u2028\u2029]/;

// Decode string escapes as data. Never evaluate a pack to inspect its imports.
const escapedChars = new Map(Object.entries({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }));
function readEscape(source, start) {
  const ch = source[start + 1];
  if (LINE_END.test(ch)) {
    return ['', start + (ch === '\r' && source[start + 2] === '\n' ? 3 : 2)];
  }
  if (ch === 'x' || ch === 'u') {
    const match = /^(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]+)\})/i.exec(source.slice(start + 1));
    if (match) {
      const code = parseInt(match[1] ?? match[2] ?? match[3], 16);
      if (code <= 0x10ffff) return [String.fromCodePoint(code), start + 1 + match[0].length];
    }
  }
  return [escapedChars.get(ch) ?? ch, start + 2];
}

function isLineEnd(c) {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}
function isWs(c) {
  return c < 128 ? (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) : (c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029 || /\s/.test(String.fromCharCode(c)));
}
function isIdStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}
function isIdPart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}
function isNumPart(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46;
}

function tokenizeJsForImports(src) {
  const s = String(src || '');
  const len = s.length;
  const tokens = [], parenStack = [];
  let i = 0;
  const canStartRegex = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev || prev.type === 'ctrl_rparen') return true;
    if (prev.type === 'id') return REGEX_PRECEDING_KW.has(prev.value);
    if (prev.type === 'punct') return prev.value !== ')' && prev.value !== ']' && prev.value !== '}';
    return false;
  };
  const scanRange = (stopOnBrace) => {
    let braceDepth = 0;
    while (i < len) {
      const code = s.charCodeAt(i);
      if (stopOnBrace && code === 125 && braceDepth === 0) { i += 1; return; }
      if (isWs(code)) { i += 1; continue; }
      if (code === 47) { // '/'
        const next = s.charCodeAt(i + 1);
        if (next === 47) { i += 2; while (i < len && !isLineEnd(s.charCodeAt(i))) i += 1; continue; }
        if (next === 42) {
          const end = s.indexOf('*/', i + 2);
          i = end === -1 ? len : end + 2;
          continue;
        }
        if (canStartRegex()) {
          i += 1;
          let inClass = false;
          while (i < len && !isLineEnd(s.charCodeAt(i))) {
            const c = s.charCodeAt(i);
            if (c === 92 && i + 1 < len) { i += 2; continue; }
            if (c === 91) inClass = true;
            else if (c === 93) inClass = false;
            else if (c === 47 && !inClass) { i += 1; break; }
            i += 1;
          }
          while (i < len) {
            const c = s.charCodeAt(i);
            if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) i += 1; else break;
          }
          tokens.push({ type: 're', value: '' }); continue;
        }
      }
      if (code === 39 || code === 34) { // ' or "
        const quote = code;
        i += 1;
        let segStart = i, val = '';
        while (i < len) {
          const c = s.charCodeAt(i);
          if (c === quote) break;
          if (c === 92 && i + 1 < len) {
            if (i > segStart) val += s.slice(segStart, i);
            const [decoded, next] = readEscape(s, i);
            val += decoded; i = next; segStart = i;
          } else { i += 1; }
        }
        if (i > segStart) val = val ? val + s.slice(segStart, i) : s.slice(segStart, i);
        i += 1; tokens.push({ type: 'str', value: val }); continue;
      }
      if (code === 96) { // `
        i += 1;
        let segStart = i, val = '', hasExpr = false;
        while (i < len) {
          const c = s.charCodeAt(i);
          if (c === 96) break;
          if (c === 92 && i + 1 < len) {
            if (i > segStart) val += s.slice(segStart, i);
            const [decoded, next] = readEscape(s, i);
            val += decoded; i = next; segStart = i;
          } else if (c === 36 && s.charCodeAt(i + 1) === 123) {
            if (i > segStart) val += s.slice(segStart, i);
            hasExpr = true; i += 2; scanRange(true); segStart = i;
          } else { i += 1; }
        }
        if (i > segStart) val = val ? val + s.slice(segStart, i) : s.slice(segStart, i);
        i += 1; tokens.push({ type: hasExpr ? 'tpl' : 'str', value: val }); continue;
      }
      if (code >= 48 && code <= 57) {
        let end = i + 1;
        while (end < len && isNumPart(s.charCodeAt(end))) end += 1;
        tokens.push({ type: 'num', value: s.slice(i, end) }); i = end; continue;
      }
      if (isIdStart(code)) {
        let end = i + 1;
        while (end < len && isIdPart(s.charCodeAt(end))) end += 1;
        tokens.push({ type: 'id', value: s.slice(i, end) }); i = end; continue;
      }
      if (code === 40) { // (
        const prev = tokens[tokens.length - 1];
        parenStack.push(Boolean(prev?.type === 'id' && CTRL_PAREN_KW.has(prev.value)));
        tokens.push({ type: 'punct', value: '(' }); i += 1; continue;
      }
      if (code === 41) { // )
        tokens.push({ type: parenStack.pop() === true ? 'ctrl_rparen' : 'punct', value: ')' }); i += 1; continue;
      }
      if (stopOnBrace) { if (code === 123) braceDepth += 1; else if (code === 125) braceDepth -= 1; }
      if (code === 46 && s.charCodeAt(i + 1) === 46 && s.charCodeAt(i + 2) === 46) {
        tokens.push({ type: 'punct', value: '...' }); i += 3;
      } else {
        tokens.push({ type: 'punct', value: s[i] }); i += 1;
      }
    }
  };
  scanRange(false);
  return tokens;
}

// A literal argument may be wrapped in grouping parentheses. A dynamic
// expression beginning with a string has no statically known filename.
function literalArgument(tokens, start) {
  let cursor = start;
  while (tokens[cursor]?.type === 'punct' && tokens[cursor].value === '(') cursor++;
  const literal = tokens[cursor];
  if (literal?.type !== 'str') return null;
  let end = cursor + 1;
  for (let level = start; level < cursor; level++, end++) {
    if (tokens[end]?.type !== 'punct' || tokens[end].value !== ')') return null;
  }
  return tokens[end]?.type === 'punct' && [')', ','].includes(tokens[end].value) ? literal.value : null;
}

const SPECIFIER_LRU = new Map();

function extractImportSpecifiers(content) {
  const s = String(content || '');
  const hit = SPECIFIER_LRU.get(s);
  if (hit) {
    SPECIFIER_LRU.delete(s);
    SPECIFIER_LRU.set(s, hit);
    return hit;
  }
  const tokens = tokenizeJsForImports(s);
  const specs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'id') continue;
    if (tokens[i - 1]?.type === 'punct' && ['.', '#'].includes(tokens[i - 1].value)) continue;
    if (t.value === 'import' || t.value === 'export') {
      const next = tokens[i + 1];
      if (!next) continue;
      if (t.value === 'import' && next.type === 'str') {
        specs.push({ kind: 'import', spec: next.value });
        continue;
      }
      if (t.value === 'import' && next.type === 'punct' && next.value === '(') {
        const spec = literalArgument(tokens, i + 2);
        if (spec !== null) specs.push({ kind: 'import', spec });
        continue;
      }
      let j = i + 1;
      while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === ';')) {
        if (tokens[j].type === 'id' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'str') {
          specs.push({ kind: 'import', spec: tokens[j + 1].value });
          break;
        }
        if (j > i + 1 && tokens[j].type === 'id' && (tokens[j].value === 'import' || tokens[j].value === 'export')) {
          break;
        }
        j += 1;
      }
    } else if (t.value === 'require' && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
      const spec = literalArgument(tokens, i + 2);
      if (spec !== null) specs.push({ kind: 'require', spec });
    }
  }
  if (SPECIFIER_LRU.size >= 128) SPECIFIER_LRU.delete(SPECIFIER_LRU.keys().next().value);
  SPECIFIER_LRU.set(s, specs);
  return specs;
}

const VIOLATIONS_LRU = new Map();

export function detectPackImportViolations(absFile, content, packsRoot, ownPackId = null) {
  const s = String(content || '');
  const vKey = `${absFile}\0${packsRoot}\0${ownPackId ?? ''}`;
  const vHit = VIOLATIONS_LRU.get(vKey);
  if (vHit && vHit.content === s) {
    VIOLATIONS_LRU.delete(vKey);
    VIOLATIONS_LRU.set(vKey, vHit);
    return vHit.hits.slice();
  }
  const hits = [];
  const srcRoot = path.dirname(packsRoot);
  const kernelRoot = path.join(srcRoot, 'kernel');
  const specs = extractImportSpecifiers(s);
  for (const { spec: rawSpec } of specs) {
    const spec = String(rawSpec || '').trim();
    if (!spec) continue;
    if (!spec.startsWith('.')) {
      // Zero external runtime deps inside packs: allow only Node built-ins (`node:*`)
      if (ownPackId !== null && !spec.startsWith('node:')) {
        hits.push(`external-dep:${spec}`);
      }
      continue;
    }
    const resolved = path.resolve(path.dirname(absFile), spec);
    const relToPacks = path.relative(packsRoot, resolved).replaceAll('\\', '/');
    const inPacks = !relToPacks.startsWith('..') && !path.isAbsolute(relToPacks);
    if (inPacks) {
      const targetPack = relToPacks.split('/')[0];
      if (!targetPack || targetPack.endsWith('.mjs')) continue;
      if (ownPackId === null || targetPack !== ownPackId) {
        hits.push(targetPack);
      }
      continue;
    }
    // Packs must only import within their own directory or src/kernel/* (never core src/*.mjs!)
    if (ownPackId !== null) {
      const relToKernel = path.relative(kernelRoot, resolved).replaceAll('\\', '/');
      const inKernel = !relToKernel.startsWith('..') && !path.isAbsolute(relToKernel);
      if (!inKernel) {
        const relToSrc = path.relative(srcRoot, resolved).replaceAll('\\', '/');
        hits.push(`core-boundary:${relToSrc}`);
      }
    }
  }
  if (VIOLATIONS_LRU.size >= 256) VIOLATIONS_LRU.delete(VIOLATIONS_LRU.keys().next().value);
  VIOLATIONS_LRU.set(vKey, { content: s, hits: hits.slice() });
  return hits;
}
