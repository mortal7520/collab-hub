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

function tokenizeJsForImports(src) {
  const s = String(src || '');
  const tokens = [], parenStack = [];
  let i = 0;
  const canStartRegex = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev || prev.type === 'ctrl_rparen') return true;
    if (prev.type === 'id') return REGEX_PRECEDING_KW.has(prev.value);
    if (prev.type === 'punct') return !')]}'.includes(prev.value);
    return false;
  };
  const scanRange = (stopOnBrace) => {
    let braceDepth = 0;
    while (i < s.length) {
      const ch = s[i];
      if (stopOnBrace && ch === '}' && braceDepth === 0) { i += 1; return; }
      if (/\s/.test(ch)) { i += 1; continue; }
      if (ch === '/' && s[i + 1] === '/') { while (i < s.length && !LINE_END.test(s[i])) i += 1; continue; }
      if (ch === '/' && s[i + 1] === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1; i += 2; continue; }
      if (ch === '/' && canStartRegex()) {
        i += 1;
        let inClass = false;
        while (i < s.length && !LINE_END.test(s[i])) {
          if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
          if (s[i] === '[') inClass = true; else if (s[i] === ']') inClass = false; else if (s[i] === '/' && !inClass) { i += 1; break; }
          i += 1;
        }
        while (i < s.length && /[a-z]/i.test(s[i])) i += 1;
        tokens.push({ type: 're', value: '' }); continue;
      }
      if (ch === '\'' || ch === '"') {
        const quote = ch; let val = ''; i += 1;
        while (i < s.length && s[i] !== quote) {
          if (s[i] === '\\' && i + 1 < s.length) {
            const [value, next] = readEscape(s, i); val += value; i = next;
          } else { val += s[i]; i += 1; }
        }
        i += 1; tokens.push({ type: 'str', value: val }); continue;
      }
      if (ch === '`') {
        let val = '', hasExpr = false; i += 1;
        while (i < s.length && s[i] !== '`') {
          if (s[i] === '\\' && i + 1 < s.length) {
            const [value, next] = readEscape(s, i); val += value; i = next; continue;
          }
          if (s[i] === '$' && s[i + 1] === '{') { hasExpr = true; i += 2; scanRange(true); continue; }
          val += s[i]; i += 1;
        }
        i += 1; tokens.push({ type: hasExpr ? 'tpl' : 'str', value: val }); continue;
      }
      if (/[0-9]/.test(ch)) {
        let end = i + 1;
        while (end < s.length && /[0-9a-zA-Z_.]/.test(s[end])) end += 1;
        tokens.push({ type: 'num', value: s.slice(i, end) }); i = end; continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < s.length && /[A-Za-z0-9_$]/.test(s[end])) end += 1;
        tokens.push({ type: 'id', value: s.slice(i, end) }); i = end; continue;
      }
      if (ch === '(') {
        const prev = tokens[tokens.length - 1];
        parenStack.push(Boolean(prev?.type === 'id' && CTRL_PAREN_KW.has(prev.value)));
        tokens.push({ type: 'punct', value: '(' }); i += 1; continue;
      }
      if (ch === ')') {
        tokens.push({ type: parenStack.pop() === true ? 'ctrl_rparen' : 'punct', value: ')' }); i += 1; continue;
      }
      if (stopOnBrace) { if (ch === '{') braceDepth += 1; else if (ch === '}') braceDepth -= 1; }
      const punct = s.startsWith('...', i) ? '...' : ch;
      tokens.push({ type: 'punct', value: punct }); i += punct.length;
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

function extractImportSpecifiers(content) {
  const tokens = tokenizeJsForImports(content);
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
  return specs;
}

export function detectPackImportViolations(absFile, content, packsRoot, ownPackId = null) {
  const hits = [];
  const srcRoot = path.dirname(packsRoot);
  const kernelRoot = path.join(srcRoot, 'kernel');
  const specs = extractImportSpecifiers(content);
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
  return hits;
}
