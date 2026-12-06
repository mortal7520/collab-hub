import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let babelParser = null;
function getBabelParser() {
  if (!babelParser) babelParser = require('../../vendor/babel-parser/parser.cjs');
  return babelParser;
}

export function parseTypedModule(source, plugins) {
  const parsed = getBabelParser().parse(source, { sourceType: 'module', plugins, errorRecovery: true });
  // In TS experimental-decorator mode this form is valid and Babel preserves
  // the parameter decorators in its recovered AST, including exact offsets.
  const typescript = plugins.some(plugin => (Array.isArray(plugin) ? plugin[0] : plugin) === 'typescript');
  const error = parsed.errors.find(issue => !typescript || issue.reasonCode !== 'UnsupportedParameterDecorator');
  if (error) throw error;
  return parsed.program;
}

const ESTREE_OPTIONS = { sourceType: 'module', plugins: ['estree'], tokens: true };
const LEX_CODE_RE = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[A-Za-z_$\\][\w$\\]*|[0-9][\w.]*|\.\.\.|=>|\+\+|--|&&|\|\||\?\?|\?\.|[^\s]/y;
const LEX_TPL_RE = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))+|`|\$\{|\\/y;
const LEX_REGEX_RE = /\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/iy;
const LEX_PREFIX_WORD = /^(?:return|case|throw|in|of|typeof|void|delete|new|else|do|yield|await)$/;

// Fallback streaming lexer for non-JS or malformed fragments (replaces Acorn tokenizer).
function* fallbackLexTokens(source) {
  const stack = [];
  let inTemplate = false, canRegex = true, pos = 0;
  while (pos < source.length) {
    const re = inTemplate ? LEX_TPL_RE : LEX_CODE_RE;
    re.lastIndex = pos;
    const m = re.exec(source);
    if (!m) break;
    let raw = m[0], start = pos, end = pos + raw.length;
    if (!inTemplate && raw === '/' && canRegex) {
      LEX_REGEX_RE.lastIndex = pos;
      const rm = LEX_REGEX_RE.exec(source);
      if (rm) {
        raw = rm[0];
        end = pos + raw.length;
        pos = end;
        canRegex = false;
        yield { start, end, value: raw, type: { label: 'regexp' } };
        continue;
      }
    }
    pos = end;
    if (inTemplate) {
      if (raw === '`') { inTemplate = false; canRegex = false; yield { start, end, value: '`', type: { label: '`' } }; }
      else if (raw === '${') { stack.push('tpl'); inTemplate = false; canRegex = true; yield { start, end, value: '${', type: { label: '${' } }; }
      else { yield { start, end, value: raw, type: { label: 'template' } }; }
      continue;
    }
    if (/^\s|^\/\/|^\/\*/.test(raw)) continue;
    if (raw === '`') { inTemplate = true; yield { start, end, value: '`', type: { label: '`' } }; continue; }
    if (raw[0] === '"' || raw[0] === "'") { canRegex = false; yield { start, end, value: raw.slice(1, -1), type: { label: 'string' } }; continue; }
    if (raw === '{') stack.push('{');
    else if (raw === '}' && stack.at(-1) === 'tpl') { stack.pop(); inTemplate = true; yield { start, end, value: '}', type: { label: '}' } }; continue; }
    else if (raw === '}' && stack.length) stack.pop();
    const isName = /^[A-Za-z_$\\]/.test(raw);
    canRegex = LEX_PREFIX_WORD.test(raw) || (!isName && !/^(?:\+\+|--|[)\]}]|[0-9])/.test(raw));
    yield { start, end, value: raw, type: { label: isName ? 'name' : raw } };
  }
}

let active;

// All consumers run synchronously. Nested merges get their own bounded cache;
// the source, tokens and AST are released together even when parsing throws.
const GLOBAL_SYNTAX_LRU = new Map();

export function withModuleSyntax(operation) {
  const previous = active;
  active = { entries: new Map(), budget: 16 * 1024 * 1024 };
  try {
    return operation();
  } finally {
    active = previous;
  }
}

function syntax(source) {
  const cached = active?.entries.get(source) || GLOBAL_SYNTAX_LRU.get(source);
  if (cached) return cached;
  const parsed = getBabelParser().parse(source, ESTREE_OPTIONS);
  const rawTokens = parsed.tokens || [];
  const tokens = rawTokens.filter((t) => t && typeof t.type === 'object' && t.type.label !== 'eof');
  const result = { tree: parsed.program, tokens };
  const weight = source.length * 2 + tokens.length * 192 + 128;
  if (active && weight <= active.budget) {
    active.entries.set(source, result);
    active.budget -= weight;
  }
  if (source.length <= 131072) {
    if (GLOBAL_SYNTAX_LRU.size >= 128) GLOBAL_SYNTAX_LRU.delete(GLOBAL_SYNTAX_LRU.keys().next().value);
    GLOBAL_SYNTAX_LRU.set(source, result);
  }
  return result;
}

export function parseModule(source) {
  return syntax(source).tree;
}

export function moduleTokens(source) {
  try {
    return syntax(source).tokens;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return fallbackLexTokens(source);
  }
}
