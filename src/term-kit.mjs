/**
 * CollabHub — Shared zero-dependency terminal UI & safe-SQLite toolkit.
 * Leaf module (zero internal imports) shared by `src/hud.mjs` and `src/tui.mjs`.
 */

export const HUD_PALETTE = Object.freeze({
  obsidian: '#0b0e14', indigo: '#818cf8', cyan: '#38bdf8', emerald: '#34d399',
  amber: '#fbbf24', rose: '#fb7185', slate: '#64748b', white: '#e2e8f0', violet: '#a78bfa',
});
export const TUI_PALETTE = Object.freeze({ ...HUD_PALETTE, panel: '#1e293b' });
export const PULSE_FRAMES = Object.freeze(['◉', '◎', '●']);
export const AGENT_GLYPHS = Object.freeze({ agy: 'AGY', codex: 'COD', claude: 'CLD', dsh: 'DSH', muse: 'MUS' });
export const AGENT_ORDER = Object.freeze({ agy: 0, codex: 1, claude: 2, dsh: 3, muse: 4 });
export const ONLINE_STATES = new Set(['online', 'busy', 'running', 'idle', 'cooldown']);
export const STATE_SYMBOLS = Object.freeze({
  online: '●', busy: '◉', running: '◉', idle: '◐', cooldown: '◐', stale: '◌', offline: '○', unknown: '○', error: '✕',
});
export const TASK_STATE_COLORS = Object.freeze({
  running: HUD_PALETTE.cyan, dispatching: HUD_PALETTE.cyan, dispatched: HUD_PALETTE.cyan,
  queued: HUD_PALETTE.indigo, stalled: HUD_PALETTE.amber, uncertain: HUD_PALETTE.amber,
  needs_input: HUD_PALETTE.amber, failed: HUD_PALETTE.rose, completed: HUD_PALETTE.emerald,
  cancelled: HUD_PALETTE.slate, rerouted: HUD_PALETTE.slate,
});

const P = HUD_PALETTE;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const ANSI_TOKEN_RE = /^\x1b\[[0-9;]*m/;
const ESC_STRING_RE = /\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)/g;
const NON_SGR_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CTRL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const SPARK_CHARS = '▁▂▃▄▅▆▇█';
const ZERO_RANGES = [[0x0300, 0x036f], [0x1ab0, 0x1aff], [0x1dc0, 0x1dff], [0x20d0, 0x20ff], [0xfe20, 0xfe2f]];
const WIDE_RANGES = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
];
const ANSI16 = [
  [0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0], [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192],
  [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0], [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
];
const COLOR_CACHE = new Map();

export const clampInt = (v, min, max, fb) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : fb);
export const mod = (n, m) => ((n % m) + m) % m;
export const toInt = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
export const toCount = (v) => Math.max(0, toInt(v));
export const sanitizeTerminalText = (v) => String(v ?? '').replace(ESC_STRING_RE, '').replace(NON_SGR_CSI_RE, '').replace(CTRL_CHAR_RE, ' ');
export const stripAnsi = (v) => String(v ?? '').replace(ANSI_RE, '');

const inRanges = (cp, rs) => rs.some(([lo, hi]) => cp >= lo && cp <= hi);
const codePointWidth = (cp) => ((cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0) || inRanges(cp, ZERO_RANGES)) ? 0 : (inRanges(cp, WIDE_RANGES) ? 2 : 1));

export function displayWidth(value) {
  let width = 0;
  for (const ch of stripAnsi(value)) width += codePointWidth(ch.codePointAt(0));
  return width;
}

export function truncateAnsi(value, maxWidth, ellipsis = '') {
  const str = String(value ?? '').replace(ESC_STRING_RE, '').replace(CTRL_CHAR_RE, ' ');
  const limit = Math.max(0, Math.floor(maxWidth));
  if (displayWidth(str) <= limit) return str;
  const budget = Math.max(0, limit - Math.min(limit, displayWidth(ellipsis)));
  let out = '', width = 0, i = 0, sawAnsi = false;
  while (i < str.length) {
    if (str[i] === '\x1b') {
      const m = ANSI_TOKEN_RE.exec(str.slice(i));
      if (m) { out += m[0]; sawAnsi = true; i += m[0].length; continue; }
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = codePointWidth(cp);
    if (width + cw > budget) break;
    out += ch; width += cw; i += ch.length;
  }
  if (ellipsis) out += ellipsis;
  return (sawAnsi && !/\x1b\[0m$/.test(out)) ? `${out}\x1b[0m` : out;
}

export const padAnsi = (v, width) => { const s = String(v ?? ''); return s + ' '.repeat(Math.max(0, width - displayWidth(s))); };
export const fitAnsi = (v, width) => padAnsi(truncateAnsi(String(v ?? ''), width), width);

function hexToRgb(hex) {
  let h = String(hex || '').trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) h = '64748b';
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function ansiColor(hex, level, isBg) {
  const key = `${isBg ? 'b' : 'f'}:${level}:${hex}`;
  const hit = COLOR_CACHE.get(key);
  if (hit) return hit;
  const [r, g, b] = hexToRgb(hex);
  const base = isBg ? 48 : 38;
  let seq;
  if (level >= 3) seq = `\x1b[${base};2;${r};${g};${b}m`;
  else if (level === 2) {
    const q = (v) => (v < 48 ? 0 : (v < 115 ? 1 : Math.round((v - 35) / 40)));
    const idx = (Math.abs(r - g) < 10 && Math.abs(g - b) < 10)
      ? (r < 8 ? 16 : (r > 248 ? 231 : 232 + Math.round(((r - 8) / 247) * 24)))
      : (16 + 36 * q(r) + 6 * q(g) + q(b));
    seq = `\x1b[${base};5;${idx}m`;
  } else {
    let best = 7, bestDist = Infinity;
    ANSI16.forEach(([rr, gg, bb], i) => {
      const d = (r - rr) ** 2 + (g - gg) ** 2 + (b - bb) ** 2;
      if (d < bestDist) { bestDist = d; best = i; }
    });
    seq = `\x1b[${(best < 8 ? 30 + best : 90 + best - 8) + (isBg ? 10 : 0)}m`;
  }
  COLOR_CACHE.set(key, seq);
  return seq;
}

export function makePainter(colorLevel = 0) {
  const level = clampInt(colorLevel, 0, 3, 0);
  return (text, hex, opts = {}) => {
    const str = String(text ?? '');
    if (level <= 0 || !str.length) return str;
    return `${opts.bold ? '\x1b[1m' : ''}${opts.dim ? '\x1b[2m' : ''}${ansiColor(hex || P.slate, level, Boolean(opts.bg))}${str}\x1b[0m`;
  };
}

export function gradientText(text, fromHex, toHex, colorLevel = 0, opts = {}) {
  const str = String(text ?? '');
  if (colorLevel <= 0 || !str.length) return str;
  const paint = makePainter(colorLevel);
  const f = hexToRgb(fromHex), t = hexToRgb(toHex), chars = [...str];
  const mix = (a, b, k) => Math.round(a + (b - a) * k).toString(16).padStart(2, '0');
  return chars.map((ch, i) => {
    const k = chars.length <= 1 ? 0 : i / (chars.length - 1);
    return paint(ch, `#${mix(f[0], t[0], k)}${mix(f[1], t[1], k)}${mix(f[2], t[2], k)}`, opts);
  }).join('');
}

export function detectColorSupport({ stream = process.stdout, env = process.env, allowPipedAnsi = false } = {}) {
  const e = env || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(e, k) && e[k] !== undefined;
  if (has('NO_COLOR') && String(e.NO_COLOR) !== '') return { level: 0 };
  if (has('FORCE_COLOR')) {
    const f = String(e.FORCE_COLOR).toLowerCase();
    if (f === '0' || f === 'false' || f === 'none') return { level: 0 };
    if (f === '3' || f === 'truecolor' || f === '24bit') return { level: 3 };
    return { level: f === '2' ? 2 : 1 };
  }
  if (String(e.TERM || '').toLowerCase() === 'dumb') return { level: 0 };
  if (!allowPipedAnsi && (!stream || !stream.isTTY)) return { level: 0 };
  const ct = String(e.COLORTERM || '').toLowerCase();
  if (ct === 'truecolor' || ct === '24bit') return { level: 3 };
  if (String(e.TERM || '').toLowerCase().includes('256color')) return { level: 2 };
  return { level: allowPipedAnsi ? 3 : 1 };
}

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return '0s';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export const timeOf = (iso) => (Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso)).toISOString().slice(11, 19) : '--:--:--');
export const ageOf = (iso, baseIso) => (Number.isFinite(Date.parse(iso)) && Number.isFinite(Date.parse(baseIso)) ? formatAge(Math.max(0, Date.parse(baseIso) - Date.parse(iso))) : '—');
export const shortError = (err) => { const t = String(err?.message || err || 'unknown error').replace(/\s+/g, ' ').trim(); return t.length > 72 ? `${t.slice(0, 69)}…` : t; };
export const healthColor = (score, pal = P) => (!Number.isFinite(score) ? pal.slate : (score >= 85 ? pal.emerald : (score >= 60 ? pal.amber : pal.rose)));
export const taskStateColor = (st, pal = P) => TASK_STATE_COLORS[String(st || '').toLowerCase()] || pal.slate;
export const agentColor = (st, pal = P) => {
  const s = String(st || '').toLowerCase();
  return s === 'online' ? pal.emerald : ((s === 'busy' || s === 'running' || s === 'idle') ? pal.cyan : ((s === 'cooldown' || s === 'stale') ? pal.amber : (s === 'error' ? pal.rose : pal.slate)));
};

export function renderBar(score, width, paint, pal = P) {
  const filled = Math.round((Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 0) / 100 * width);
  return paint('█'.repeat(filled), healthColor(Number.isFinite(score) ? score : null, pal)) + paint('░'.repeat(Math.max(0, width - filled)), pal.slate);
}

export function sparkline(values, paint = (v) => v, hex = P.cyan) {
  const nums = (Array.isArray(values) ? values : []).map((v) => Number(v) || 0);
  if (!nums.length) return '';
  const max = Math.max(...nums, 1);
  return paint(nums.map((n) => SPARK_CHARS[Math.min(7, Math.max(0, Math.round((n / max) * 7)))]).join(''), hex);
}

/** Boxed card row with strict right-segment clamping (never overflows innerWidth). */
export function cardRow(innerWidth, left, right, paint) {
  let r = right, rw = displayWidth(r);
  if (rw > innerWidth) { r = truncateAnsi(r, Math.max(0, innerWidth)); rw = displayWidth(r); }
  const maxL = Math.max(0, innerWidth - rw - (rw > 0 ? 1 : 0));
  const l = displayWidth(left) > maxL ? truncateAnsi(left, maxL) : left;
  return `${paint('│', P.slate)}${l}${' '.repeat(Math.max(0, innerWidth - displayWidth(l) - rw))}${r}${paint('│', P.slate)}`;
}

export function alignRow(innerWidth, left, right = '') {
  const l = truncateAnsi(left, innerWidth), lw = displayWidth(l);
  if (lw >= innerWidth) return l;
  const r = truncateAnsi(right, Math.max(0, innerWidth - lw - 1));
  return `${l}${' '.repeat(Math.max(1, innerWidth - lw - displayWidth(r)))}${r}`;
}

export const boxRow = (innerWidth, left, right, paint) => `${paint('│', P.slate)}${alignRow(innerWidth, left, right)}${paint('│', P.slate)}`;
export const boxRule = (w, lc, rc, paint, hex = P.indigo) => `${paint(lc, hex)}${paint('─'.repeat(Math.max(0, w - 2)), P.slate)}${paint(rc, hex)}`;
export const sectionBar = (w, label, paint) => `${paint('── ', P.slate)}${paint(label, P.indigo, { bold: true })} ${paint('─'.repeat(Math.max(0, w - displayWidth(`── ${label} `))), P.slate)}`;
export const formatTableRow = (cells) => cells.map(([text, w]) => fitAnsi(text, w)).join(' ');
export const kvStrip = (items, paint) => items.map(([k, v, c, bold]) => `${paint(k, P.slate)} ${paint(String(v), c, bold ? { bold: true } : undefined)}`).join('   ');
export const presenceGlyph = (st, paint, empty = '○') => paint(st === 'present' ? '●' : (st === 'drifted' ? '◐' : (st === 'missing' ? '○' : empty)), st === 'present' ? P.emerald : (st === 'drifted' ? P.amber : P.slate), { bold: st === 'present' });

export function safeGet(db, sql, ...params) { try { return db.prepare(sql).get(...params) || null; } catch { return null; } }
export function safeAll(db, sql, ...params) { try { return db.prepare(sql).all(...params); } catch { return []; } }
export function parseJsonArray(v) { try { const p = JSON.parse(v || '[]'); return Array.isArray(p) ? p : []; } catch { return []; } }
export const readTaskLogTail = (db, taskId, limit) => safeAll(db, 'SELECT stream, text, created_at FROM task_logs WHERE task_id = ? ORDER BY id DESC LIMIT ?', taskId, limit).reverse();
export const isReadOnlyDb = (db) => !db || typeof db.prepare !== 'function' || db.__collabHubSnapshot === true || Object.prototype.hasOwnProperty.call(db, '__collabHubSnapshot');
export const isReadOnlyError = (err) => /readonly|read-only|attempt to write|SQLITE_READONLY/i.test(String(err?.message || err || ''));

/** Manage live SQLite handle replacement for rotating/snapshot terminal readers. */
export function createReaderSwapper(initialDb, reopenDb, { canReplace, isStopped = () => false, onSwap } = {}) {
  let activeDb = initialDb, ownedDb = null, pending = false;
  const closeSafe = (h) => { if (h && typeof h.close === 'function') { try { h.close(); } catch { /* ignore */ } } };
  const replace = (next, isAsync = false) => {
    if (next === activeDb) return false;
    if (isStopped() || !canReplace(activeDb, next) || !next || typeof next.prepare !== 'function') { closeSafe(next); return false; }
    const prev = activeDb;
    activeDb = ownedDb = next;
    if (prev !== initialDb && prev !== next) closeSafe(prev);
    onSwap?.(prev, next, { isAsync });
    return true;
  };
  return {
    getDb: () => activeDb,
    tryReopen: (enabled = true) => {
      if (pending || !enabled || typeof reopenDb !== 'function' || initialDb?.__collabHubSnapshot !== true) return;
      try {
        const next = reopenDb();
        if (next?.then) {
          pending = true;
          void Promise.resolve(next).then((h) => replace(h, true)).catch(() => { /* keep previous */ }).finally(() => { pending = false; });
        } else replace(next, false);
      } catch { /* keep previous */ }
    },
    closeOwned: () => { if (ownedDb && ownedDb !== initialDb) closeSafe(ownedDb); ownedDb = null; },
  };
}
