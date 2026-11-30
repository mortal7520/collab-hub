/**
 * CollabHub v3.3.0 — Zero-Dependency Structural Context Compressor
 *
 * Adapted & inspired by headroomlabs-ai/headroom (Apache-2.0):
 * local, zero-network structural compression for tool JSON arrays, logs, unified diffs,
 * and plain text before prompt / handoff / memory injection.
 */

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_RE = /\b[0-9a-f]{10,64}\b/gi;
const NUM_RE = /\b\d+\b/g;
const ERROR_SIGNAL_RE = /\b(?:error|err|fail(?:ed|ure)?|fatal|exception|panic|assert(?:ion)?|traceback|enoent|eacces|econn(?:refused|reset)?|timeout|timed out|reject(?:ed)?|critical|warn(?:ing)?)\b/i;

const VALID_MODES = new Set(['auto', 'json', 'logs', 'diff', 'text']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function clampHeadTail(text, maxChars) {
  const s = String(text || '');
  const limit = Math.max(128, Number(maxChars) || 12000);
  if (s.length <= limit) return { text: s, clamped: false };
  const marker = `\n... [omitted ${s.length - limit} chars] ...\n`;
  const avail = Math.max(64, limit - marker.length);
  const headLen = Math.floor(avail * 0.68);
  const tailLen = Math.max(24, avail - headLen);
  return {
    text: `${s.slice(0, headLen)}${marker}${s.slice(s.length - tailLen)}`,
    clamped: true,
  };
}

function detectContextMode(rawText, rawInput) {
  if (rawInput !== null && typeof rawInput === 'object') {
    return { mode: 'json', parsedJson: rawInput };
  }
  const trimmed = String(rawText || '').trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return { mode: 'json', parsedJson: parsed };
      }
    } catch { /* fall through to text heuristics */ }
  }
  const sampleLines = trimmed.split(/\r?\n/).slice(0, 40);
  if (sampleLines.some((l) => /^diff --git\s/.test(l) || /^@@\s+-\d+/.test(l))) {
    return { mode: 'diff', parsedJson: null };
  }
  const tsOrLevelLines = sampleLines.filter((l) => /^\s*(?:\[\d|\d{4}-\d{2}-\d{2}|(?:INFO|DEBUG|WARN|ERROR|TRACE)\b)/i.test(l)).length;
  if (sampleLines.length >= 6 && tsOrLevelLines >= Math.ceil(sampleLines.length * 0.4)) {
    return { mode: 'logs', parsedJson: null };
  }
  return { mode: 'text', parsedJson: null };
}

function tryFoldUniformArray(arr, opts, techniques, depth) {
  if (arr.length < 4 || !arr.every((item) => isPlainObject(item))) return null;
  const keyCounts = new Map();
  for (const item of arr) {
    for (const k of Object.keys(item)) {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
    }
  }
  const columns = [...keyCounts.entries()]
    .filter(([, count]) => count >= Math.ceil(arr.length * 0.5))
    .map(([k]) => k);
  const unionSize = keyCounts.size;
  if (unionSize === 0 || columns.length / unionSize < 0.6) return null;

  techniques.add('json_schema_fold');
  const maxItems = Math.max(1, Math.min(200, Number(opts.maxArrayItems) || 25));
  const shown = arr.slice(0, maxItems);
  const rows = shown.map((item) => columns.map((col) => {
    const val = item[col];
    return val === undefined ? null : compactJsonValue(val, opts, techniques, depth + 1);
  }));
  const folded = {
    _schema: columns,
    _total: arr.length,
    _shown: shown.length,
    rows,
  };
  if (arr.length > shown.length) folded._omitted = arr.length - shown.length;
  return folded;
}

function compactJsonValue(value, opts, techniques, depth = 0) {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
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
    const maxItems = Math.max(1, Math.min(200, Number(opts.maxArrayItems) || 25));
    const slice = value.slice(0, maxItems).map((item) => compactJsonValue(item, opts, techniques, depth + 1));
    if (value.length > maxItems) {
      techniques.add('array_cap');
      slice.push(`... (+${value.length - maxItems} omitted)`);
    }
    return slice;
  }

  if (typeof value === 'object') {
    const out = {};
    for (const [k, raw] of Object.entries(value)) {
      if (raw === null || raw === undefined || raw === '') {
        techniques.add('json_prune_empty');
        continue;
      }
      if (Array.isArray(raw) && raw.length === 0) {
        techniques.add('json_prune_empty');
        continue;
      }
      if (isPlainObject(raw) && Object.keys(raw).length === 0) {
        techniques.add('json_prune_empty');
        continue;
      }
      out[k] = compactJsonValue(raw, opts, techniques, depth + 1);
    }
    return out;
  }

  return String(value);
}

function normalizeLogSignature(line) {
  return String(line || '')
    .replace(ISO_TS_RE, '<TS>')
    .replace(UUID_RE, '<UUID>')
    .replace(HEX_RE, '<HEX>')
    .replace(NUM_RE, '#');
}

/**
 * Deduplicate repetitive non-error log lines while preserving all distinct error/warning lines.
 */
export function compressLogLines(lines, { maxLogRepeats = 2, maxChars = 12000 } = {}) {
  const inputLines = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  const techniques = new Set();
  const limitPerPattern = Math.max(1, Math.min(20, Number(maxLogRepeats) || 2));
  const seenCounts = new Map();
  const out = [];
  let prevSig = null;
  let consecutiveCount = 0;

  const flushConsecutive = () => {
    if (consecutiveCount > 1) {
      techniques.add('log_dedup');
      out.push(`... [previous pattern repeated ${consecutiveCount - 1} more time(s)]`);
    }
    consecutiveCount = 0;
  };

  for (const rawLine of inputLines) {
    const cleaned = String(rawLine || '').replace(ANSI_RE, '').trimEnd();
    if (cleaned !== rawLine) techniques.add('ansi_strip');
    if (!cleaned.trim()) continue;
    const isErr = ERROR_SIGNAL_RE.test(cleaned);
    const sig = normalizeLogSignature(cleaned);
    if (sig === prevSig) {
      consecutiveCount += 1;
      continue;
    }
    flushConsecutive();
    prevSig = sig;
    consecutiveCount = 1;
    const totalSeen = (seenCounts.get(sig) || 0) + 1;
    seenCounts.set(sig, totalSeen);
    if (!isErr && totalSeen > limitPerPattern) {
      techniques.add('log_dedup');
      if (totalSeen === limitPerPattern + 1) {
        out.push(`... [suppressed recurring line matching "${cleaned.slice(0, 72)}"]`);
      }
      continue;
    }
    out.push(cleaned);
  }
  flushConsecutive();

  const clamped = clampHeadTail(out.join('\n'), maxChars);
  if (clamped.clamped) techniques.add('bounded_head_tail');
  return { text: clamped.text, techniques: [...techniques] };
}

function compressUnifiedDiff(rawText, maxChars) {
  const lines = String(rawText || '').split(/\r?\n/);
  const techniques = new Set();
  const out = [];
  let contextRun = [];

  const flushContextRun = () => {
    if (contextRun.length <= 3) {
      out.push(...contextRun);
    } else {
      techniques.add('diff_context_trim');
      out.push(contextRun[0]);
      out.push(`... (${contextRun.length - 2} unchanged lines)`);
      out.push(contextRun[contextRun.length - 1]);
    }
    contextRun = [];
  };

  for (const line of lines) {
    const isMetaOrChange = /^(?:diff --git|index |--- |\+\+\+ |@@|[+-]|\\ No newline)/.test(line);
    if (isMetaOrChange) {
      flushContextRun();
      out.push(line);
    } else if (line.startsWith(' ')) {
      contextRun.push(line);
    } else {
      flushContextRun();
      out.push(line);
    }
  }
  flushContextRun();

  const clamped = clampHeadTail(out.join('\n'), maxChars);
  if (clamped.clamped) techniques.add('bounded_head_tail');
  return { text: clamped.text, techniques: [...techniques] };
}

function compressPlainText(rawText, maxChars) {
  const techniques = new Set();
  const lines = String(rawText || '').split(/\r?\n/);
  const out = [];
  let blankStreak = 0;
  let prevTrimmed = null;
  let dupStreak = 0;

  const flushDup = () => {
    if (dupStreak > 0) {
      techniques.add('text_line_dedup');
      out.push(`... [repeated ${dupStreak}x]`);
      dupStreak = 0;
    }
  };

  for (const rawLine of lines) {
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
    if (prevTrimmed === cleaned) {
      dupStreak += 1;
      continue;
    }
    flushDup();
    prevTrimmed = cleaned;
    out.push(cleaned);
  }
  flushDup();

  const clamped = clampHeadTail(out.join('\n').trim(), maxChars);
  if (clamped.clamped) techniques.add('bounded_head_tail');
  return { text: clamped.text, techniques: [...techniques] };
}

/**
 * Compress tool output JSON, logs, unified diffs, or plain text locally before LLM/context injection.
 */
export function compressContextPayload(input, {
  mode = 'auto',
  maxChars = 12000,
  maxArrayItems = 25,
  maxLogRepeats = 2,
} = {}) {
  const reqMode = VALID_MODES.has(mode) ? mode : 'auto';
  const safeMaxChars = Math.max(256, Math.min(200000, Number(maxChars) || 12000));
  let rawText = '';
  let inputObj = null;

  if (typeof input === 'string') {
    rawText = input;
  } else if (input === null || input === undefined) {
    rawText = '';
  } else if (typeof input === 'object') {
    inputObj = input;
    try {
      rawText = JSON.stringify(input, null, 2);
    } catch {
      rawText = String(input);
    }
  } else {
    rawText = String(input);
  }

  const originalChars = rawText.length;
  const detected = detectContextMode(rawText, inputObj);
  const modeUsed = reqMode === 'auto' ? detected.mode : reqMode;

  let text = rawText;
  let techniques = [];

  if (modeUsed === 'json') {
    let parsed = detected.parsedJson;
    if (!parsed && rawText.trim()) {
      try { parsed = JSON.parse(rawText); } catch { parsed = null; }
    }
    if (parsed !== null && typeof parsed === 'object') {
      const tSet = new Set();
      const compacted = compactJsonValue(parsed, { maxArrayItems }, tSet, 0);
      const compactStr = JSON.stringify(compacted);
      if (compactStr.length < rawText.length) tSet.add('json_compact_stringify');
      const clamped = clampHeadTail(compactStr, safeMaxChars);
      if (clamped.clamped) tSet.add('bounded_head_tail');
      text = clamped.text;
      techniques = [...tSet];
    } else {
      const res = compressPlainText(rawText, safeMaxChars);
      text = res.text;
      techniques = res.techniques;
    }
  } else if (modeUsed === 'logs') {
    const res = compressLogLines(rawText.split(/\r?\n/), { maxLogRepeats, maxChars: safeMaxChars });
    text = res.text;
    techniques = res.techniques;
  } else if (modeUsed === 'diff') {
    const res = compressUnifiedDiff(rawText, safeMaxChars);
    text = res.text;
    techniques = res.techniques;
  } else {
    const res = compressPlainText(rawText, safeMaxChars);
    text = res.text;
    techniques = res.techniques;
  }

  // Guardrail: never emit a larger payload than original unless caller requested a strict maxChars reduction that could not shrink further.
  if (text.length > originalChars && originalChars <= safeMaxChars) {
    text = rawText;
    techniques = ['noop_kept_original'];
  }

  const compressedChars = text.length;
  const savedChars = Math.max(0, originalChars - compressedChars);
  const savedPct = originalChars > 0 ? Number(((savedChars / originalChars) * 100).toFixed(1)) : 0;
  const originalTokensEst = Math.ceil(originalChars / 4);
  const compressedTokensEst = Math.ceil(compressedChars / 4);
  const savedTokensEst = Math.max(0, originalTokensEst - compressedTokensEst);

  return {
    mode_used: modeUsed,
    original_chars: originalChars,
    compressed_chars: compressedChars,
    saved_chars: savedChars,
    saved_pct: savedPct,
    original_tokens_est: originalTokensEst,
    compressed_tokens_est: compressedTokensEst,
    saved_tokens_est: savedTokensEst,
    techniques,
    text,
  };
}
