import { clampInt, isPlainObject, safeJsonParse } from './kernel/util.mjs';

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_RE = /\b[0-9a-f]{10,64}\b/gi;
const NUM_RE = /\b\d+\b/g;
const ERROR_SIGNAL_RE = /\b(?:error|err|fail(?:ed|ure)?|fatal|exception|panic|assert(?:ion)?|traceback|enoent|eacces|econn(?:refused|reset)?|timeout|timed out|reject(?:ed)?|critical|warn(?:ing)?)\b/i;
const VALID_MODES = new Set(['auto', 'json', 'logs', 'diff', 'text']);

function finalizeCompressed(text, maxChars, techniques) {
  const s = String(text || '');
  const limit = Math.max(128, Number(maxChars) || 12000);
  if (s.length <= limit) return { text: s, techniques: [...techniques] };
  const marker = `\n... [omitted ${s.length - limit} chars] ...\n`;
  const avail = Math.max(64, limit - marker.length);
  const headLen = Math.floor(avail * 0.68);
  const tailLen = Math.max(24, avail - headLen);
  techniques.add('bounded_head_tail');
  return { text: `${s.slice(0, headLen)}${marker}${s.slice(s.length - tailLen)}`, techniques: [...techniques] };
}

function detectContextMode(rawText, rawInput) {
  if (rawInput !== null && typeof rawInput === 'object') return { mode: 'json', parsedJson: rawInput };
  const trimmed = String(rawText || '').trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    const parsed = safeJsonParse(trimmed, null);
    if (parsed !== null && typeof parsed === 'object') return { mode: 'json', parsedJson: parsed };
  }
  const sample = trimmed.split(/\r?\n/).slice(0, 40);
  if (sample.some((l) => /^diff --git\s|^@@\s+-\d+/.test(l))) return { mode: 'diff', parsedJson: null };
  const tsLines = sample.filter((l) => /^\s*(?:\[\d|\d{4}-\d{2}-\d{2}|(?:INFO|DEBUG|WARN|ERROR|TRACE)\b)/i.test(l)).length;
  return { mode: sample.length >= 6 && tsLines >= Math.ceil(sample.length * 0.4) ? 'logs' : 'text', parsedJson: null };
}

const isEmptyJson = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length) || (isPlainObject(v) && !Object.keys(v).length);

function tryFoldUniformArray(arr, opts, techniques, depth) {
  if (arr.length < 4 || !arr.every(isPlainObject)) return null;
  const keyCounts = new Map();
  for (const item of arr) for (const k of Object.keys(item)) keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
  const columns = [...keyCounts.entries()].filter(([, c]) => c >= Math.ceil(arr.length * 0.5)).map(([k]) => k);
  if (!keyCounts.size || columns.length / keyCounts.size < 0.6) return null;

  techniques.add('json_schema_fold');
  const shown = arr.slice(0, clampInt(opts.maxArrayItems || 25, 1, 200, 25));
  const rows = shown.map((item) => columns.map((col) => (item[col] === undefined ? null : compactJsonValue(item[col], opts, techniques, depth + 1))));
  return { _schema: columns, _total: arr.length, _shown: shown.length, rows, ...(arr.length > shown.length ? { _omitted: arr.length - shown.length } : {}) };
}

function compactJsonValue(value, opts, techniques, depth = 0) {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const cleaned = value.replace(ANSI_RE, '');
    if (cleaned !== value) techniques.add('ansi_strip');
    if (cleaned.length > 600) {
      techniques.add('string_blob_trim');
      return `${cleaned.slice(0, 480)} ...[${cleaned.length} chars]... ${cleaned.slice(cleaned.length - 80)}`;
    }
    return cleaned;
  }
  if (depth >= 12) return '[max-depth]';
  if (Array.isArray(value)) {
    const folded = tryFoldUniformArray(value, opts, techniques, depth);
    if (folded) return folded;
    const maxItems = clampInt(opts.maxArrayItems || 25, 1, 200, 25);
    const slice = value.slice(0, maxItems).map((item) => compactJsonValue(item, opts, techniques, depth + 1));
    if (value.length > maxItems) { techniques.add('array_cap'); slice.push(`... (+${value.length - maxItems} omitted)`); }
    return slice;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, raw] of Object.entries(value)) {
      if (isEmptyJson(raw)) { techniques.add('json_prune_empty'); continue; }
      out[k] = compactJsonValue(raw, opts, techniques, depth + 1);
    }
    return out;
  }
  return String(value);
}

const normalizeLogSig = (line) => String(line || '').replace(ISO_TS_RE, '<TS>').replace(UUID_RE, '<UUID>').replace(HEX_RE, '<HEX>').replace(NUM_RE, '#');

export function compressLogLines(lines, { maxLogRepeats = 2, maxChars = 12000 } = {}) {
  const inputLines = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  const techniques = new Set();
  const limitPerPattern = clampInt(maxLogRepeats || 2, 1, 20, 2);
  const seenCounts = new Map();
  const out = [];
  let prevSig = null;
  let consecutiveCount = 0;

  const flushConsecutive = () => {
    if (consecutiveCount > 1) { techniques.add('log_dedup'); out.push(`... [previous pattern repeated ${consecutiveCount - 1} more time(s)]`); }
    consecutiveCount = 0;
  };
  for (const rawLine of inputLines) {
    const cleaned = String(rawLine || '').replace(ANSI_RE, '').trimEnd();
    if (cleaned !== rawLine) techniques.add('ansi_strip');
    if (!cleaned.trim()) continue;
    const sig = normalizeLogSig(cleaned);
    if (sig === prevSig) { consecutiveCount += 1; continue; }
    flushConsecutive();
    prevSig = sig;
    consecutiveCount = 1;
    const totalSeen = (seenCounts.get(sig) || 0) + 1;
    seenCounts.set(sig, totalSeen);
    if (!ERROR_SIGNAL_RE.test(cleaned) && totalSeen > limitPerPattern) {
      techniques.add('log_dedup');
      if (totalSeen === limitPerPattern + 1) out.push(`... [suppressed recurring line matching "${cleaned.slice(0, 72)}"]`);
      continue;
    }
    out.push(cleaned);
  }
  flushConsecutive();
  return finalizeCompressed(out.join('\n'), maxChars, techniques);
}

function compressUnifiedDiff(rawText, maxChars) {
  const techniques = new Set();
  const out = [];
  let ctx = [];
  const flushCtx = () => {
    if (ctx.length <= 3) out.push(...ctx);
    else { techniques.add('diff_context_trim'); out.push(ctx[0], `... (${ctx.length - 2} unchanged lines)`, ctx[ctx.length - 1]); }
    ctx = [];
  };
  for (const line of String(rawText || '').split(/\r?\n/)) {
    if (!/^(?:diff --git|index |--- |\+\+\+ |@@|[+-]|\\ No newline)/.test(line) && line.startsWith(' ')) ctx.push(line);
    else { flushCtx(); out.push(line); }
  }
  flushCtx();
  return finalizeCompressed(out.join('\n'), maxChars, techniques);
}

function compressPlainText(rawText, maxChars) {
  const techniques = new Set();
  const out = [];
  let blankStreak = 0;
  let prevTrimmed = null;
  let dupStreak = 0;
  const flushDup = () => {
    if (dupStreak > 0) { techniques.add('text_line_dedup'); out.push(`... [repeated ${dupStreak}x]`); dupStreak = 0; }
  };
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const cleaned = rawLine.replace(ANSI_RE, '').replace(/[ \t]+$/g, '');
    if (cleaned !== rawLine) techniques.add('ansi_strip');
    if (!cleaned.trim()) {
      flushDup();
      blankStreak += 1;
      if (blankStreak === 1) out.push('');
      else techniques.add('whitespace_collapse');
      prevTrimmed = null;
      continue;
    }
    blankStreak = 0;
    if (prevTrimmed === cleaned) { dupStreak += 1; continue; }
    flushDup();
    prevTrimmed = cleaned;
    out.push(cleaned);
  }
  flushDup();
  return finalizeCompressed(out.join('\n').trim(), maxChars, techniques);
}

export function compressContextPayload(input, { mode = 'auto', maxChars = 12000, maxArrayItems = 25, maxLogRepeats = 2 } = {}) {
  const reqMode = VALID_MODES.has(mode) ? mode : 'auto';
  const safeMaxChars = clampInt(maxChars || 12000, 256, 200000, 12000);
  let rawText = '';
  let inputObj = null;

  if (typeof input === 'string') rawText = input;
  else if (input !== null && input !== undefined && typeof input === 'object') {
    inputObj = input;
    try { rawText = JSON.stringify(input, null, 2); } catch { /* ignore circular */ rawText = String(input); }
  } else if (input !== null && input !== undefined) rawText = String(input);

  const originalChars = rawText.length;
  const detected = detectContextMode(rawText, inputObj);
  const modeUsed = reqMode === 'auto' ? detected.mode : reqMode;

  let res;
  if (modeUsed === 'json') {
    const parsed = detected.parsedJson ?? safeJsonParse(rawText, null);
    if (parsed !== null && typeof parsed === 'object') {
      const tSet = new Set();
      const compactStr = JSON.stringify(compactJsonValue(parsed, { maxArrayItems }, tSet, 0));
      if (compactStr.length < rawText.length) tSet.add('json_compact_stringify');
      res = finalizeCompressed(compactStr, safeMaxChars, tSet);
    } else res = compressPlainText(rawText, safeMaxChars);
  } else if (modeUsed === 'logs') res = compressLogLines(rawText.split(/\r?\n/), { maxLogRepeats, maxChars: safeMaxChars });
  else if (modeUsed === 'diff') res = compressUnifiedDiff(rawText, safeMaxChars);
  else res = compressPlainText(rawText, safeMaxChars);

  let { text, techniques } = res;
  if (text.length > originalChars && originalChars <= safeMaxChars) { text = rawText; techniques = ['noop_kept_original']; }
  const compressedChars = text.length;
  const savedChars = Math.max(0, originalChars - compressedChars);
  const origTok = Math.ceil(originalChars / 4);
  const compTok = Math.ceil(compressedChars / 4);
  return {
    mode_used: modeUsed, original_chars: originalChars, compressed_chars: compressedChars, saved_chars: savedChars,
    saved_pct: originalChars > 0 ? Number(((savedChars / originalChars) * 100).toFixed(1)) : 0,
    original_tokens_est: origTok, compressed_tokens_est: compTok, saved_tokens_est: Math.max(0, origTok - compTok),
    techniques, text,
  };
}
