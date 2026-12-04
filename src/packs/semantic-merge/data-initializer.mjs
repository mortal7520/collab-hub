// Abstract evaluation of data-only JS initializers. Unsupported syntax is passed
// to the existing conservative merge analysis. The source is never executed.
import { Script } from 'node:vm';
const NAME = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
const TOKEN = /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*|0(?:[xX][\da-fA-F_]+|[bB][01_]+|[oO][0-7_]+)n?|\d[\d_]*n|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'|===|!==|&&|\|\||\?\?|\?\.|[!.,?:()[\]{};+\-]/uy;
const PRECEDENCE = new Map([['||',1], ['??',1], ['&&',2], ['===',3], ['!==',3]]);
const UNSUPPORTED = Symbol('unsupported');
const one = atom => new Set([atom]);
const scalar = key => one({ key });
const union = (left, right) => new Set([...left, ...right]);

// Each binding is analyzed once. The in-progress entry prevents recursive
// initializers from assuming a value before it can be proved.
export function dataInitializers(entities) {
  const cache = new Map();
  let depth = 0;
  function analyze(name) {
    if (!entities.has(name) || depth >= 128) return null;
    if (!cache.has(name)) {
      cache.set(name, null);
      depth++;
      try {
        cache.set(name, analyzeDataInitializer(entities.get(name), binding => {
          const code = entities.get(binding);
          return code && /^(?:export\s+)?const\s/.test(code) ? analyze(binding)?.values : null;
        }));
      } finally { depth--; }
    }
    return cache.get(name);
  }
  return analyze;
}

// In a closed sequence of constant-returning functions and their direct
// calls, no initializer can replace a callee or install an inherited getter.
// Keep other calls on the conservative path, including imported callees.
export function onlyConstantCalls(entities) {
  const functions = new Set(), callees = new Set();
  for (const [name, code] of entities) {
    const fn = /^(?:export\s+)?function\s+[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\s*\(\s*\)\s*\{\s*return\s+(-?\d+(?:\.\d+)?|true|false|null)\s*;?\s*\}\s*;?\s*$/u.exec(code);
    if (fn) { functions.add(name); continue; }
    const call = /^(?:export\s+)?const\s+[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\s*=\s*([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)\s*\(\s*\)\s*;?\s*$/u.exec(code);
    if (!call) return false;
    callees.add(call[1]);
  }
  return [...callees].every(name => functions.has(name));
}

export function decodeStringLiteral(t) {
  const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
  const body = t.slice(1, -1);
  let valid = true;
  const decoded = body.replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|([\s\S]))/g,
    (match, braced, unicode, hex, char, offset) => {
      const digits = braced ?? unicode ?? hex;
      if (digits !== undefined) {
        const point = parseInt(digits, 16);
        if (point <= 0x10ffff) return String.fromCodePoint(point);
        valid = false;
        return '';
      }
      if (!char || /[\n\r\u2028\u2029]/.test(char)) return '';
      if (char === 'u' || char === 'x' || /[1-9]/.test(char) ||
          (char === '0' && /\d/.test(body[offset + match.length] ?? ''))) valid = false;
      return escapes[char] ?? char;
    });
  return valid ? decoded : null;
}

// Let the native parser find the closing brace of a method. Its lazy body
// may contain arbitrary operators, nested blocks, templates or regexp braces.
function methodBodyEnd(code, start) {
  let end = start;
  for (let attempts = 0; attempts < 64; attempts++) {
    end = code.indexOf('}', end + 1);
    if (end < 0 || end - start > 65536) break;
    try {
      new Script('({ method() ' + code.slice(start, end + 1) + '\n})');
      return end + 1;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return null;
}

function analyzeDataInitializer(code, bindingValues) {
  const head = /^(?:export\s+)?(?:const|let|var)\s+[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*\s*=(?!=|>)/u.exec(code);
  if (!head) return null;
  const tokens = [];
  for (let offset = head[0].length; offset < code.length;) {
    if (code[offset] === '{' && tokens.at(-1) === ')') {
      const end = methodBodyEnd(code, offset);
      if (end === null) return null;
      tokens.push('{', '}');
      offset = end;
      continue;
    }
    TOKEN.lastIndex = offset;
    const hit = TOKEN.exec(code);
    if (!hit || tokens.length > 4096) return null;
    offset = TOKEN.lastIndex;
    if (!/^\s|^\/\//.test(hit[0]) && !hit[0].startsWith('/*')) tokens.push(hit[0]);
  }

  const refs = new Set(), bindings = new Set(), coercions = new Set();
  let inheritedRead = false;
  let pos = 0, depth = 0, budget = Math.max(128, tokens.length * 16);
  function take(token) {
    if (tokens[pos] !== token) return false;
    pos++;
    return true;
  }
  function need(token) { if (!take(token)) throw UNSUPPORTED; }
  function literal(token) {
    if (typeof token !== 'string') return undefined;
    if (/^['"]/.test(token)) return decodeStringLiteral(token) ?? undefined;
    if (/^(?:\d|\.\d)/.test(token)) return numeric(token);
    if (['true','false','null'].includes(token)) return token;
    return undefined;
  }
  function numeric(token, sign = '') {
    const raw = token.replaceAll('_', '');
    if (!raw.endsWith('n')) return String(sign === '-' ? -Number(raw) : Number(raw));
    try {
      const number = BigInt(raw.slice(0, -1));
      return String(sign === '-' ? -number : number);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      throw UNSUPPORTED;
    }
  }
  function keysOf(choices) {
    const keys = new Set();
    for (const atom of choices) {
      if (atom.name) coercions.add(atom.name);
      if (atom.fields || atom.method) throw UNSUPPORTED; // object to primitive can invoke user code
      keys.add(atom.key);
    }
    return keys;
  }
  function read(values, keys) {
    const result = new Set();
    const pending = [...values], expanded = new Set();
    while (pending.length) {
      const atom = pending.pop();
      if (--budget < 0) throw UNSUPPORTED;
      if (atom.name) {
        if (expanded.has(atom.name)) continue;
        expanded.add(atom.name);
        bindings.add(atom.name);
        const known = bindingValues(atom.name);
        if (known) {
          for (const choice of known) pending.push(choice);
          continue;
        }
        refs.add(atom.name);
        result.add(atom); // an opaque binding may return one of its reachable objects
      } else if (atom.fields) {
        for (const [key, contents] of atom.fields) {
          if (--budget < 0) throw UNSUPPORTED;
          if (key === undefined || keys.has(undefined) || keys.has(key)) {
            if ([...contents].some(choice => choice.accessor)) throw UNSUPPORTED;
            for (const v of contents) result.add(v);
          }
        }
        if (keys.has(undefined) || [...keys].some(key => !atom.own.has(key))) {
          inheritedRead = true;
          result.add({ key: undefined });
        }
      } else {
        // Boxed primitives also use the prototype chain for missing properties.
        inheritedRead = true;
        result.add({ key: undefined });
      }
    }
    return result;
  }
  // A named method defines an ordinary data property. Skip its parameters and
  // lazy body only when the lexer can recognize every token and delimiter.
  function skipGroup(open, close) {
    need(open);
    let nesting = 1;
    while (nesting && pos < tokens.length) {
      const token = tokens[pos++];
      if (token === open) nesting++;
      if (token === close) nesting--;
    }
    if (nesting) throw UNSUPPORTED;
  }
  function container(array) {
    const fields = new Map(), own = new Set(), close = array ? ']' : '}';
    let index = 0;
    while (!take(close)) {
      let keys, value;
      if (array) {
        keys = one(String(index++));
        value = expression();
      } else if (take('[')) {
        keys = keysOf(expression());
        need(']'); need(':');
        value = expression();
      } else {
        const token = tokens[pos++];
        const key = literal(token) ?? token;
        if (!NAME.test(token ?? '') && literal(token) === undefined) throw UNSUPPORTED;
        if (key === '__proto__') throw UNSUPPORTED;
        keys = one(key);
        if ((token === 'get' || token === 'set') && ![':', '(', ',', '}'].includes(tokens[pos])) {
          if (take('[')) {
            keys = keysOf(expression());
            need(']');
          } else {
            const property = tokens[pos++];
            if (!NAME.test(property ?? '') && literal(property) === undefined) throw UNSUPPORTED;
            keys = one(literal(property) ?? property);
          }
          skipGroup('(', ')');
          skipGroup('{', '}');
          value = one({ accessor:true });
        } else if (take(':')) value = expression();
        else if (tokens[pos] === '(') {
          skipGroup('(', ')');
          skipGroup('{', '}');
          value = one({ method: true });
        } else if (NAME.test(token) && [',','}'].includes(tokens[pos])) value = one({ name:token });
        else throw UNSUPPORTED; // accessor or spread
      }
      const definite = keys.size === 1;
      for (const key of keys) {
        if (definite && key !== undefined) own.add(key);
        fields.set(key, definite && key !== undefined ? value : union(fields.get(key) ?? [], value));
      }
      if (take(close)) break;
      need(',');
    }
    return one({ fields, own });
  }
  function primary() {
    let value;
    if (tokens[pos] === '-' || tokens[pos] === '+') {
      const sign = tokens[pos++], token = tokens[pos++];
      if (!/^(?:\d|\.\d)/.test(token ?? '') || (sign === '+' && token.endsWith('n'))) throw UNSUPPORTED;
      value = scalar(numeric(token, sign));
    } else if (take('(')) { value = expression(); need(')'); }
    else if (take('{')) value = container(false);
    else if (take('[')) value = container(true);
    else {
      const token = tokens[pos++], key = literal(token);
      if (key !== undefined) value = scalar(key);
      else if (NAME.test(token ?? '')) value = one({ name:token });
      else throw UNSUPPORTED;
    }
    for (;;) {
      const member = take('.') || take('?.');
      if (take('[')) { const key = expression(); need(']'); value = read(value, keysOf(key)); }
      else if (member && NAME.test(tokens[pos] ?? '')) value = read(value, one(tokens[pos++]));
      else if (member) throw UNSUPPORTED;
      else break;
    }
    return value;
  }
  function binary(minimum) {
    let negated = false;
    while (take('!')) negated = true;
    let value = primary();
    if (negated) value = scalar(undefined);
    while ((PRECEDENCE.get(tokens[pos]) ?? 0) >= minimum) {
      const op = tokens[pos++], right = binary(PRECEDENCE.get(op) + 1);
      value = op === '===' || op === '!==' ? scalar(undefined) : union(value, right);
    }
    return value;
  }
  function expression() {
    if (++depth > 128) throw UNSUPPORTED;
    let value = binary(1);
    if (take('?')) {
      // The predicate is evaluated for effects. Only the selected alternatives
      // can become the receiver (or the coerced key) of a subsequent read.
      const yes = expression(); need(':');
      value = union(yes,expression());
    }
    depth--;
    return value;
  }
  try {
    const values = expression();
    take(';');
    return pos === tokens.length ? { refs, bindings, coercions, values, inheritedRead, uncertain:false } : null;
  } catch (err) {
    if (err !== UNSUPPORTED) throw err;
    return null;
  }
}
