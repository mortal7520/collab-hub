import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROD_DIRS = ['bin', 'core', 'drivers', 'adapters', 'surface', 'scripts'];
const SOFT_WARN_FILE_LOC = 450;
const FORBIDDEN_DIRS = ['web', 'public/dist', 'src/packs', 'src/kernel'];
const LOWER_LAYERS = new Set(['core', 'drivers', 'adapters']);
const UPPER_LAYERS = new Set(['surface', 'bin']);
const FORBIDDEN_PATTERNS = [
  { name: 'shell:true', re: /\bshell\s*:\s*true\b/ },
  { name: 'personal_user_path', re: /[A-Za-z]:\\Users\\(?!Public|Default)[A-Za-z0-9._-]+\\|\/Users\/(?!Shared)[A-Za-z0-9._-]+\//i },
  { name: 'private_tailnet_ip', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
];

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'await', 'yield', 'else', 'do', 'export', 'default',
]);
const OBJECT_EXPR_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete', 'in', 'instanceof', 'default', 'case',
]);
const ASI_RESTRICTED_EXPR_KEYWORDS = new Set(['return', 'yield']);
const ASI_REGEX_KEYWORDS = new Set(['break', 'continue', 'debugger']);
const OBJECT_EXPR_PUNCTS = new Set([
  '=', '(', '[', ',', ':', '?', '??', '??=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>', '${',
]);
const COND_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const FOR_OF_DISALLOWED_PREV_KEYWORDS = new Set([
  'let', 'const', 'var', 'typeof', 'void', 'delete', 'new', 'in', 'instanceof',
  'await', 'yield', 'return', 'throw', 'case', 'else', 'do', 'export', 'default',
]);
const ID_START_RE = /[\p{ID_Start}$_]/u;
const ID_CONT_RE = /[\p{ID_Continue}$\u200C\u200D]/u;

function isLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isIdentStartAt(src, pos) {
  if (pos >= src.length) return false;
  if (src[pos] === '\\' && src[pos + 1] === 'u') return true;
  const cp = src.codePointAt(pos);
  return ID_START_RE.test(String.fromCodePoint(cp));
}

function scanIdentifier(src, startIdx) {
  const n = src.length;
  let i = startIdx;
  let word = '';
  while (i < n) {
    if (src[i] === '\\' && src[i + 1] === 'u') {
      const dec = decodeJsEscape(src, i + 1);
      word += dec.text;
      i = dec.next;
      continue;
    }
    const cp = src.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const step = cp > 0xffff ? 2 : 1;
    if (i === startIdx ? !ID_START_RE.test(ch) : !ID_CONT_RE.test(ch)) break;
    word += ch;
    i += step;
  }
  return { word, next: i };
}

function decodeJsEscape(src, pos) {
  const c = src[pos];
  if (c === '\r') return { text: '', next: src[pos + 1] === '\n' ? pos + 2 : pos + 1 };
  if (c === '\n' || c === '\u2028' || c === '\u2029') return { text: '', next: pos + 1 };
  if (c === 'n') return { text: '\n', next: pos + 1 };
  if (c === 'r') return { text: '\r', next: pos + 1 };
  if (c === 't') return { text: '\t', next: pos + 1 };
  if (c === 'b') return { text: '\b', next: pos + 1 };
  if (c === 'f') return { text: '\f', next: pos + 1 };
  if (c === 'v') return { text: '\v', next: pos + 1 };
  if (c === '0') return { text: '\0', next: pos + 1 };
  if (c === 'x' && /^[0-9a-fA-F]{2}/.test(src.slice(pos + 1, pos + 3))) {
    return { text: String.fromCharCode(parseInt(src.slice(pos + 1, pos + 3), 16)), next: pos + 3 };
  }
  if (c === 'u') {
    if (src[pos + 1] === '{') {
      const end = src.indexOf('}', pos + 2);
      if (end > pos + 2 && /^[0-9a-fA-F]+$/.test(src.slice(pos + 2, end))) {
        const cp = parseInt(src.slice(pos + 2, end), 16);
        if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), next: end + 1 };
      }
    } else if (/^[0-9a-fA-F]{4}/.test(src.slice(pos + 1, pos + 5))) {
      return { text: String.fromCharCode(parseInt(src.slice(pos + 1, pos + 5), 16)), next: pos + 5 };
    }
  }
  return { text: c ?? '', next: pos + 1 };
}

const VALID_REGEX_FLAGS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y']);
const STMT_BOUNDARY_KEYWORDS = new Set(['else', 'do', 'try', 'finally', 'export']);

function isStatementStart(tokens, idx) {
  if (idx < 0) return true;
  const prev = tokens[idx];
  if (prev.type === 'ident') return !prev.isPropName && STMT_BOUNDARY_KEYWORDS.has(prev.value);
  if (prev.type === 'punct') {
    if (prev.value === ';') return true;
    if (prev.value === '{' && !prev.objOpen) return true;
    if (prev.value === '}' && !prev.exprClose) return true;
    if (prev.value === ')' && prev.condClose) return true;
    if (prev.value === ':' && prev.isCaseOrLabel) return true;
  }
  return false;
}

function isObjectExprOpen(tokens, nextHasNewline = false) {
  if (!tokens.length) return false;
  const prev = tokens[tokens.length - 1];
  if (prev.type === 'ident') {
    if (prev.isPropName) return false;
    if (prev.isForOf) return true;
    if (nextHasNewline && ASI_RESTRICTED_EXPR_KEYWORDS.has(prev.value)) return false;
    return OBJECT_EXPR_KEYWORDS.has(prev.value) || prev.value === 'const' || prev.value === 'let' || prev.value === 'var';
  }
  if (prev.type === 'punct') {
    if (prev.value === ':' && prev.isCaseOrLabel) return false;
    return OBJECT_EXPR_PUNCTS.has(prev.value);
  }
  return false;
}

function isExprKeywordPosition(tokens, nextHasNewline = false) {
  let idx = tokens.length - 1;
  let effectiveNewline = nextHasNewline;
  if (!nextHasNewline && idx >= 0 && tokens[idx].type === 'ident' && !tokens[idx].isPropName && tokens[idx].value === 'async') {
    effectiveNewline = Boolean(tokens[idx].lineBreakBefore);
    idx -= 1;
  }
  if (idx < 0) return false;
  const prev = tokens[idx];
  if (prev.type === 'ident' && !prev.isPropName && prev.value === 'default' && idx > 0 && tokens[idx - 1].type === 'ident' && !tokens[idx - 1].isPropName && tokens[idx - 1].value === 'export') {
    return false;
  }
  if (prev.type === 'ident') {
    if (prev.isPropName) return false;
    if (prev.isForOf) return true;
    if (effectiveNewline && ASI_RESTRICTED_EXPR_KEYWORDS.has(prev.value)) return false;
    return OBJECT_EXPR_KEYWORDS.has(prev.value);
  }
  if (prev.type === 'punct') {
    if (prev.value === ':' && prev.isCaseOrLabel) return false;
    return OBJECT_EXPR_PUNCTS.has(prev.value) || prev.value === '=>';
  }
  return false;
}

function canStartRegex(tokens, nextHasNewline = false) {
  if (!tokens.length) return true;
  const prev = tokens[tokens.length - 1];
  if (prev.type === 'ident') {
    if (prev.isPropName) return false;
    if (prev.isForOf || REGEX_PRECEDING_KEYWORDS.has(prev.value)) return true;
    if (nextHasNewline) {
      if (ASI_REGEX_KEYWORDS.has(prev.value)) return true;
      const prev2 = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
      if (!prev.lineBreakBefore && prev2 && prev2.type === 'ident' && !prev2.isPropName && (prev2.value === 'break' || prev2.value === 'continue')) {
        return true;
      }
    }
    return false;
  }
  if (prev.type === 'string' && prev.isModuleSpec && nextHasNewline) return true;
  if (prev.type === 'number' || prev.type === 'string' || prev.type === 'regex' || prev.type === 'template_static' || prev.type === 'template_tail') {
    return false;
  }
  if (prev.type === 'punct') {
    if (prev.value === ')' && prev.condClose) return true;
    if (prev.value === '}' && prev.exprClose) return false;
    if (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--') return false;
    return true;
  }
  return true;
}

function skipWhitespaceAndComments(src, startIdx) {
  const n = src.length;
  let i = startIdx;
  let sawNewline = false;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (isLineTerminator(ch) || /\s/.test(ch)) {
      if (isLineTerminator(ch)) sawNewline = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && !isLineTerminator(src[i])) i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (isLineTerminator(src[i])) sawNewline = true;
        i += 1;
      }
      i += 2;
      continue;
    }
    break;
  }
  return { next: i, sawNewline };
}

const RADIX_DIGIT_RE = { x: /[0-9a-fA-F_]/, b: /[01_]/, o: /[0-7_]/ };

function scanNumericLiteral(src, startIdx) {
  const n = src.length;
  let i = startIdx;
  const radixRe = src[i] === '0' && i + 1 < n ? RADIX_DIGIT_RE[src[i + 1].toLowerCase()] : null;
  if (radixRe) {
    i += 2;
    while (i < n && radixRe.test(src[i])) i += 1;
    if (src[i] === 'n') i += 1;
    return { value: src.slice(startIdx, i), next: i };
  }
  let hasDot = false;
  if (src[i] === '.') {
    hasDot = true;
    i += 1;
    while (i < n && /[0-9_]/.test(src[i])) i += 1;
  } else {
    while (i < n && /[0-9_]/.test(src[i])) i += 1;
    if (src[i] === '.') {
      hasDot = true;
      i += 1;
      while (i < n && /[0-9_]/.test(src[i])) i += 1;
    }
  }
  if ((src[i] === 'e' || src[i] === 'E') && i + 1 < n) {
    let j = i + 1;
    if (src[j] === '+' || src[j] === '-') j += 1;
    if (j < n && /[0-9]/.test(src[j])) {
      i = j;
      while (i < n && /[0-9_]/.test(src[i])) i += 1;
      return { value: src.slice(startIdx, i), next: i };
    }
  }
  if (!hasDot && src[i] === 'n') i += 1;
  return { value: src.slice(startIdx, i), next: i };
}

function peekNextWord(src, pos) {
  const { next } = skipWhitespaceAndComments(src, pos);
  if (!isIdentStartAt(src, next)) return '';
  return scanIdentifier(src, next).word;
}

function peekNextCodeChar(src, pos) {
  const { next } = skipWhitespaceAndComments(src, pos);
  return src[next] || '';
}

function tryScanRegex(src, startIdx) {
  const n = src.length;
  let i = startIdx + 1;
  let inClass = false;
  let closed = false;
  while (i < n && !isLineTerminator(src[i])) {
    if (src[i] === '\\' && i + 1 < n) { i += 2; continue; }
    if (src[i] === '[') { inClass = true; i += 1; continue; }
    if (src[i] === ']' && inClass) { inClass = false; i += 1; continue; }
    if (src[i] === '/' && !inClass) { i += 1; closed = true; break; }
    i += 1;
  }
  if (!closed) return null;
  const flagStart = i;
  while (i < n) {
    const cp = src.codePointAt(i);
    if (!ID_CONT_RE.test(String.fromCodePoint(cp))) break;
    i += cp > 0xffff ? 2 : 1;
  }
  const flags = src.slice(flagStart, i);
  const seenFlags = new Set();
  for (const f of flags) {
    if (!VALID_REGEX_FLAGS.has(f) || seenFlags.has(f)) return null;
    seenFlags.add(f);
  }
  return { next: i, value: src.slice(startIdx, i) };
}

function scanTemplateSegment(src, startIdx, isHead) {
  let i = startIdx;
  const n = src.length;
  let val = '';
  while (i < n) {
    if (src[i] === '`') {
      return { next: i + 1, hasExpr: false, token: { type: isHead ? 'template_static' : 'template_tail', value: val } };
    }
    if (src[i] === '\\' && i + 1 < n) {
      const dec = decodeJsEscape(src, i + 1);
      val += dec.text;
      i = dec.next;
    } else if (src[i] === '$' && src[i + 1] === '{') {
      return { next: i + 2, hasExpr: true, token: { type: isHead ? 'template_head' : 'template_mid', value: val } };
    } else {
      val += src[i];
      i += 1;
    }
  }
  return { next: i, hasExpr: false, token: { type: isHead ? 'template_static' : 'template_tail', value: val } };
}

function tokenizeJs(src) {
  const tokens = [];
  const templateStack = [];
  const parenStack = [];
  const braceStack = [];
  const pendingBodyStack = [];
  const caseStack = [];
  const ternaryCounts = [0];
  let bracketDepth = 0;
  let sawLineTerminator = false;
  const pushToken = (tok) => {
    tokens.push(sawLineTerminator ? { ...tok, lineBreakBefore: true } : tok);
    sawLineTerminator = false;
  };
  const consumeTemplate = (startPos, isHead) => {
    const seg = scanTemplateSegment(src, startPos, isHead);
    pushToken(seg.token);
    if (seg.hasExpr) {
      pushToken({ type: 'punct', value: '${' });
      templateStack.push({ braceDepth: 0 });
      ternaryCounts.push(0);
    }
    return seg.next;
  };
  const popBraceToken = () => {
    const exprClose = braceStack.length ? braceStack.pop().isExpr : false;
    if (ternaryCounts.length > 1) ternaryCounts.pop();
    while (caseStack.length > 0 && caseStack[caseStack.length - 1].braceDepth > braceStack.length) caseStack.pop();
    pushToken({ type: 'punct', value: '}', exprClose });
  };
  let i = 0;
  const n = src.length;
  while (i < n) {
    const skipped = skipWhitespaceAndComments(src, i);
    if (skipped.sawNewline) sawLineTerminator = true;
    if (skipped.next !== i) { i = skipped.next; continue; }
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && canStartRegex(tokens, sawLineTerminator)) {
      const rx = tryScanRegex(src, i);
      if (rx) {
        pushToken({ type: 'regex', value: rx.value });
        i = rx.next;
        continue;
      }
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      i += 1;
      let val = '';
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) {
          const dec = decodeJsEscape(src, i + 1);
          val += dec.text;
          i = dec.next;
        } else {
          val += src[i];
          i += 1;
        }
      }
      i += 1;
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const isModuleSpec = Boolean(
        prev && prev.type === 'ident' && !prev.isPropName && (
          prev.value === 'import'
          || (prev.value === 'from' && prev2 && (prev2.type === 'ident' || (prev2.type === 'punct' && (prev2.value === '}' || prev2.value === '*'))))
        ),
      );
      pushToken({ type: 'string', value: val, ...(isModuleSpec ? { isModuleSpec: true } : {}) });
      continue;
    }
    if (ch === '`') {
      i = consumeTemplate(i + 1, true);
      continue;
    }
    if (ch === '{') {
      if (templateStack.length > 0) templateStack[templateStack.length - 1].braceDepth += 1;
      let isExpr = false;
      let objOpen = false;
      let isClass = false;
      if (pendingBodyStack.length > 0 && pendingBodyStack[pendingBodyStack.length - 1].parenDepth === parenStack.length) {
        const pb = pendingBodyStack.pop();
        isExpr = pb.isExpr;
        isClass = pb.isClass;
      } else {
        objOpen = isObjectExprOpen(tokens, sawLineTerminator);
        isExpr = objOpen;
      }
      braceStack.push({ isExpr, isObj: objOpen, isClass });
      ternaryCounts.push(0);
      pushToken({ type: 'punct', value: '{', objOpen });
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateStack.length > 0) {
        const top = templateStack[templateStack.length - 1];
        if (top.braceDepth > 0) {
          top.braceDepth -= 1;
          popBraceToken();
          i += 1;
        } else {
          templateStack.pop();
          if (ternaryCounts.length > 1) ternaryCounts.pop();
          pushToken({ type: 'punct', value: '}' });
          i = consumeTemplate(i + 1, false);
        }
        continue;
      }
      popBraceToken();
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(next || ''))) {
      const num = scanNumericLiteral(src, i);
      i = num.next;
      pushToken({ type: 'number', value: num.value });
      continue;
    }
    if (ch === '#' && isIdentStartAt(src, i + 1)) {
      const id = scanIdentifier(src, i + 1);
      i = id.next;
      pushToken({ type: 'ident', value: `#${id.word}`, isPropName: true });
      continue;
    }
    if (isIdentStartAt(src, i)) {
      const id = scanIdentifier(src, i);
      const word = id.word;
      i = id.next;
      const prev = tokens[tokens.length - 1];
      const isPropName = Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
      const topBrace = braceStack.length > 0 ? braceStack[braceStack.length - 1] : null;
      const inObj = Boolean(topBrace?.isObj);
      const inClass = Boolean(topBrace?.isClass);
      const isObjPropKey = inObj && Boolean(prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ','));
      const exprKwPos = isExprKeywordPosition(tokens, sawLineTerminator);
      if (!isPropName && !isObjPropKey && (!inClass || exprKwPos) && (word === 'function' || word === 'class')) {
        pendingBodyStack.push({ isExpr: exprKwPos, isClass: word === 'class', parenDepth: parenStack.length });
      } else if (!isPropName && !inObj && !inClass && (word === 'case' || word === 'default')) {
        const isExportOrImportKw = prev && prev.type === 'ident' && !prev.isPropName && (prev.value === 'export' || prev.value === 'as' || prev.value === 'import');
        if (!isExportOrImportKw && (word === 'case' || peekNextCodeChar(src, i) === ':')) {
          caseStack.push({ braceDepth: braceStack.length, parenDepth: parenStack.length, bracketDepth });
        }
      }
      const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
      const inForTopLevel = Boolean(
        topParen?.isFor && !topParen.seenSemicolon && !topParen.seenOf
        && topParen.braceDepth === braceStack.length && topParen.bracketDepth === bracketDepth,
      );
      const prev2 = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const prev3 = tokens.length > 2 ? tokens[tokens.length - 3] : null;
      const isAwaitUsingDecl = Boolean(
        prev && prev.type === 'ident' && !prev.isPropName && prev.value === 'using'
        && prev2 && prev2.type === 'ident' && !prev2.isPropName && prev2.value === 'await'
        && prev3 && prev3.type === 'punct' && prev3.value === '(',
      );
      const isUsingBindingDecl = Boolean(
        prev && prev.type === 'ident' && !prev.isPropName && prev.value === 'using'
        && prev2 && prev2.type === 'punct' && prev2.value === '('
        && peekNextWord(src, i) === 'of',
      );
      const isForOf = word === 'of' && !isPropName && inForTopLevel && !isAwaitUsingDecl && !isUsingBindingDecl && Boolean(
        prev && (
          (prev.type === 'ident' && (prev.isPropName || !FOR_OF_DISALLOWED_PREV_KEYWORDS.has(prev.value)))
          || (prev.type === 'punct' && (prev.value === ']' || prev.value === '}' || prev.value === ')'))
        ),
      );
      if (isForOf) topParen.seenOf = true;
      pushToken({ type: 'ident', value: word, isPropName, ...(isForOf ? { isForOf: true } : {}) });
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-') || (ch === '=' && next === '>')) {
      pushToken({ type: 'punct', value: ch + next });
      i += 2;
      continue;
    }
    if (ch === '?' && next === '?' && src[i + 2] === '=') {
      pushToken({ type: 'punct', value: '??=' });
      i += 3;
      continue;
    }
    if (ch === '?' && next === '?') {
      pushToken({ type: 'punct', value: '??' });
      i += 2;
      continue;
    }
    if (ch === '?' && next === '.' && !/[0-9]/.test(src[i + 2] || '')) {
      pushToken({ type: 'punct', value: '?.' });
      i += 2;
      continue;
    }
    if (ch === '?') {
      ternaryCounts[ternaryCounts.length - 1] += 1;
      pushToken({ type: 'punct', value: '?' });
      i += 1;
      continue;
    }
    if (ch === ':') {
      let isCaseOrLabel = false;
      if (ternaryCounts[ternaryCounts.length - 1] > 0) {
        ternaryCounts[ternaryCounts.length - 1] -= 1;
      } else {
        const topCase = caseStack.length > 0 ? caseStack[caseStack.length - 1] : null;
        if (topCase && topCase.braceDepth === braceStack.length && topCase.parenDepth === parenStack.length && topCase.bracketDepth === bracketDepth) {
          isCaseOrLabel = true;
          caseStack.pop();
        } else {
          const inObj = braceStack.length > 0 && braceStack[braceStack.length - 1].isObj;
          const prev = tokens[tokens.length - 1];
          if (!inObj && prev && prev.type === 'ident' && !prev.isPropName && (isStatementStart(tokens, tokens.length - 2) || prev.lineBreakBefore)) {
            isCaseOrLabel = true;
          }
        }
      }
      pushToken({ type: 'punct', value: ':', isCaseOrLabel });
      i += 1;
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const isForAwait = Boolean(
        prev && prev.type === 'ident' && !prev.isPropName && prev.value === 'await'
        && prev2 && prev2.type === 'ident' && !prev2.isPropName && prev2.value === 'for',
      );
      const isCond = isForAwait || Boolean(prev && prev.type === 'ident' && !prev.isPropName && COND_PAREN_KEYWORDS.has(prev.value));
      const isFor = isForAwait || Boolean(prev && prev.type === 'ident' && !prev.isPropName && prev.value === 'for');
      parenStack.push({ isCond, isFor, braceDepth: braceStack.length, bracketDepth, seenSemicolon: false, seenOf: false });
      ternaryCounts.push(0);
      pushToken({ type: 'punct', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ';') {
      const topParen = parenStack.length > 0 ? parenStack[parenStack.length - 1] : null;
      if (topParen?.isFor && topParen.braceDepth === braceStack.length && topParen.bracketDepth === bracketDepth) {
        topParen.seenSemicolon = true;
      }
      pushToken({ type: 'punct', value: ';' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      const condClose = parenStack.length ? parenStack.pop().isCond : false;
      if (ternaryCounts.length > 1) ternaryCounts.pop();
      pushToken({ type: 'punct', value: ')', condClose });
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      ternaryCounts.push(0);
      pushToken({ type: 'punct', value: '[' });
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      if (ternaryCounts.length > 1) ternaryCounts.pop();
      pushToken({ type: 'punct', value: ']' });
      i += 1;
      continue;
    }
    pushToken({ type: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

export function findLayerBoundaryViolations(relPosix, sourceCode) {
  const sourceLayer = String(relPosix || '').split('/')[0];
  if (!LOWER_LAYERS.has(sourceLayer)) return [];
  const tokens = tokenizeJs(String(sourceCode || ''));
  const specs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (t.type === 'ident' && t.value === 'import' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      const t1 = tokens[i + 1];
      if (t1?.type === 'string') {
        specs.push(t1.value);
      } else if (t1?.type === 'punct' && t1.value === '(') {
        const arg = tokens[i + 2];
        if (arg && (arg.type === 'string' || arg.type === 'template_static')) specs.push(arg.value);
      }
    } else if (t.type === 'ident' && t.value === 'from' && tokens[i + 1]?.type === 'string') {
      const validFromPrev = prev && (prev.type === 'ident' || (prev.type === 'punct' && (prev.value === '}' || prev.value === '*')));
      if (validFromPrev) specs.push(tokens[i + 1].value);
    }
  }
  const found = [];
  const baseDir = path.posix.dirname(relPosix);
  for (const spec of specs) {
    if (!spec.startsWith('.')) continue;
    const resolved = path.posix.normalize(path.posix.join(baseDir, spec));
    const targetLayer = resolved.split('/')[0];
    if (UPPER_LAYERS.has(targetLayer)) {
      found.push(`Layer boundary violation in ${relPosix}: "${sourceLayer}/" must not import "${resolved}" (${targetLayer}/)`);
    }
  }
  return [...new Set(found)];
}

export function runBudgetCheck() {
  const violations = [];
  const warnings = [];
  const fileStats = [];
  let totalLoc = 0;

  for (const rel of FORBIDDEN_DIRS) {
    if (fs.existsSync(path.join(ROOT, rel))) violations.push(`Forbidden legacy directory exists: ${rel}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const depCount = Object.keys(pkg.dependencies || {}).length;
  if (depCount > 0) violations.push(`Runtime npm dependencies must be 0, found ${depCount}`);

  const toolsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools.json'), 'utf8'));
  const deny = [...new Set([...(toolsJson.license_denylist || []), 'COMMONS-CLAUSE'])];
  for (const t of toolsJson.tools || []) {
    if (deny.some((d) => String(t.license || '').toUpperCase().includes(d.toUpperCase()))) {
      violations.push(`Denied copyleft license in tools.json: ${t.name} (${t.license})`);
    }
  }

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js|html|css)$/.test(e.name)) {
        const rel = path.relative(ROOT, p).replaceAll('\\', '/');
        const raw = fs.readFileSync(p, 'utf8');
        const lines = raw.split(/\r?\n/).length;
        totalLoc += lines;
        fileStats.push({ file: rel, lines });
        if (lines > SOFT_WARN_FILE_LOC) warnings.push(`File above soft guideline (${SOFT_WARN_FILE_LOC} LOC): ${rel} (${lines})`);
        if (/\.m?js$/.test(e.name)) {
          violations.push(...findLayerBoundaryViolations(rel, raw));
        }
        if (rel !== 'scripts/check-budget.mjs') {
          for (const pat of FORBIDDEN_PATTERNS) {
            if (pat.re.test(raw)) violations.push(`Forbidden pattern (${pat.name}) in ${rel}`);
          }
        }
      }
    }
  }

  for (const d of PROD_DIRS) walk(path.join(ROOT, d));

  let testLoc = 0;
  if (fs.existsSync(path.join(ROOT, 'test'))) {
    for (const e of fs.readdirSync(path.join(ROOT, 'test'))) {
      if (e.endsWith('.mjs')) {
        const raw = fs.readFileSync(path.join(ROOT, 'test', e), 'utf8');
        testLoc += raw.split(/\r?\n/).length;
        for (const pat of FORBIDDEN_PATTERNS.slice(1)) {
          if (pat.re.test(raw)) violations.push(`Forbidden pattern (${pat.name}) in test/${e}`);
        }
      }
    }
  }

  fileStats.sort((a, b) => b.lines - a.lines);
  return {
    ok: violations.length === 0,
    total_prod_loc: totalLoc,
    soft_warn_file_loc: SOFT_WARN_FILE_LOC,
    test_loc: testLoc,
    file_count: fileStats.length,
    max_file: fileStats[0] || null,
    runtime_deps: depCount,
    warnings,
    violations,
    files: fileStats,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runBudgetCheck();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exit(1);
}
