/**
 * CollabHub v3.2 — Zero-Dependency TOON (Token-Oriented Object Notation) Encoder
 *
 * Adapted from `toon-format/toon` (MIT, commit ee454729acf1):
 * Compacts uniform arrays of objects into header-declared tabular rows (`key[N]{col1,col2}:`)
 * and removes repetitive braces/quotes to reduce LLM & MCP token consumption.
 */

const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const MAX_TOON_DEPTH = 16;

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isPrimitiveOrUndef(v) {
  if (v === undefined || v === null) return true;
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean';
}

function formatString(s, delimiter) {
  if (
    s.length === 0
    || s.trim() !== s
    || s.includes(delimiter)
    || /[:"\\\n\r\t]/.test(s)
    || s.startsWith('-')
    || s === 'true'
    || s === 'false'
    || s === 'null'
    || NUMERIC_LITERAL_RE.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

function formatPrimitive(v, delimiter) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  return formatString(String(v), delimiter);
}

function formatKey(key) {
  const s = String(key);
  if (s.length === 0 || /[\s:"\\\[\]{}\n\r\t,]/.test(s) || s.startsWith('-')) {
    return JSON.stringify(s);
  }
  return s;
}

function extractUniformKeys(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  if (!isPlainObject(arr[0])) return null;
  const keys = Object.keys(arr[0]);
  if (keys.length === 0) return null;
  const keySig = keys.join('\x00');
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (!isPlainObject(item)) return null;
    const itemKeys = Object.keys(item);
    if (itemKeys.length !== keys.length || itemKeys.join('\x00') !== keySig) return null;
    for (let j = 0; j < keys.length; j += 1) {
      if (!isPrimitiveOrUndef(item[keys[j]])) return null;
    }
  }
  return keys;
}

function encodeNode(value, lines, { indent, delimiter, depth, keyPrefix }) {
  const pad = ' '.repeat(depth * indent);
  if (depth > MAX_TOON_DEPTH) {
    lines.push(`${pad}${keyPrefix ? `${keyPrefix}: ` : ''}${JSON.stringify(value)}`);
    return;
  }

  if (isPrimitiveOrUndef(value)) {
    lines.push(`${pad}${keyPrefix ? `${keyPrefix}: ` : ''}${formatPrimitive(value, delimiter)}`);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}${keyPrefix}[0]:`);
      return;
    }
    if (value.every(isPrimitiveOrUndef)) {
      const joined = value.map((v) => formatPrimitive(v, delimiter)).join(delimiter);
      lines.push(`${pad}${keyPrefix}[${value.length}]: ${joined}`);
      return;
    }
    const uniformKeys = extractUniformKeys(value);
    if (uniformKeys) {
      const header = uniformKeys.map(formatKey).join(delimiter);
      lines.push(`${pad}${keyPrefix}[${value.length}]{${header}}:`);
      const rowPad = ' '.repeat((depth + 1) * indent);
      for (const row of value) {
        lines.push(`${rowPad}${uniformKeys.map((k) => formatPrimitive(row[k], delimiter)).join(delimiter)}`);
      }
      return;
    }

    lines.push(`${pad}${keyPrefix}[${value.length}]:`);
    const itemPad = ' '.repeat((depth + 1) * indent);
    for (const item of value) {
      if (isPrimitiveOrUndef(item)) {
        lines.push(`${itemPad}- ${formatPrimitive(item, delimiter)}`);
      } else if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          lines.push(`${itemPad}- {}`);
        } else {
          const [firstK, firstV] = entries[0];
          const firstKey = formatKey(firstK);
          if (isPrimitiveOrUndef(firstV)) {
            lines.push(`${itemPad}- ${firstKey}: ${formatPrimitive(firstV, delimiter)}`);
          } else {
            const subLines = [];
            encodeNode(firstV, subLines, { indent, delimiter, depth: depth + 2, keyPrefix: firstKey });
            const stripped = subLines[0].trimStart();
            lines.push(`${itemPad}- ${stripped}`);
            for (let s = 1; s < subLines.length; s += 1) lines.push(subLines[s]);
          }
          for (let e = 1; e < entries.length; e += 1) {
            encodeNode(entries[e][1], lines, { indent, delimiter, depth: depth + 2, keyPrefix: formatKey(entries[e][0]) });
          }
        }
      } else {
        const subLines = [];
        encodeNode(item, subLines, { indent, delimiter, depth: depth + 2, keyPrefix: '' });
        const firstLine = (subLines[0] || '').trimStart();
        lines.push(`${itemPad}- ${firstLine}`);
        for (let s = 1; s < subLines.length; s += 1) lines.push(subLines[s]);
      }
    }
    return;
  }

  const obj = value && typeof value === 'object' ? value : { value: String(value) };
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    lines.push(keyPrefix ? `${pad}${keyPrefix}: {}` : `${pad}{}`);
    return;
  }

  const childDepth = keyPrefix ? depth + 1 : depth;
  if (keyPrefix) {
    lines.push(`${pad}${keyPrefix}:`);
  }
  for (const [k, v] of entries) {
    encodeNode(v, lines, { indent, delimiter, depth: childDepth, keyPrefix: formatKey(k) });
  }
}

export function encodeToon(value, { indent = 2, delimiter = ',' } = {}) {
  const safeIndent = Math.max(1, Math.min(8, Number(indent) || 2));
  const safeDelim = typeof delimiter === 'string' && delimiter.length > 0 ? delimiter : ',';
  const lines = [];
  encodeNode(value, lines, { indent: safeIndent, delimiter: safeDelim, depth: 0, keyPrefix: '' });
  return lines.join('\n');
}

export function estimateToonSavings(value) {
  const json = JSON.stringify(value) ?? '';
  const toon = encodeToon(value);
  const jsonBytes = Buffer.byteLength(json, 'utf8');
  const toonBytes = Buffer.byteLength(toon, 'utf8');
  const savedBytes = jsonBytes - toonBytes;
  const savedPct = jsonBytes > 0 ? Number(((savedBytes / jsonBytes) * 100).toFixed(1)) : 0;
  return {
    json_bytes: jsonBytes,
    toon_bytes: toonBytes,
    saved_bytes: savedBytes,
    saved_pct: savedPct,
    est_json_tokens: Math.ceil(jsonBytes / 4),
    est_toon_tokens: Math.ceil(toonBytes / 4),
  };
}
