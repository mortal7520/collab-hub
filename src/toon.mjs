/**
 * CollabHub v9.0 — Zero-Dependency TOON (Token-Oriented Object Notation) Encoder
 */
import { clampInt, isPlainObject } from './kernel/util.mjs';

const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const MAX_TOON_DEPTH = 16;

const isPrimitiveOrUndef = (v) => v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function formatString(s, delim) {
  if (!s.length || s.trim() !== s || s.includes(delim) || /[:"\\\n\r\t]/.test(s) || s.startsWith('-')
    || s === 'true' || s === 'false' || s === 'null' || NUMERIC_LITERAL_RE.test(s)) return JSON.stringify(s);
  return s;
}

function formatPrimitive(v, delim) {
  if (v == null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  return formatString(String(v), delim);
}

const formatKey = (key) => {
  const s = String(key);
  return (!s.length || /[\s:"\\\[\]{}\n\r\t,]/.test(s) || s.startsWith('-')) ? JSON.stringify(s) : s;
};

function extractUniformKeys(arr) {
  if (!Array.isArray(arr) || !arr.length || !isPlainObject(arr[0])) return null;
  const keys = Object.keys(arr[0]);
  if (!keys.length) return null;
  const sig = keys.join('\x00');
  for (const item of arr) {
    if (!isPlainObject(item)) return null;
    const ik = Object.keys(item);
    if (ik.length !== keys.length || ik.join('\x00') !== sig) return null;
    for (const k of keys) if (!isPrimitiveOrUndef(item[k])) return null;
  }
  return keys;
}

function encodeNode(value, lines, { indent, delimiter, depth, keyPrefix }) {
  const pad = ' '.repeat(depth * indent);
  if (depth > MAX_TOON_DEPTH) { lines.push(`${pad}${keyPrefix ? `${keyPrefix}: ` : ''}${JSON.stringify(value)}`); return; }
  if (isPrimitiveOrUndef(value)) { lines.push(`${pad}${keyPrefix ? `${keyPrefix}: ` : ''}${formatPrimitive(value, delimiter)}`); return; }

  if (Array.isArray(value)) {
    if (!value.length) { lines.push(`${pad}${keyPrefix}[0]:`); return; }
    if (value.every(isPrimitiveOrUndef)) {
      lines.push(`${pad}${keyPrefix}[${value.length}]: ${value.map((v) => formatPrimitive(v, delimiter)).join(delimiter)}`);
      return;
    }
    const uniformKeys = extractUniformKeys(value);
    if (uniformKeys) {
      lines.push(`${pad}${keyPrefix}[${value.length}]{${uniformKeys.map(formatKey).join(delimiter)}}:`);
      const rowPad = ' '.repeat((depth + 1) * indent);
      for (const row of value) lines.push(`${rowPad}${uniformKeys.map((k) => formatPrimitive(row[k], delimiter)).join(delimiter)}`);
      return;
    }
    lines.push(`${pad}${keyPrefix}[${value.length}]:`);
    const itemPad = ' '.repeat((depth + 1) * indent);
    const pushNested = (val, kp) => {
      const sub = [];
      encodeNode(val, sub, { indent, delimiter, depth: depth + 2, keyPrefix: kp });
      lines.push(`${itemPad}- ${(sub[0] || '').trimStart()}`);
      for (let s = 1; s < sub.length; s += 1) lines.push(sub[s]);
    };
    for (const item of value) {
      if (isPrimitiveOrUndef(item)) lines.push(`${itemPad}- ${formatPrimitive(item, delimiter)}`);
      else if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined);
        if (!entries.length) { lines.push(`${itemPad}- {}`); continue; }
        const [firstK, firstV] = entries[0];
        const fk = formatKey(firstK);
        if (isPrimitiveOrUndef(firstV)) lines.push(`${itemPad}- ${fk}: ${formatPrimitive(firstV, delimiter)}`);
        else pushNested(firstV, fk);
        for (let e = 1; e < entries.length; e += 1) encodeNode(entries[e][1], lines, { indent, delimiter, depth: depth + 2, keyPrefix: formatKey(entries[e][0]) });
      } else pushNested(item, '');
    }
    return;
  }

  const obj = value && typeof value === 'object' ? value : { value: String(value) };
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  if (!entries.length) { lines.push(keyPrefix ? `${pad}${keyPrefix}: {}` : `${pad}{}`); return; }
  const childDepth = keyPrefix ? depth + 1 : depth;
  if (keyPrefix) lines.push(`${pad}${keyPrefix}:`);
  for (const [k, v] of entries) encodeNode(v, lines, { indent, delimiter, depth: childDepth, keyPrefix: formatKey(k) });
}

export function encodeToon(value, { indent = 2, delimiter = ',' } = {}) {
  const lines = [];
  encodeNode(value, lines, { indent: clampInt(indent, 1, 8, 2), delimiter: (typeof delimiter === 'string' && delimiter.length > 0) ? delimiter : ',', depth: 0, keyPrefix: '' });
  return lines.join('\n');
}

export function estimateToonSavings(value) {
  const jsonBytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  const toonBytes = Buffer.byteLength(encodeToon(value), 'utf8');
  const savedBytes = jsonBytes - toonBytes;
  return {
    json_bytes: jsonBytes, toon_bytes: toonBytes, saved_bytes: savedBytes,
    saved_pct: jsonBytes > 0 ? Number(((savedBytes / jsonBytes) * 100).toFixed(1)) : 0,
    est_json_tokens: Math.ceil(jsonBytes / 4), est_toon_tokens: Math.ceil(toonBytes / 4),
  };
}
