/**
 * CollabHub — SEP-1865 Interactive MCP App Cockpit & In-Chat HUD Strip.
 * Self-contained single-document HTML UIs (zero external deps, CSP-safe, JSON-RPC 2.0 postMessage).
 */
import { CONFIRM_MIN_AGE_MS, CONFIRM_WINDOW_MS, armConfirm, confirmVerdict } from './confirm-arm.mjs';
import { APP_VERSION, checkVersionDrift } from './config.mjs';

export const COCKPIT_RESOURCE_URI = 'ui://collab-hub/cockpit.html';
export const CHAT_STRIP_RESOURCE_URI = 'ui://collab-hub/chat-strip.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

function formatTaskLogText(response, fallbackTask = response) {
  const entries = response?.live_logs?.logs ?? response?.logs;
  const lines = Array.isArray(entries)
    ? entries.map((entry) => '[' + (entry.ts || '') + '] ' + (entry.text ?? entry.line ?? '')).join('\n')
    : '';
  const task = response?.task ?? fallbackTask;
  return lines || task?.result_text || task?.error_message || JSON.stringify(response, null, 2);
}

/** Compact Cyber-HUD Unicode summary card for text-only chat hosts. */
export function formatCyberHudCard(snap = {}) {
  const members = Array.isArray(snap.members) ? snap.members : [], tasks = Array.isArray(snap.tasks) ? snap.tasks : [], mq = Array.isArray(snap.merge_queue) ? snap.merge_queue : [];
  const mcpSum = snap.mcp_hub_summary || {}, rawH = snap.self_improve?.health_score, hasH = rawH != null && rawH !== '' && Number.isFinite(Number(rawH));
  const health = hasH ? Number(rawH) : 0, filled = hasH ? Math.max(0, Math.min(10, Math.round(health / 10))) : 0, bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
  const cnt = (arr, fn) => arr.filter(fn).length, drift = checkVersionDrift();
  const fleet = members.slice(0, 6).map((m) => `${String(m.member || '').toUpperCase().slice(0, 6)} ${m.state === 'online' ? '●' : (m.state === 'idle' ? '◐' : (m.state === 'cooldown' ? '▲' : '○'))}`).join('  ');
  const row = (t) => `${t.slice(0, 63).padEnd(63)}|`, rule = '+--------------------------------------------------------------+';
  const lines = [
    rule, row(`| CollabHub v${APP_VERSION} | Live HUD         Health [${bar}] ${hasH ? String(health).padStart(3) : '  —'} `), rule,
    row(`| Fleet (${cnt(members, (m) => ['online', 'idle'].includes(m.state))}/${members.length}) : ${fleet || 'no agents'}`),
    row(`| Tasks : ${cnt(tasks, (t) => ['running', 'dispatched', 'dispatching'].includes(t.state))} running | ${cnt(tasks, (t) => ['stalled', 'uncertain', 'needs_input'].includes(t.state))} attention | ${tasks.length} total`),
    row(`| MCP   : ${mcpSum.servers_count ?? 0} servers | ${mcpSum.clients_detected ?? 0} clients | ${mcpSum.drift_count ?? 0} drift`),
    row(`| Queue : ${mq.length} queued (${cnt(mq, (q) => q.status === 'ready')} ready | ${cnt(mq, (q) => q.status === 'conflict')} conflict)`),
    row(`| Graph : ${snap.dual_graph?.coverage_pct ?? 0}% cov | ${snap.pending_approvals?.pending ?? 0} approvals | ${snap.stuck_loops?.count ?? 0} stuck`),
  ];
  if (drift.drifted) lines.push(row(`| WARN  : process v${drift.loaded_version} vs disk v${drift.disk_version} (reload MCP) `));
  return [...lines, rule].join('\n');
}

/* --------------------- Shared Tokens, HTML Helpers & Bridge --------------- */

const SHARED_CSS = `
:root, :root[data-theme="dark"] {
  --bg: var(--color-background-primary, #09090b); --bg2: var(--color-background-secondary, #111114); --bg3: var(--color-background-tertiary, #16161a);
  --fg: var(--color-text-primary, #f7f8f8); --fg2: var(--color-text-secondary, #8a8f98); --fg3: var(--color-text-tertiary, #62666d);
  --bd: var(--color-border-primary, rgba(255,255,255,0.08)); --bd2: var(--color-border-secondary, rgba(255,255,255,0.16));
  --cta-bg: #f7f8f8; --cta-fg: #09090b; --accent: #5e6ad2; --cyan: #d4d7dd; --emerald: #22c55e; --green: #34d399; --amber: #f59e0b; --rose: #ef4444; --glass: rgba(17,17,20,0.92);
  --font: var(--font-sans, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif);
  --mono: ui-monospace, "Cascadia Code", Consolas, "SF Mono", monospace;
}
:root[data-theme="light"] {
  --bg: var(--color-background-primary, #ffffff); --bg2: var(--color-background-secondary, #ffffff); --bg3: var(--color-background-tertiary, #fafafa);
  --fg: var(--color-text-primary, #111113); --fg2: var(--color-text-secondary, #52525b); --fg3: var(--color-text-tertiary, #71717a);
  --bd: var(--color-border-primary, rgba(17,17,19,0.09)); --bd2: var(--color-border-secondary, rgba(17,17,19,0.18));
  --cta-bg: #111113; --cta-fg: #ffffff; --accent: #4350b8; --cyan: #27272a; --emerald: #16a34a; --green: #059669; --amber: #d97706; --rose: #dc2626; --glass: rgba(255,255,255,0.94);
}
* { box-sizing: border-box; margin: 0; padding: 0; }
.theme-switching, .theme-switching * { transition: none !important; }
[hidden] { display: none !important; }
button, input, select, textarea { font: inherit; color: inherit; }
.mono { font-family: var(--mono); font-size: 11px; }
.btn { display: inline-flex; align-items: center; gap: 5px; height: 27px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--bd); background: var(--bg3); color: var(--fg); font-size: 11.5px; font-weight: 500; cursor: pointer; transition: transform 0.12s, border-color 0.14s, background 0.14s, opacity 0.14s; }
.btn:hover { border-color: var(--bd2); } .btn:active { transform: scale(0.98); } .btn:disabled { opacity: 0.48; cursor: not-allowed; transform: none; }
.btn.primary { background: var(--cta-bg); border-color: transparent; color: var(--cta-fg); font-weight: 600; }
.badge, .pill { display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; border: 1px solid var(--bd); color: var(--fg2); font-variant-numeric: tabular-nums; }
.badge { min-width: 17px; height: 17px; padding: 0 5px; font-size: 10px; font-weight: 700; background: var(--bg3); }
.badge.ok { color: var(--emerald); border-color: rgba(52,211,153,0.36); background: rgba(52,211,153,0.12); }
.badge.warn { color: var(--amber); border-color: rgba(251,191,36,0.38); background: rgba(251,191,36,0.12); }
.badge.err { color: var(--rose); border-color: rgba(251,113,133,0.38); background: rgba(251,113,133,0.12); }
.badge.cyan { color: var(--cyan); border-color: rgba(56,189,248,0.38); background: rgba(56,189,248,0.12); }
`;

const COCKPIT_CSS = `
html, body { min-height: 100%; background: var(--bg); color: var(--fg); font-family: var(--font); font-size: 12.5px; line-height: 1.45; -webkit-font-smoothing: antialiased; overflow-x: clip; }
.shell, .cockpit-sticky, .pane.active, .mini-tl, .list, .lane, .attn-bar, .agent-stack, .kpi { display: flex; flex-direction: column; }
.shell { gap: 10px; padding: 12px; max-width: 1120px; margin: 0 auto; }
.cockpit-sticky { position: sticky; top: 0; z-index: 45; gap: 6px; padding-top: 2px; background: var(--bg); }
.hud-bar, .usage-strip, .card-head, .attn-row, .row-item, .t-meta, .agent-row, .lane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hud-bar, .usage-strip, .card-head, .attn-row, .row-item, .usage-chips, .hud-right, .attn-actions { flex-wrap: wrap; }
.hud-bar, .usage-strip, .tabs, .card, .canvas-box, .agent-row, .row-item, .tl-row, .kpi, .lane, .t-card, .input, .pre { border: 1px solid var(--bd); }
.hud-bar { padding: 9px 12px; border-radius: 10px; background: var(--glass); backdrop-filter: blur(12px); }
.usage-strip { padding: 5px 10px; border-radius: 8px; background: var(--bg2); font-size: 11px; }
.usage-chips, .hud-right, .attn-actions, .brand, .agent-left, .attn-left, .brand-sub { display: flex; align-items: center; gap: 6px; }
.u-chip, .ring-chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--bd); background: var(--bg3); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.ring-chip { padding: 3px 9px 3px 5px; font-size: 11px; font-weight: 600; }
.u-dot, .live-dot, .status-dot, .attn-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--fg3); }
.u-dot, .live-dot { width: 6px; height: 6px; } .u-dot.active, .live-dot, .status-dot.online, .status-dot.idle, .status-dot.ready, .status-dot.done { background: var(--emerald); }
.u-dot.recent { background: var(--fg2); } .status-dot.working, .status-dot.running { background: var(--amber); }
.status-dot.cooldown, .status-dot.stale, .status-dot.needs_you, .status-dot.blocked, .attn-dot { background: var(--rose); }
.live-dot { animation: pulse 2.2s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.48; transform: scale(0.86); } }
body.dock-mode .shell { max-width: 460px; padding: 8px; gap: 8px; } body.dock-mode .radar-grid { grid-template-columns: 1fr; } body.dock-mode .kpi-row, body.dock-mode .kanban { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.brand-orb { width: 24px; height: 24px; border-radius: 6px; display: grid; place-items: center; background: var(--bg3); border: 1px solid var(--bd2); font-weight: 700; font-size: 12px; }
.brand-title { font-weight: 600; font-size: 13px; } .brand-sub { font-size: 10.5px; color: var(--fg2); }
.ring-svg { width: 20px; height: 20px; transform: rotate(-90deg); } .ring-track { fill: none; stroke: var(--bd); stroke-width: 2.6; }
.ring-fill { fill: none; stroke: var(--emerald); stroke-width: 2.6; stroke-linecap: round; stroke-dasharray: 50.26; stroke-dashoffset: 50.26; transition: stroke-dashoffset 0.55s, stroke 0.25s; }
.tabs { display: flex; align-items: center; gap: 5px; padding: 4px; border-radius: 10px; background: var(--bg2); overflow-x: auto; }
.tab { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--fg2); font-size: 11.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
.tab:hover, .tab.active { color: var(--fg); background: var(--bg3); } .tab.active { border-color: var(--bd2); }
.pane { display: none; animation: paneIn 0.18s ease both; } .pane.active { gap: 10px; }
@keyframes paneIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
.card { border-radius: 12px; background: var(--bg2); padding: 11px 12px; } .card-head { margin-bottom: 9px; } .card-title { font-size: 12.5px; font-weight: 700; } .card-sub { font-size: 11px; color: var(--fg2); }
.radar-grid { display: grid; grid-template-columns: minmax(260px, 1.15fr) minmax(240px, 1fr); gap: 10px; }
.canvas-box { position: relative; border-radius: 9px; background: var(--bg); overflow: hidden; min-height: 258px; }
#fleetCanvas { width: 100%; height: 258px; display: block; cursor: pointer; }
.canvas-overlay { position: absolute; left: 10px; bottom: 8px; right: 10px; display: flex; justify-content: space-between; font-size: 10.5px; color: var(--fg2); pointer-events: none; }
.agent-stack { gap: 5px; max-height: 258px; overflow-y: auto; padding-right: 2px; }
.agent-row, .row-item { padding: 6px 9px; border-radius: 8px; background: var(--bg3); }
.agent-row { cursor: pointer; transition: border-color 0.14s, transform 0.12s; } .agent-row:hover, .agent-row.selected { border-color: var(--bd2); transform: translateX(2px); }
.agent-left, .attn-left { min-width: 0; } .attn-left { flex: 1; }
.pip-bar { display: inline-flex; gap: 2px; flex: none; } .pip { width: 7px; height: 4px; border-radius: 1.5px; background: var(--bd); }
.pip.on { background: var(--fg2); } .pip.on.working { background: var(--amber); } .pip.on.urgent { background: var(--rose); } .pip.on.ready { background: var(--emerald); }
.attn-bar { gap: 6px; padding: 9px 11px; border-radius: 9px; border: 1px solid rgba(239,68,68,0.36); background: rgba(239,68,68,0.06); }
.attn-text, .agent-name, .agent-detail, .tl-agent, .tl-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mini-tl, .list, .lane { gap: 6px; }
.tl-row { display: grid; grid-template-columns: 84px 1fr auto; align-items: center; gap: 8px; padding: 5px 7px; border-radius: 6px; background: var(--bg3); cursor: pointer; }
.tl-row:hover, .t-card:hover { border-color: var(--bd2); } .tl-agent { font-size: 11px; font-weight: 600; }
.tl-track { position: relative; height: 18px; border-radius: 4px; background: var(--bg2); overflow: hidden; display: flex; align-items: center; padding: 0 6px; }
.tl-fill { position: absolute; top: 2px; bottom: 2px; left: 2px; border-radius: 3px; opacity: 0.28; background: var(--emerald); }
.tl-fill.working { background: var(--amber); opacity: 0.36; } .tl-fill.urgent { background: var(--rose); opacity: 0.36; }
.tl-title { position: relative; z-index: 1; font-size: 10.5px; } .tl-state { font-size: 10px; font-family: var(--mono); color: var(--fg2); white-space: nowrap; }
.agent-name { font-weight: 650; font-size: 12px; } .agent-detail { font-size: 10.5px; color: var(--fg2); max-width: 210px; }
.kpi-row, .kanban { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.kpi, .lane { padding: 8px 10px; border-radius: 10px; background: var(--bg3); } .kpi { gap: 2px; }
.kpi-l { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--fg2); font-weight: 600; }
.kpi-v { font-size: 18px; font-weight: 750; font-variant-numeric: tabular-nums; line-height: 1.15; }
.lane { min-height: 140px; } .lane-head { font-size: 11px; font-weight: 700; color: var(--fg2); }
.t-card { padding: 7px 8px; border-radius: 8px; background: var(--bg2); cursor: pointer; }
.t-title { font-weight: 600; font-size: 11.5px; margin-bottom: 3px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.t-meta { font-size: 10px; color: var(--fg2); font-family: var(--mono); }
.search-bar { display: flex; gap: 6px; margin-bottom: 8px; }
.input { flex: 1; height: 29px; padding: 0 9px; border-radius: 7px; background: var(--bg); color: var(--fg); font-size: 12px; } .input:focus { outline: none; border-color: var(--accent); }
.pre { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: var(--bg); font-family: var(--mono); font-size: 11px; color: var(--fg2); max-height: 180px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
.toast { position: fixed; right: 12px; bottom: 12px; z-index: 99; padding: 7px 12px; border-radius: 9px; border: 1px solid var(--bd2); background: var(--bg2); font-size: 11.5px; font-weight: 550; box-shadow: 0 12px 28px -10px rgba(0,0,0,0.65); }
@media (max-width: 720px) { .radar-grid, .kanban { grid-template-columns: 1fr; } .kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (prefers-reduced-motion: reduce) { .live-dot, .pane, .toast { animation: none !important; } .btn, .agent-row, .t-card, .ring-fill { transition: none !important; } }
`;

const STRIP_CSS = `
body { background: transparent; color: var(--fg); font-family: var(--font); font-size: 12px; padding: 4px; overflow-x: clip; }
.strip { border: 1px solid var(--bd); border-radius: 11px; background: var(--bg2); padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.top, .actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 7px; font-weight: 700; } .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--green); box-shadow: 0 0 8px var(--green); }
.pill { font-size: 10.5px; padding: 2px 7px; } .pill.hi { color: var(--green); border-color: rgba(52,211,153,0.35); }
.grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.cell { border: 1px solid var(--bd); border-radius: 8px; background: var(--bg); padding: 6px 8px; }
.lbl { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--fg2); display: block; }
.val { font-size: 13px; font-weight: 700; font-family: var(--mono); }
.route-box { border: 1px solid rgba(129,140,248,0.36); border-radius: 8px; padding: 7px 9px; background: rgba(99,102,241,0.08); display: flex; flex-direction: column; gap: 3px; }
.chips, .btn-row { display: flex; gap: 5px; flex-wrap: wrap; }
.btn.pri { background: var(--accent); border-color: var(--accent); color: #fff; } .btn.cy { color: var(--cyan); border-color: rgba(56,189,248,0.35); }
.status { font-size: 11px; color: var(--fg2); }
`;

const SHARED_CLIENT_JS = `
  const $ = (s) => document.querySelector(s), $$ = (s) => Array.from(document.querySelectorAll(s));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTok = (n) => { const x = Number(n) || 0; return x >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : (x >= 1e3 ? (x / 1e3).toFixed(1) + 'k' : String(x)); };
  const inIframe = window.parent && window.parent !== window;
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = String(txt ?? ''); };
  const setHtml = (sel, html) => { const el = $(sel); if (el) el.innerHTML = html; };
  const showOut = (sel, txt) => { const el = $(sel); if (el) { el.hidden = false; el.textContent = txt; } };
  const badge = (txt, cls = '') => '<span class="badge' + (cls ? ' ' + cls : '') + '">' + esc(txt) + '</span>';
  const rowItem = (left, right = '') => '<div class="row-item"><div>' + left + '</div>' + right + '</div>';
  const mkBtn = (cls, attrs, lbl) => '<button type="button" class="btn' + (cls ? ' ' + cls : '') + '" ' + attrs + '>' + lbl + '</button>';
  const bindClick = (sel, fn, onErr) => $(sel)?.addEventListener('click', async () => { try { await fn(); } catch (err) { onErr?.(err.message); } });

  function createMcpBridge({ idPrefix = '', timeoutMs = 15000, onToolResult, onHostContext, onToolInput } = {}) {
    let seq = 1;
    const pending = new Map();
    const sendNotification = (method, params = {}) => { if (inIframe) window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*'); };
    const sendRequest = (method, params = {}, ms = timeoutMs) => {
      if (!inIframe) return Promise.reject(new Error('Not running inside an MCP App host'));
      const id = idPrefix ? (idPrefix + (++seq)) : (seq++);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Host RPC timeout: ' + method)); }, ms);
        pending.set(id, { resolve, reject, timer });
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
      });
    };
    const applyHostContext = (ctx, onTheme, onLocale) => {
      if (!ctx || typeof ctx !== 'object') return;
      if (ctx.theme === 'light' || ctx.theme === 'dark') { document.documentElement.dataset.theme = ctx.theme; onTheme?.(ctx.theme); }
      for (const [k, v] of Object.entries(ctx.styles?.variables || {})) if (k.startsWith('--') && typeof v === 'string') document.documentElement.style.setProperty(k, v);
      if (typeof ctx.locale === 'string') onLocale?.(ctx.locale);
    };
    const initApp = async ({ name, version, minH, maxH, debounceMs = 0, initMs = timeoutMs, onTheme, onLocale }) => {
      const res = await sendRequest('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name, version }, appCapabilities: {} }, initMs);
      if (res?.hostContext) applyHostContext(res.hostContext, onTheme, onLocale);
      sendNotification('ui/notifications/initialized', {});
      if (typeof ResizeObserver !== 'undefined') {
        let lastH = 0, t = null;
        const emit = () => { const h = Math.max(minH, Math.min(maxH, Math.ceil(document.body.scrollHeight))); if (Math.abs(h - lastH) >= (debounceMs ? 8 : 1)) { lastH = h; sendNotification('ui/notifications/size-changed', { height: h }); } };
        new ResizeObserver(() => { if (!debounceMs) emit(); else { clearTimeout(t); t = setTimeout(emit, debounceMs); } }).observe(document.body);
      }
      return res;
    };
    window.addEventListener('message', (ev) => {
      const msg = ev.source === window.parent ? ev.data : null;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const slot = pending.get(msg.id); if (!slot) return;
        pending.delete(msg.id); clearTimeout(slot.timer);
        if (msg.error) slot.reject(new Error(msg.error.message || 'RPC error')); else slot.resolve(msg.result);
        return;
      }
      if (msg.method === 'ui/notifications/tool-result') {
        const sc = msg.params?.structuredContent || null;
        if (sc) onToolResult?.(sc); else if (msg.params?.content?.[0]?.text) { try { onToolResult?.(JSON.parse(msg.params.content[0].text)); } catch {} }
      } else if (msg.method === 'ui/notifications/host-context-changed') onHostContext?.(msg.params);
      else if (msg.method === 'ui/notifications/tool-input') onToolInput?.(msg.params);
      else if (msg.method === 'ping' && msg.id !== undefined) window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
    });
    return { sendNotification, sendRequest, applyHostContext, initApp };
  }
`;

const COCKPIT_I18N_ROWS = [
  ['tRadar', 'Glance', '总览'], ['tTasks', 'Kanban & Logs', '看板与日志'], ['tMcp', 'MCP Hub', 'MCP 中心'],
  ['tSkills', 'Skills & Rules', '技能与规范'], ['tQueue', 'Merge Queue', '合并队列'], ['tRooms', 'Rooms & Ops', '协作房间'],
  ['fleetTitle', 'Agent Herd', 'Agent 实时状态'], ['tlTitle', 'Activity Timeline', '并行进度时间轴'],
  ['qdTitle', 'Quick Dispatch', '快速派发'], ['qdSub', 'Send a task directly to any agent without leaving your editor.', '不用离开当前窗口，直接把任务发给空闲 Agent。'], ['qdSend', 'Dispatch', '派发'],
  ['mcpTitle', 'MCP Hub & Tool Router', 'MCP 中心与按需工具路由'], ['mcpSub', 'Cross-client config check and on-demand tool search.', '检查各客户端配置一致性，按关键词按需查工具。'],
  ['skTitle', 'Skills & Rules Sync', '跨端技能与规范同步'], ['skSub', 'Keep SKILL.md and AGENTS.md / CLAUDE.md aligned (.bak backups).', '对齐 SKILL.md 与 AGENTS.md / CLAUDE.md，写前自动做 .bak 备份。'],
  ['mqTitle', 'Merge Queue', '串行合并队列'], ['mqSub', 'Dry-run git merge checks before merging branches.', '合代码前先跑预演检查，提前暴露分支冲突。'],
  ['rmTitle', 'Shared Rooms & Ops', '共享协作室与运维'], ['rmSub', 'File claims, room logs, budgets, triggers, and handoff packs.', '文件认领锁、进度日志、预算检查与交接包。'],
  ['kAgents', 'Online Agents', '在线 Agent'], ['kTasks', 'Active / Total', '运行中 / 总任务'], ['kMcp', 'MCP Servers', 'MCP 服务'], ['kQueue', 'Merge Queue', '合并队列'],
];

const DEMO_AGENTS = [
  ['codex', 'Codex', 'desktop-native', 'desktop-native', 'online', 'Active | backend & security', 'working', 'Audit SSRF & /mcp origin checks', 3],
  ['claude', 'Claude Code', 'claude-dual', 'desktop-native', 'online', 'Active | UI & visual systems', 'done', 'Verify sticky sidebar Webview UX', 5],
  ['agy', 'Antigravity', 'desktop-native', 'desktop-native', 'online', 'Active | docs & synthesis', 'needs_you', 'Waiting on OAuth sign-in check', 2],
  ['cursor', 'Cursor IDE', 'generic-cli', 'http', 'idle', 'Connected via Streamable /mcp', 'idle', 'Connected via Streamable /mcp', 5],
];
const STATIC_DEMO_DATA = {
  members: DEMO_AGENTS.map(([member, name, driver, channel, state, detail]) => ({ member, name, driver, channel, state, detail })),
  tasks: [['demo-1', 'codex', 'running', 'Audit SSRF & /mcp origin checks'], ['demo-2', 'claude', 'completed', 'Verify sticky sidebar Webview UX'], ['demo-3', 'agy', 'stalled', 'Waiting on OAuth sign-in check']].map(([task_id, member, state, title]) => ({ task_id, member, state, title })),
  glance: { counts: { needs_you: 1 }, attention_queue: [{ kind: 'needs_input', id: 'demo-3', task_id: 'demo-3', agent: 'agy', one_liner: 'Waiting on OAuth sign-in check' }], herd: DEMO_AGENTS.map(([member, name, , , , , status, one_liner, done]) => ({ member, name, status, one_liner, step_pips: { done, total: 5 } })) },
  workspaces: [{ name: 'collab-hub', path: '/workspace/collab-hub' }], project_dir: '/workspace/collab-hub', self_improve: { health_score: 96 },
  mcp_hub: { summary: { total_servers: 2 }, servers: [{ id: 'collab-hub', transport: 'http' }, { id: 'github', transport: 'stdio' }] },
  skills_hub: { summary: { skills_total: 1 }, skills: [{ name: 'workers-best-practices', canonical_client: 'claude' }], rules: [{ rel_path: 'AGENTS.md', status: 'present', exists: true }] },
  merge_queue: [{ branch_name: 'collab/v3/smart-router', status: 'ready', check_summary: 'Clean merge onto main' }],
  rooms: [{ name: 'v3-launch', active_claims: 2, log_entries: 9, goal: 'Always-on multi-agent cockpit' }], artifacts: [{ name: 'security-audit.md', author: 'codex', bytes: 2480 }],
  budget_summary: { action: 'allow', usage: { global_calls_24h: 0, global_tokens_24h: 0 } }, triggers: [{ trigger_id: 'demo-trg', name: 'nightly-health-check', action: 'doctor', interval_sec: 1800 }],
  consensus: [{ topic: 'Enable cockpit MCP profile by default', status: 'approved' }], live_usage: { totals: { today_tokens: 0, tokens_per_min: 0, est_cost_usd_today: 0, mcp_calls_total: 0 }, agents: [] },
};

function wrapHtmlDoc({ title, favicon = false, css, body, script }) {
  const icon = favicon ? `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='4' fill='%230ea5e9'/%3E%3Ccircle cx='8' cy='8' r='2.6' fill='%23ffffff'/%3E%3C/svg%3E" />\n` : '';
  return `<!doctype html>\n<html lang="en" data-theme="dark">\n<head>\n<meta charset="utf-8" />\n<meta name="viewport" content="width=device-width, initial-scale=1" />\n<title>${title}</title>\n${icon}<style>${SHARED_CSS}${css}</style>\n</head>\n<body>\n${body}\n<script>\n(() => {\n  'use strict';\n${SHARED_CLIENT_JS}${script}\n})();\n</script>\n</body>\n</html>`;
}

const tabBtn = (id, key, lbl, bid, cls = '', act = false) =>
  `<button type="button" class="tab${act ? ' active' : ''}" data-tab="${id}"><span data-i18n="${key}">${lbl}</span> <span class="badge${cls ? ' ' + cls : ''}" id="${bid}">0</span></button>`;
const paneCard = (id, tKey, t, sKey, s, actions, inner) =>
  `<section class="pane" id="pane-${id}"><div class="card"><div class="card-head"><div><div class="card-title" data-i18n="${tKey}">${t}</div><div class="card-sub" data-i18n="${sKey}">${s}</div></div><div style="display:flex;gap:6px;flex-wrap:wrap">${actions}</div></div>${inner}</div></section>`;

/* --------------------- Full 6-Tab MCP App Cockpit HTML -------------------- */

export function buildCockpitAppHtml({ showTaskLogs = true } = {}) {
  const tabsHtml = [
    tabBtn('radar', 'tRadar', 'Fleet Radar', 'bAgents', 'ok', true), tabBtn('tasks', 'tTasks', 'Kanban &amp; Logs', 'bTasks'),
    tabBtn('mcp', 'tMcp', 'MCP Hub', 'bMcp', 'cyan'), tabBtn('skills', 'tSkills', 'Skills &amp; Rules', 'bSkills'),
    tabBtn('queue', 'tQueue', 'Merge Queue', 'bQueue'), tabBtn('rooms', 'tRooms', 'Rooms &amp; Ops', 'bRooms', 'cyan'),
  ].join('');
  const roleOpts = ['researcher', 'reviewer', 'implementer', 'tester'].map((r) => `<option value="${r}">${r}</option>`).join('');

  const body = `<div class="shell">
  <div class="cockpit-sticky">
    <header class="hud-bar">
      <div class="brand"><div class="brand-orb">CH</div><div><div class="brand-title">CollabHub <span class="mono" style="color:var(--fg2)">v${APP_VERSION}</span></div><div class="brand-sub"><span class="live-dot"></span><span id="hostBadge">MCP App | Local Cockpit</span></div></div></div>
      <div class="hud-right">
        <div class="ring-chip" title="Runtime Health Score"><svg class="ring-svg" viewBox="0 0 20 20"><circle class="ring-track" cx="10" cy="10" r="8"/><circle class="ring-fill" id="healthRing" cx="10" cy="10" r="8"/></svg><span id="healthVal">—</span></div>
        <button type="button" class="btn" id="btnRefresh">↻ Sync</button><button type="button" class="btn" id="btnProbe">◎ Probe</button><button type="button" class="btn" id="btnHeal">✚ Heal</button>
        <button type="button" class="btn" id="btnCockpitTheme" title="Toggle theme" aria-label="Toggle theme">☀</button><button type="button" class="btn" id="btnLang">EN/中</button>
        <button type="button" class="btn" id="btnAttachCtx" title="Attach fleet state pill into chat box" hidden>📌 Attach</button><button type="button" class="btn primary" id="btnAskHost" hidden>↗ Send</button>
      </div>
    </header>
    <div class="usage-strip" id="cockpitUsageStrip"><div class="usage-chips" id="cockpitUsageChips"><span class="card-sub">Live usage initializing…</span></div><div class="mono" id="cockpitUsageTotals" style="font-size:10.5px;color:var(--fg2)">0 tok | $0.00</div></div>
  </div>
  <nav class="tabs" role="tablist">${tabsHtml}</nav>
  <section class="pane active" id="pane-radar">
    <div class="attn-bar" id="cockpitAttentionBar" hidden></div>
    <div class="kpi-row" id="kpiRow"></div>
    <div class="radar-grid">
      <div class="canvas-box"><canvas id="fleetCanvas"></canvas><div class="canvas-overlay"><span id="canvasCaption">Click any agent wire or node</span><span class="mono" id="canvasFps">60fps | active only</span></div></div>
      <div class="card" style="padding:9px"><div class="card-head" style="margin-bottom:6px"><div class="card-title" data-i18n="fleetTitle">Agent Herd</div><span class="badge" id="selectedNodePill">all</span></div><div class="agent-stack" id="agentList"></div></div>
    </div>
    <div class="card" id="cockpitTimelineCard" style="padding:9px 11px"><div class="card-head" style="margin-bottom:6px"><div class="card-title" data-i18n="tlTitle">Activity Timeline</div><span class="card-sub" id="tlMeta"></span></div><div class="mini-tl" id="cockpitTimeline"></div></div>
    <div class="card" id="quickDispatchCard">
      <div class="card-head"><div><div class="card-title" data-i18n="qdTitle">In-Host Quick Dispatch</div><div class="card-sub" data-i18n="qdSub">Dispatch directly to background agents without leaving your IDE.</div></div></div>
      <div class="search-bar">
        <select class="input" id="qdMember" aria-label="Target agent" style="max-width:130px"><option value="auto">auto</option></select>
        <select class="input" id="qdRole" aria-label="Dispatch role" style="max-width:120px">${roleOpts}</select>
        <select class="input" id="qdProject" aria-label="Target workspace project" style="max-width:165px"><option value="">Select project…</option></select>
        <input class="input" id="qdPrompt" aria-label="Dispatch goal" placeholder="Enter bounded goal & deliverable…" />
        <button type="button" class="btn primary" id="btnQdSend" style="white-space:nowrap;flex:none" data-i18n="qdSend">Dispatch</button>
      </div>
    </div>
  </section>
  <section class="pane" id="pane-tasks">
    <div class="kanban" id="kanbanGrid"></div>
    <div class="card" id="taskDetailCard" hidden>
      <div class="card-head"><div><div class="card-title" id="tdTitle">Task</div><div class="card-sub mono" id="tdMeta"></div></div><div style="display:flex;gap:6px"><button type="button" class="btn cyan" id="btnTdPoll">Poll</button>${showTaskLogs ? '<button type="button" class="btn" id="btnTdLogs">Live Logs</button>' : ''}<button type="button" class="btn warn" id="btnTdCancel">Cancel</button><button type="button" class="btn" id="btnTdClose" aria-label="Close task details">×</button></div></div>
      <pre class="pre" id="tdBody"></pre>
    </div>
  </section>
  ${paneCard('mcp', 'mcpTitle', 'All-Agent MCP Hub &amp; Meta-MCP Lazy Router', 'mcpSub', 'Zero-secret cross-client drift matrix &amp; on-demand tool discovery.', '<button type="button" class="btn ok" id="btnMcpImportAll">Import All Local MCPs</button><button type="button" class="btn cyan" id="btnMcpScan">Scan Clients</button>', '<div class="search-bar"><input class="input" id="mcpSearchInput" placeholder="Meta-MCP find tools (e.g. git, search, worktree)…" /><button type="button" class="btn primary" id="btnMcpSearch">Find Tools</button></div><div class="list" id="mcpToolHits" style="margin-bottom:8px"></div><div class="list" id="mcpServerList"></div>')}
  ${paneCard('skills', 'skTitle', 'Cross-Agent Skills &amp; Rules Sync', 'skSub', 'SKILL.md &amp; AGENTS.md / CLAUDE.md / GEMINI.md drift inspection with Dry-Run + .bak sync.', '<button type="button" class="btn cyan" id="btnSkScan">Rescan</button>', '<div class="list" id="skillsList"></div><pre class="pre" id="skillsDiffOut" hidden></pre>')}
  ${paneCard('queue', 'mqTitle', 'Serialized Agent Merge Queue', 'mqSub', 'Zero-mutation speculative git merge-tree conflict detection.', '<button type="button" class="btn cyan" id="btnMqValidate">Speculative Check</button><button type="button" class="btn warn" id="btnMqProcess">Process Queue</button>', '<div class="list" id="mqList"></div>')}
  ${paneCard('rooms', 'rmTitle', 'Living Shared Rooms &amp; Multi-Agent Ops', 'rmSub', 'SQLite + CLAIMS.md/ROOM-LOG.md dual-layer rooms, Artifacts, Budgets, Consensus &amp; Triggers.', '<button type="button" class="btn cyan" id="btnGenHandoff">Handoff Pack</button><button type="button" class="btn warn" id="btnReconcileStale">Clean Stale</button>', '<div class="search-bar"><input class="input" id="rmNameInput" placeholder="New room name (e.g. sprint-v22)…" style="max-width:190px" /><input class="input" id="rmGoalInput" placeholder="Room goal…" /><button type="button" class="btn primary" id="btnRmCreate">Create Room</button></div><div class="list" id="roomsList" style="margin-bottom:8px"></div><div class="list" id="opsSummaryList"></div><pre class="pre" id="opsOut" hidden></pre>')}
</div><div class="toast" id="toast" hidden></div>`;

  const script = `
  let lang = (() => { try { const q = new URLSearchParams(location.search).get('lang'); return (q === 'en' || q === 'zh') ? q : ((navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'); } catch { return 'en'; } })();
  const STR = { en: {}, zh: {} };
  for (const [k, e, z] of ${JSON.stringify(COCKPIT_I18N_ROWS)}) { STR.en[k] = e; STR.zh[k] = z; }
  const tr = (k) => STR[lang]?.[k] || STR.en[k] || k;
  const parseHealth = (d) => { const r = d?.self_improve?.health_score; return r != null && r !== '' && Number.isFinite(Number(r)) ? Math.max(0, Math.min(100, Number(r))) : null; };
  const appState = {
    mode: 'standalone', hostCaps: {}, selectedAgent: null, selectedTask: null, projectDir: '', workspaces: [],
    data: { members: [], tasks: [], worktrees: [], merge_queue: [], mcp_hub: null, skills_hub: null, self_improve: { health_score: null }, workspaces: [], rooms: [], artifacts: [], budget_summary: null, triggers: [], consensus: [] },
  };
  let toastTimer = null;
  function showToast(msg) { const el = $('#toast'); if (!el) return; el.textContent = String(msg || ''); el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 3200); }
  const onClick = (sel, fn) => bindClick(sel, fn, showToast);
  const fleetTelemetry = (withUsage) => {
    const d = appState.data, h = parseHealth(d), online = (d.members || []).filter((m) => ['online', 'idle'].includes(m.state)).map((m) => m.member).join(', ') || 'none';
    const active = (d.tasks || []).filter((t) => t.state === 'running').length, tot = d.live_usage?.totals || {};
    return withUsage
      ? '[CollabHub Live Context] Health=' + (h === null ? '—' : h + '/100') + ' | Online=' + online + ' | Today=' + fmtTok(tot.today_tokens || 0) + ' tok ($' + Number(tot.est_cost_usd_today || 0).toFixed(2) + ') | Active Tasks=' + active
      : '[CollabHub Cockpit] Online agents: ' + online + ' | Health: ' + (h === null ? '—' : h + '/100') + ' | Active tasks: ' + active;
  };
  const onHostLocale = (loc) => { if (loc.toLowerCase().startsWith('en')) { lang = 'en'; applyI18n(); } };
  const bridge = createMcpBridge({ onToolResult: (sc) => ingestPayload(sc), onHostContext: (ctx) => bridge.applyHostContext(ctx, () => drawFleetCanvas(), onHostLocale), onToolInput: (p) => { if (p?.arguments?.tab) switchTab(p.arguments.tab); } });
  const sendRpcRequest = bridge.sendRequest;

  function ingestPayload(sc) {
    if (!sc || typeof sc !== 'object') return;
    const d = appState.data;
    for (const k of ['members', 'tasks', 'worktrees', 'merge_queue', 'rooms', 'artifacts', 'triggers', 'consensus']) if (Array.isArray(sc[k])) d[k] = sc[k];
    for (const k of ['glance', 'mcp_hub', 'skills_hub', 'self_improve', 'live_usage', 'budget_summary']) if (sc[k]) d[k] = sc[k];
    if (sc.mcp_hub_summary && !d.mcp_hub) d.mcp_hub_summary = sc.mcp_hub_summary;
    if (Array.isArray(sc.workspaces)) appState.workspaces = sc.workspaces;
    if (sc.project_dir) appState.projectDir = sc.project_dir;
    if (!appState.projectDir && appState.workspaces.length) appState.projectDir = appState.workspaces[0].path || '';
    if (sc.initial_tab) switchTab(sc.initial_tab);
    renderAll();
  }

  async function callServer(name, args = {}) {
    if (appState.mode === 'mcp-app') {
      const res = await sendRpcRequest('tools/call', { name, arguments: args });
      if (res?.isError) throw new Error(res.content?.[0]?.text || 'Tool call failed');
      if (res?.structuredContent) return res.structuredContent;
      try { return JSON.parse(res?.content?.[0]?.text || '{}'); } catch { return res; }
    }
    if (appState.isStaticDemo) {
      if (name === 'collab_cockpit_state' || name === 'collab_roster') return appState.data;
      if (name === 'collab_mcp_find_tools') {
        const q = String(args.query || '').toLowerCase(), demo = [{ server_id: 'collab-hub', tool_name: 'collab_plan', description: 'Smart dispatch planner' }, { server_id: 'github', tool_name: 'create_pull_request', description: 'Open PR from worktree' }];
        return { matches: q ? demo.filter((t) => (t.tool_name + ' ' + t.description).toLowerCase().includes(q)) : demo };
      }
      return name === 'collab_handoff_pack' ? { markdown: '# CollabHub Demo Handoff Pack\\n- Active Room: v3-launch' } : { ok: true, demo_preview: true, action: name };
    }
    const getStrict = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
    const getSoft = (u, fb) => fetch(u).then((r) => (r.ok ? r.json() : fb)).catch(() => fb);
    async function postJsonStrict(url, payload) {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' }, body: JSON.stringify(payload) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data?.error) throw new Error(data?.error || ('HTTP ' + r.status));
      return data;
    }
    if (name === 'collab_cockpit_state' || name === 'collab_roster') {
      const [ov, mcp, sk, ws, rm, art, bud, trg, con] = await Promise.all([
        getStrict('/api/overview'),
        ...[['/api/mcp-hub', null], ['/api/skills-hub', null], ['/api/workspaces', null], ['/api/rooms', { rooms: [] }], ['/api/artifacts?limit=20', { artifacts: [] }], ['/api/budget', { evaluation: null }], ['/api/triggers', { triggers: [] }], ['/api/consensus?limit=12', { rounds: [] }]].map(([u, fb]) => getSoft(u, fb)),
      ]);
      return { ...ov, mcp_hub: mcp, skills_hub: sk, workspaces: ws?.projects || [], rooms: rm?.rooms || [], artifacts: art?.artifacts || [], budget_summary: bud?.evaluation || null, triggers: trg?.triggers || [], consensus: con?.rounds || [] };
    }
    if (name === 'collab_task_resolve') return postJsonStrict('/api/tasks/resolve', args);
    if (name === 'collab_mcp_find_tools') return getStrict('/api/mcp-hub/tools?q=' + encodeURIComponent(args.query || ''));
    const routes = {
      'collab_self_heal': ['/api/system/self-heal', args], 'collab_self_heal:reconcile_stale': ['/api/tasks/reconcile-stale', args],
      'collab_mcp_hub:probe': ['/api/mcp-hub/probe', { id: args.id }], 'collab_mcp_hub:import': ['/api/mcp-hub/import', { id: args.id }],
      'collab_merge_queue:validate': ['/api/merge-queue/validate', {}], 'collab_merge_queue:process': ['/api/merge-queue/process', args],
      'collab_room:create': ['/api/rooms/create', args], 'collab_handoff_pack': ['/api/handoff-pack', args], 'collab_triggers:run': ['/api/triggers/run', args],
      'collab_dispatch': ['/api/tasks/dispatch', { ...args, async: true }], 'collab_poll': ['/api/tasks/poll', { task_id: args.task_id, wait_sec: args.wait_sec ?? 0 }],
      'collab_cancel': ['/api/tasks/cancel', { task_id: args.task_id, reason: args.reason }],
      'collab_skills_hub:sync_skill': ['/api/skills-hub/sync-skill', { skill_name: args.skill_name, source_client: args.source_client, confirmed: false }],
      'collab_approvals_decide': [args.decision === 'approve' ? '/api/approvals/resume' : '/api/approvals/decide', { approval_id: args.approval_id, decision: args.decision, decided_by: 'operator' }],
    };
    const hit = routes[args.action ? name + ':' + args.action : name] || routes[name];
    if (hit) return postJsonStrict(hit[0], hit[1]);
    throw new Error('Action requires live MCP App host');
  }

  /* 60fps HTML5 Canvas Neural Fleet Constellation */
  const reducedMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const nodePositions = [];
  let animPhase = 0, rafId = null, activeTab = 'radar';
  const shouldAnimate = () => !reducedMotion && !document.hidden && activeTab === 'radar';
  const syncCanvasBadge = () => setText('#canvasFps', shouldAnimate() ? '60fps | live' : (reducedMotion ? 'reduced-motion' : 'static | paused'));
  const scheduleCanvas = () => { if (rafId === null && shouldAnimate()) rafId = requestAnimationFrame(() => { rafId = null; drawFleetCanvas(); }); };
  document.addEventListener('visibilitychange', () => { syncCanvasBadge(); if (shouldAnimate()) scheduleCanvas(); });
  const colorForState = (st) => (st === 'online' || st === 'idle' ? '#22c55e' : (st === 'busy' || st === 'running' ? '#f59e0b' : (st === 'cooldown' || st === 'stale' ? '#ef4444' : '#62666d')));

  function drawFleetCanvas() {
    const canvas = $('#fleetCanvas'); if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = canvas.clientWidth || 420, h = canvas.clientHeight || 235;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    const isLight = document.documentElement.dataset.theme === 'light', members = (appState.data.members || []).slice(0, 6), tasks = appState.data.tasks || [];
    const activeBy = new Set(tasks.filter((t) => ['running', 'dispatched', 'dispatching'].includes(t.state)).map((t) => t.member));
    const urgentBy = new Set(tasks.filter((t) => ['stalled', 'uncertain', 'needs_input'].includes(t.state)).map((t) => t.member));
    nodePositions.length = 0;
    const hubX = Math.max(20, w * 0.08), hubY = h * 0.48, hubW = 74, hubH = 38, rightX = Math.max(hubX + hubW + 40, w - 186), boxW = Math.min(168, Math.max(108, w - rightX - 14)), boxH = 26;
    const count = Math.max(1, members.length), spanY = Math.min(h - 46, count * 34), startY = Math.max(18, (h - spanY) * 0.45), stepY = count > 1 ? (spanY - boxH) / (count - 1) : 0;
    const rrect = (x, y, rw, rh, r, fill, stroke, lw = 1) => { ctx.beginPath(); ctx.roundRect(x, y, rw, rh, r); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); } };
    const dot = (x, y, r, fill) => { ctx.fillStyle = fill; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); };
    members.forEach((m, i) => {
      const ny = count === 1 ? hubY - boxH / 2 : startY + i * stepY, midY = ny + boxH / 2, sx = hubX + hubW, cx = sx + (rightX - sx) * 0.45;
      const busy = activeBy.has(m.member), urg = urgentBy.has(m.member) || m.state === 'cooldown', sel = appState.selectedAgent === m.member;
      nodePositions.push({ m, x: rightX + boxW / 2, y: midY, r: Math.max(boxW / 2, 22) });
      ctx.strokeStyle = urg ? '#ef4444' : (busy ? '#f59e0b' : (sel ? '#5e6ad2' : (isLight ? 'rgba(17,17,19,0.16)' : 'rgba(255,255,255,0.14)')));
      ctx.lineWidth = (busy || urg || sel) ? 1.8 : 1;
      ctx.beginPath(); ctx.moveTo(sx, hubY); ctx.lineTo(cx, hubY); ctx.lineTo(cx, midY); ctx.lineTo(rightX, midY); ctx.stroke();
      if (!reducedMotion && (busy || urg)) {
        const s1 = Math.abs(cx - sx), s2 = Math.abs(midY - hubY), s3 = Math.abs(rightX - cx), d = ((animPhase * 0.52 + i * 0.23) % 1) * (s1 + s2 + s3 || 1);
        dot(d <= s1 ? sx + d : (d <= s1 + s2 ? cx : cx + (d - s1 - s2)), d <= s1 ? hubY : (d <= s1 + s2 ? hubY + (midY >= hubY ? 1 : -1) * (d - s1) : midY), 3, urg ? '#ef4444' : '#f59e0b');
      }
      rrect(rightX, ny, boxW, boxH, 6, isLight ? '#fafafa' : '#16161a', sel ? '#5e6ad2' : (isLight ? 'rgba(17,17,19,0.14)' : 'rgba(255,255,255,0.12)'), sel ? 1.5 : 1);
      dot(rightX + 12, midY, 3.5, urg ? '#ef4444' : (busy ? '#f59e0b' : colorForState(m.state)));
      ctx.fillStyle = isLight ? '#111113' : '#f7f8f8'; ctx.font = '600 11px ui-sans-serif, -apple-system, Segoe UI, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      let label = String(m.name || m.member || ''), maxW = Math.max(40, boxW - 28);
      if (ctx.measureText(label).width > maxW) { while (label.length > 3 && ctx.measureText(label + '...').width > maxW) label = label.slice(0, -1); label += '...'; }
      ctx.fillText(label, rightX + 21, midY + 0.5);
    });
    rrect(hubX, hubY - hubH / 2, hubW, hubH, 8, isLight ? '#111113' : '#f7f8f8');
    ctx.fillStyle = isLight ? '#ffffff' : '#09090b'; ctx.font = '700 10.5px ui-monospace, Consolas, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('ROUTER', hubX + hubW / 2, hubY + 0.5);
    syncCanvasBadge();
    if (shouldAnimate()) { animPhase += 0.025; scheduleCanvas(); }
  }

  function applyI18n() { $$('[data-i18n]').forEach((el) => { el.textContent = tr(el.getAttribute('data-i18n')); }); renderAll(); }
  function switchTab(id) {
    activeTab = ['radar', 'tasks', 'mcp', 'skills', 'queue', 'rooms'].includes(id) ? id : 'radar';
    $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === activeTab));
    $$('.pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + activeTab));
    syncCanvasBadge(); if (activeTab === 'radar') drawFleetCanvas();
  }

  function renderAttention(d, tasks) {
    const box = $('#cockpitAttentionBar'); if (!box) return;
    const queue = Array.isArray(d.glance?.attention_queue) && d.glance.attention_queue.length ? d.glance.attention_queue
      : tasks.filter((t) => ['stalled', 'uncertain', 'needs_input'].includes(t.state)).map((t) => ({ kind: t.state === 'needs_input' ? 'needs_input' : 'stalled_task', id: t.task_id, task_id: t.task_id, agent: t.member, one_liner: t.error_message || t.title || t.task_id }));
    if (!queue.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    const top = queue[0], kind = String(top.kind || '').toLowerCase(), id = top.id || top.task_id || '', tid = top.task_id || '';
    const btns = kind === 'approval'
      ? mkBtn('primary', 'data-ck-attn="approve" data-ck-kind="approval" data-ck-id="' + esc(id) + '"', lang === 'zh' ? '批准' : 'Approve') + mkBtn('', 'data-ck-attn="reject" data-ck-kind="approval" data-ck-id="' + esc(id) + '"', lang === 'zh' ? '拒绝' : 'Reject')
      : (kind === 'needs_input' ? mkBtn('primary', 'data-ck-attn="resolve" data-ck-kind="needs_input" data-ck-id="' + esc(tid || id) + '"', lang === 'zh' ? '接管完成' : 'Done')
        : ((kind === 'cooldown_ready' && tid ? mkBtn('primary', 'data-ck-inspect="' + esc(tid) + '"', lang === 'zh' ? '查看并重试' : 'Inspect & Retry') : '') + mkBtn('', 'data-ck-attn="resolve" data-ck-kind="' + esc(kind) + '" data-ck-id="' + esc(tid || id) + '"', lang === 'zh' ? '忽略' : 'Dismiss')));
    const inspect = (kind !== 'cooldown_ready' && tid) ? mkBtn('', 'data-ck-inspect="' + esc(tid) + '"', lang === 'zh' ? '查看' : 'Inspect') : '';
    box.innerHTML = '<div class="attn-row"><div class="attn-left"><span class="attn-dot"></span><strong>[' + esc(top.agent || 'system') + ']</strong><span class="attn-text">' + esc(top.one_liner || '') + '</span>' + (queue.length > 1 ? badge('+' + (queue.length - 1), 'warn') : '') + '</div><div class="attn-actions">' + btns + inspect + '</div></div>';
  }

  function renderAll() {
    const d = appState.data, members = d.members || [], tasks = d.tasks || [], mq = d.merge_queue || [], mcpServers = d.mcp_hub?.servers || [];
    const mcpCount = d.mcp_hub?.summary?.total_servers ?? d.mcp_hub_summary?.servers_count ?? mcpServers.length;
    const online = members.filter((m) => ['online', 'idle'].includes(m.state)).length, running = tasks.filter((t) => ['running', 'dispatched', 'dispatching'].includes(t.state)).length;
    const health = parseHealth(d), ring = $('#healthRing');
    if (ring) { ring.style.strokeDashoffset = String(health === null ? 50.26 : 50.26 * (1 - health / 100)); ring.style.stroke = health === null ? 'var(--fg3)' : (health >= 85 ? 'var(--emerald)' : (health >= 65 ? 'var(--amber)' : 'var(--rose)')); }
    setText('#healthVal', health === null ? '—' : health); setText('#bAgents', online + '/' + members.length); setText('#bTasks', tasks.length); setText('#bMcp', mcpCount); setText('#bSkills', d.skills_hub?.summary?.skills_total ?? 0); setText('#bQueue', mq.length); setText('#bRooms', (d.rooms || []).length);
    setHtml('#kpiRow', [[tr('kAgents'), online + ' / ' + members.length, 'var(--emerald)'], [tr('kTasks'), running + ' / ' + tasks.length, running ? 'var(--cyan)' : 'var(--fg)'], [tr('kMcp'), mcpCount, 'var(--accent)'], [tr('kQueue'), mq.length, mq.some((q) => q.status === 'conflict') ? 'var(--rose)' : 'var(--fg)']].map(([l, v, c]) => '<div class="kpi"><span class="kpi-l">' + esc(l) + '</span><span class="kpi-v" style="color:' + c + '">' + esc(v) + '</span></div>').join(''));
    const lu = d.live_usage || {}, tot = lu.totals || {};
    setHtml('#cockpitUsageChips', (lu.agents || []).slice(0, 6).map((a) => '<span class="u-chip"><span class="u-dot ' + esc(a.status) + '"></span><strong>' + esc(a.name) + '</strong><span class="mono">' + esc(fmtTok(a.today_tokens || a.total_7d_tokens)) + '</span></span>').join('') || '<span class="card-sub">Connect any AI client to stream live usage</span>');
    setText('#cockpitUsageTotals', fmtTok(tot.today_tokens || 0) + ' today | ' + fmtTok(tot.tokens_per_min || 0) + '/m | $' + Number(tot.est_cost_usd_today || 0).toFixed(2) + ' | ' + (tot.mcp_calls_total || 0) + ' calls');

    renderAttention(d, tasks);
    const herdBy = new Map((Array.isArray(d.glance?.herd) ? d.glance.herd : []).map((h) => [String(h.member || '').toLowerCase(), h]));
    setText('#selectedNodePill', appState.selectedAgent || 'all');
    setHtml('#agentList', members.map((m) => {
      const h = herdBy.get(String(m.member || '').toLowerCase()), st = h ? h.status : m.state;
      const done = h?.step_pips?.done ?? (['online', 'idle'].includes(m.state) ? 5 : 1), totP = Math.max(1, h?.step_pips?.total ?? 5);
      const cls = st === 'working' ? 'working' : (st === 'needs_you' || st === 'blocked' ? 'urgent' : 'ready');
      const pips = Array.from({ length: totP }, (_, pi) => '<span class="pip' + (pi < done ? (' on ' + cls) : '') + '"></span>').join('');
      return '<div class="agent-row' + (appState.selectedAgent === m.member ? ' selected' : '') + '" data-sel-agent="' + esc(m.member) + '"><div class="agent-left"><span class="status-dot ' + esc(st) + '"></span><div style="min-width:0"><div class="agent-name">' + esc(m.name || m.member) + '</div><div class="agent-detail">' + esc(h ? h.one_liner : (m.detail || m.channel || '')) + '</div></div></div><span class="pip-bar" aria-label="' + done + '/' + totP + '">' + pips + '</span></div>';
    }).join('') || '<div class="card-sub">No agents probed yet.</div>');

    const tl = tasks.slice(0, 6);
    setText('#tlMeta', tl.length ? (tl.length + (lang === 'zh' ? ' 条近期记录' : ' recent')) : '');
    setHtml('#cockpitTimeline', tl.map((t) => {
      const busy = ['running', 'dispatching', 'dispatched'].includes(t.state), urg = ['stalled', 'uncertain', 'needs_input', 'failed'].includes(t.state);
      return '<div class="tl-row" data-ck-inspect="' + esc(t.task_id) + '"><span class="tl-agent">' + esc(t.member || 'auto') + '</span><div class="tl-track"><div class="tl-fill ' + (urg ? 'urgent' : (busy ? 'working' : '')) + '" style="width:' + (busy ? 62 : (urg ? 45 : 88)) + '%"></div><span class="tl-title">' + esc(t.title || t.task_id) + '</span></div><span class="tl-state">' + esc(t.state) + '</span></div>';
    }).join('') || '<div class="card-sub">' + (lang === 'zh' ? '暂无运行中或近期任务。' : 'No recent task timeline.') + '</div>');

    const qdSel = $('#qdMember'), qdProj = $('#qdProject');
    if (qdSel) { const cur = qdSel.value || 'auto'; qdSel.innerHTML = '<option value="auto">auto (smart)</option>' + members.filter((m) => m.driver !== 'desktop-native').map((m) => '<option value="' + esc(m.member) + '">' + esc(m.member) + ' (' + esc(m.state) + ')</option>').join(''); qdSel.value = cur; }
    if (qdProj) {
      const curP = qdProj.value || appState.projectDir || '', ws = Array.isArray(appState.workspaces) ? appState.workspaces : [];
      const opts = ws.map((w) => '<option value="' + esc(w.path) + '">' + esc(w.name || w.path) + '</option>');
      if (appState.projectDir && !ws.some((w) => w.path === appState.projectDir)) opts.unshift('<option value="' + esc(appState.projectDir) + '">' + esc(appState.projectDir.split(/[\\\\/]/).filter(Boolean).pop() || appState.projectDir) + '</option>');
      qdProj.innerHTML = opts.length ? opts.join('') : '<option value="">No workspace project detected</option>';
      qdProj.value = (curP && Array.from(qdProj.options).some((o) => o.value === curP)) ? curP : (qdProj.options[0]?.value || '');
    }
    if ($('#btnQdSend') && !dispatchInFlight) $('#btnQdSend').disabled = !($('#qdProject')?.value || appState.projectDir);

    const lanes = [['Queued', ['created', 'dispatching', 'dispatched']], ['Running', ['running']], ['Attention', ['stalled', 'uncertain', 'needs_input']], ['Done', ['completed', 'failed', 'cancelled', 'rerouted']]];
    setHtml('#kanbanGrid', lanes.map(([label, states]) => {
      const list = tasks.filter((t) => states.includes(t.state)).slice(0, 8);
      return '<div class="lane"><div class="lane-head"><span>' + label + '</span>' + badge(list.length) + '</div>' + list.map((t) => '<div class="t-card" data-open-task="' + esc(t.task_id) + '"><div class="t-title">' + esc(t.title || t.task_id) + '</div><div class="t-meta"><span>' + esc(t.member) + '</span><span>' + esc(t.state) + '</span></div></div>').join('') + '</div>';
    }).join(''));
    setHtml('#mcpServerList', mcpServers.map((s) => rowItem('<strong>' + esc(s.id) + '</strong> ' + badge(s.transport) + ' ' + Object.entries(s.client_presence || {}).map(([c, st]) => badge(c + ':' + st, st === 'present' ? 'ok' : (st === 'drifted' ? 'warn' : ''))).join(' '), mkBtn('cyan', 'data-probe-mcp="' + esc(s.id) + '"', 'Probe'))).join('') || '<div class="card-sub">Click "Scan Clients" to inspect local MCP servers.</div>');
    setHtml('#skillsList', [
      ...(d.skills_hub?.skills || []).map((sk) => rowItem('<strong>SKILL: ' + esc(sk.name) + '</strong> <span class="card-sub">' + esc(sk.description || '') + '</span>', mkBtn('cyan', 'data-sync-skill="' + esc(sk.name) + '::' + esc(sk.canonical_client) + '"', 'Dry-Run Sync'))),
      ...(d.skills_hub?.rules || []).map((r) => rowItem('<strong class="mono">' + esc(r.rel_path) + '</strong> ' + badge(r.status, r.status === 'present' ? 'ok' : (r.status === 'drifted' ? 'warn' : '')), r.exists ? mkBtn('', 'data-open-file="' + esc(r.rel_path) + '"', 'Open in Pane') : '')),
    ].join('') || '<div class="card-sub">Click "Rescan" to inspect cross-agent Skills &amp; Rules.</div>');
    setHtml('#mqList', mq.map((q, idx) => rowItem(badge('#' + (idx + 1)) + ' <strong class="mono">' + esc(q.branch_name) + '</strong> ' + badge(q.status, q.status === 'ready' || q.status === 'merged' ? 'ok' : (q.status === 'conflict' ? 'err' : 'warn')) + '<div class="card-sub">' + esc(q.check_summary || q.head_sha?.slice(0, 10) || '') + '</div>')).join('') || '<div class="card-sub">Merge Queue is empty.</div>');
    setHtml('#roomsList', (d.rooms || []).map((rm) => rowItem('<strong class="mono">' + esc(rm.name) + '</strong> ' + badge((rm.active_claims || 0) + ' claims', 'ok') + ' ' + badge((rm.log_entries || 0) + ' logs') + '<div class="card-sub">' + esc(rm.goal || rm.room_dir || '') + '</div>')).join('') || '<div class="card-sub">No Shared Rooms yet. Create one above.</div>');
    const arts = d.artifacts || [], bud = d.budget_summary, trgs = d.triggers || [], cons = d.consensus || [];
    setHtml('#opsSummaryList', [
      rowItem('<strong>Budget 24h</strong> ' + badge(bud?.action || 'allow', bud?.action === 'block' ? 'err' : (bud?.action === 'warn' ? 'warn' : 'ok')), '<span class="mono">calls=' + esc(bud?.usage?.global_calls_24h ?? 0) + ' | tokens=' + esc(bud?.usage?.global_tokens_24h ?? 0) + '</span>'),
      rowItem('<strong>Artifact Vault</strong> ' + badge(arts.length, 'cyan'), '<span class="card-sub">' + esc(arts.slice(0, 3).map((a) => a.name).join(', ') || 'empty') + '</span>'),
      rowItem('<strong>Consensus Rounds</strong> ' + badge(cons.length), '<span class="card-sub">' + esc(cons[0] ? (cons[0].topic + ' → ' + (cons[0].verdict?.decision || cons[0].status)) : 'none') + '</span>'),
      ...trgs.map((t) => rowItem('<strong>Trigger: ' + esc(t.name) + '</strong> ' + badge(t.action) + '<div class="card-sub">' + esc(t.last_summary || ('every ' + (t.interval_sec || '-') + 's')) + '</div>', mkBtn('cyan', 'data-run-trigger="' + esc(t.trigger_id) + '"', 'Run Now'))),
    ].join(''));
    if (reducedMotion) drawFleetCanvas();
  }

  /* Interactions */
  $$('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  $('#btnCockpitTheme')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.classList.add('theme-switching'); document.documentElement.dataset.theme = next;
    try { localStorage.setItem('collabhub.theme', next); } catch {}
    setText('#btnCockpitTheme', next === 'light' ? '☾' : '☀'); drawFleetCanvas();
    requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.remove('theme-switching')));
  });
  $('#btnLang').addEventListener('click', () => { lang = lang === 'zh' ? 'en' : 'zh'; applyI18n(); });
  $('#fleetCanvas').addEventListener('click', (e) => {
    const r = e.target.getBoundingClientRect(), hit = nodePositions.find((np) => Math.hypot(np.x - (e.clientX - r.left), np.y - (e.clientY - r.top)) <= np.r + 6);
    if (!hit) return;
    appState.selectedAgent = appState.selectedAgent === hit.m.member ? null : hit.m.member;
    if (appState.selectedAgent && $('#qdMember') && hit.m.driver !== 'desktop-native') $('#qdMember').value = appState.selectedAgent;
    renderAll(); showToast('Focused agent: ' + (appState.selectedAgent || 'all'));
  });
  async function refreshState() { try { ingestPayload(await callServer('collab_cockpit_state', {})); showToast(lang === 'zh' ? '驾驶舱数据已同步' : 'Cockpit synced'); } catch (err) { showToast(err.message); } }
  onClick('#btnRefresh', refreshState); onClick('#btnMcpScan', refreshState); onClick('#btnSkScan', refreshState);
  onClick('#btnProbe', async () => { showToast(lang === 'zh' ? '正在探活全舰队…' : 'Probing fleet…'); await callServer('collab_roster', {}); await refreshState(); });

  const CONFIRM_MIN_AGE_MS = ${CONFIRM_MIN_AGE_MS}, CONFIRM_WINDOW_MS = ${CONFIRM_WINDOW_MS};
  const armConfirm = ${armConfirm.toString()};
  const confirmVerdict = ${confirmVerdict.toString()};
  let healArm = null, healArmTimer = null;
  function disarmHeal() { clearTimeout(healArmTimer); healArm = healArmTimer = null; $('#btnHeal').textContent = '✚ Heal'; }
  $('#btnHeal').addEventListener('click', async () => {
    const verdict = confirmVerdict(healArm, 'self-heal', Date.now());
    if (verdict === 'early') return;
    disarmHeal();
    try {
      if (verdict !== 'ready') {
        const res = await callServer('collab_self_heal', { apply: false });
        const count = (res.actions_taken || res.actions || []).length;
        if (count === 0) { showToast('Health ' + (res.before_score ?? '—') + '/100 | No healable issues'); return; }
        healArm = armConfirm('self-heal', Date.now(), 5000);
        $('#btnHeal').textContent = 'Confirm Heal?';
        clearTimeout(healArmTimer);
        healArmTimer = setTimeout(disarmHeal, 5000);
        showToast('Preview: ' + (res.before_score ?? '—') + ' → ' + (res.after_score ?? '—') + ' (' + count + ' healable) | Click again within 5s to apply');
        return;
      }
      const applied = await callServer('collab_self_heal', { apply: true });
      showToast('Healed: ' + (applied.before_score ?? '—') + ' → ' + (applied.after_score ?? '—'));
      await refreshState();
    } catch (err) { showToast(err.message); }
  });
  $('#btnAskHost').addEventListener('click', async () => {
    try { await sendRpcRequest('ui/message', { role: 'user', content: [{ type: 'text', text: fleetTelemetry(false) }] }); showToast('Sent fleet telemetry to host chat'); }
    catch (err) { showToast(err.message); }
  });

  let dispatchInFlight = false;
  onClick('#btnQdSend', async () => {
    if (dispatchInFlight) return;
    const prompt = ($('#qdPrompt')?.value || '').trim(), projectDir = ($('#qdProject')?.value || appState.projectDir || '').trim();
    if (!projectDir) return showToast('Select a target project directory first');
    if (!prompt) return showToast('Enter a prompt first');
    dispatchInFlight = true; if ($('#btnQdSend')) $('#btnQdSend').disabled = true;
    const clientTaskId = 'ck_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    try {
      const res = await callServer('collab_dispatch', { task_id: clientTaskId, member: $('#qdMember')?.value || 'auto', role: $('#qdRole')?.value || 'researcher', project_dir: projectDir, title: prompt.slice(0, 60), prompt, auto_fallback: true });
      $('#qdPrompt').value = ''; showToast('Dispatched: ' + (res.task_id || res.task?.task_id || clientTaskId)); await refreshState();
    } finally { dispatchInFlight = false; if ($('#btnQdSend')) $('#btnQdSend').disabled = !($('#qdProject')?.value || appState.projectDir); }
  });
  onClick('#btnMcpImportAll', async () => { showToast('Importing local MCP servers…'); const r = await callServer('collab_mcp_hub', { action: 'import' }); showToast('Imported ' + (r.imported?.length ?? r.imported_count ?? 0) + ' MCP server(s)'); await refreshState(); });
  onClick('#btnMcpSearch', async () => {
    const r = await callServer('collab_mcp_find_tools', { query: ($('#mcpSearchInput')?.value || '').trim(), limit: 15 });
    setHtml('#mcpToolHits', (r.matches || []).map((m) => rowItem('<code class="mono" style="color:var(--cyan)">' + esc(m.tool_name) + '</code> ' + badge(m.server_id) + '<div class="card-sub">' + esc(m.description || '') + '</div>')).join('') || '<div class="card-sub">No cached tools matched. Probe a server below first.</div>');
  });
  onClick('#btnMqValidate', async () => { const r = await callServer('collab_merge_queue', { action: 'validate' }); if (r.queue) appState.data.merge_queue = r.queue; renderAll(); showToast('Speculative merge-tree check complete'); });
  onClick('#btnGenHandoff', async () => { const r = await callServer('collab_handoff_pack', { project_dir: appState.projectDir, save_artifact: true }); showOut('#opsOut', r.markdown || JSON.stringify(r, null, 2)); showToast('Handoff Pack generated (' + (r.bytes || 0) + 'B)'); await refreshState(); });

  function bindTwoStep(sel, idleTxt, confirmTxt, ms, getKey, preview, commit) {
    let arm = null, timer = null, payload = null;
    const reset = () => { clearTimeout(timer); arm = timer = payload = null; setText(sel, idleTxt); };
    onClick(sel, async () => {
      const key = getKey ? getKey() : sel; if (!key) return;
      const v = confirmVerdict(arm, key, Date.now()); if (v === 'early') return;
      if (v !== 'ready') { reset(); const p = await preview(key); if (p === false) return; payload = p; arm = armConfirm(key, Date.now(), ms); setText(sel, confirmTxt); timer = setTimeout(reset, ms); return; }
      const cap = payload; reset(); await commit(cap);
    });
  }
  bindTwoStep('#btnMqProcess', 'Process Queue', 'Confirm Merge?', 5000, null,
    () => { showToast('Click "Confirm Merge?" within 5s to serially merge ready queue items'); return true; },
    async () => { const r = await callServer('collab_merge_queue', { action: 'process', confirmed: true }); showToast('Merge queue processed (' + (r.merged || []).length + ' merged)'); await refreshState(); });
  bindTwoStep('#btnRmCreate', 'Create Room', 'Confirm Room?', 6000,
    () => { const n = ($('#rmNameInput')?.value || '').trim(); if (!n) { showToast('Enter room name first'); return null; } return n + '::' + ($('#rmGoalInput')?.value || '').trim(); },
    async () => {
      const name = ($('#rmNameInput')?.value || '').trim(), goal = ($('#rmGoalInput')?.value || '').trim();
      const dry = await callServer('collab_room', { action: 'create', name, goal, confirmed: false });
      showOut('#opsOut', JSON.stringify(dry, null, 2));
      showToast((dry.already_exists ? 'Existing dir detected! ' : 'Dry-run ready: ') + (dry.files_to_write?.length ?? 0) + ' file(s) | Click "Confirm Room?"');
      return { name, goal };
    },
    async ({ name, goal }) => { const r = await callServer('collab_room', { action: 'create', name, goal, confirmed: true }); $('#rmNameInput').value = ''; $('#rmGoalInput').value = ''; showToast('Room ready: ' + (r.room_name || name)); await refreshState(); });
  bindTwoStep('#btnReconcileStale', 'Clean Stale', 'Confirm Clean?', 5000, null,
    async () => {
      const dry = await callServer('collab_self_heal', { action: 'reconcile_stale', confirmed: false }), ids = Array.isArray(dry.candidates) ? dry.candidates.map((c) => c.task_id).filter(Boolean) : [];
      if (!ids.length) { showToast('Dry-run: 0 aged stale tasks found'); return false; }
      showToast('Dry-run: ' + ids.length + ' aged stale task(s) | Click again within 5s'); return ids;
    },
    async (idsToClean) => { const r = await callServer('collab_self_heal', { action: 'reconcile_stale', task_ids: idsToClean, confirmed: true }); showToast('Reconciled ' + (r.reconciled_count ?? 0) + ' stale tasks'); await refreshState(); });

  ${formatTaskLogText.toString()}
  let cancelArm = null, cancelArmTimer = null;
  function disarmCancel() { clearTimeout(cancelArmTimer); cancelArm = cancelArmTimer = null; $('#btnTdCancel').textContent = 'Cancel'; }
  let logRequest = 0;
  function showTaskDetail(id, row = (appState.data.tasks || []).find((task) => task.task_id === id)) {
    logRequest++; appState.selectedTask = id;
    if (cancelArm && cancelArm.key !== String(id)) disarmCancel();
    $('#taskDetailCard').hidden = false; $('#tdTitle').textContent = row?.title || id;
    $('#tdMeta').textContent = id + ' | ' + (row?.member || '') + ' | ' + (row?.state || '');
    $('#tdBody').textContent = row?.result_text || row?.error_message || row?.prompt || '(no output yet)';
  }
  $('#btnTdClose').addEventListener('click', () => { disarmCancel(); $('#taskDetailCard').hidden = true; });
  $('#btnTdLogs')?.addEventListener('click', async () => {
    const taskId = appState.selectedTask; if (!taskId) return;
    const request = ++logRequest, isCurrent = () => request === logRequest && appState.selectedTask === taskId && !$('#taskDetailCard').hidden;
    try {
      const res = appState.mode === 'standalone' ? await fetch('/api/tasks/logs?task_id=' + encodeURIComponent(taskId)).then((r) => r.json()) : await callServer('collab_tasks', { task_id: taskId });
      if (!isCurrent()) return;
      $('#tdBody').textContent = formatTaskLogText(res, (appState.data.tasks || []).find((row) => row.task_id === taskId));
    } catch (err) { if (isCurrent()) showToast(err.message); }
  });
  $('#btnTdPoll').addEventListener('click', async () => {
    if (!appState.selectedTask) return;
    try { const res = await callServer('collab_poll', { task_id: appState.selectedTask, wait_sec: 0 }); $('#tdBody').textContent = res.result_text || res.error_message || JSON.stringify(res, null, 2); await refreshState(); }
    catch (err) { showToast(err.message); }
  });
  $('#btnTdCancel').addEventListener('click', async () => {
    const now = Date.now(), taskId = appState.selectedTask; if (!taskId) return;
    const verdict = confirmVerdict(cancelArm, taskId, now); if (verdict === 'early') return;
    if (verdict !== 'ready') {
      disarmCancel(); cancelArm = armConfirm(taskId, now); $('#btnTdCancel').textContent = 'Confirm Cancel?';
      cancelArmTimer = setTimeout(disarmCancel, CONFIRM_WINDOW_MS);
      showToast('Click "Confirm Cancel?" within 4s to abort this task'); return;
    }
    disarmCancel();
    try { await callServer('collab_cancel', { task_id: taskId, reason: 'Cancelled from MCP App Cockpit' }); showToast('Cancel requested'); await refreshState(); }
    catch (err) { showToast(err.message); }
  });

  document.addEventListener('click', async (e) => {
    const el = e.target instanceof Element ? e.target : null; if (!el) return;
    const hit = (attr) => el.closest('[' + attr + ']');
    try {
      let n;
      if ((n = hit('data-sel-agent'))) { appState.selectedAgent = n.getAttribute('data-sel-agent'); renderAll(); return; }
      if ((n = hit('data-ck-inspect'))) { switchTab('tasks'); showTaskDetail(n.getAttribute('data-ck-inspect')); return; }
      if ((n = hit('data-open-task'))) { showTaskDetail(n.getAttribute('data-open-task')); return; }
      if ((n = hit('data-ck-attn'))) {
        const act = n.getAttribute('data-ck-attn'), kind = n.getAttribute('data-ck-kind') || '', id = n.getAttribute('data-ck-id');
        if (appState.isStaticDemo) return showToast(lang === 'zh' ? '演示预览只读' : 'Static demo is read-only');
        if (appState.mode === 'mcp-app') {
          showToast(lang === 'zh' ? '请在 Web 工作台 (:5290) 或 CLI 执行任务确认与审批' : 'Use Web Workbench (:5290) or CLI to resolve or approve');
          if (act === 'resolve' && id) { switchTab('tasks'); const row = (appState.data.tasks || []).find((t) => t.task_id === id); if (row) showTaskDetail(id, row); }
          return;
        }
        if (act === 'resolve') {
          const isNeeds = kind === 'needs_input';
          await callServer('collab_task_resolve', { task_id: id, resolution: isNeeds ? 'completed' : 'acknowledged', note: isNeeds ? 'Take-control completed in Cockpit' : 'Dismissed in Cockpit' });
          showToast(isNeeds ? (lang === 'zh' ? '已标记接管完成' : 'Marked take-control done') : (lang === 'zh' ? '已忽略该告警项' : 'Dismissed'));
        } else {
          await callServer('collab_approvals_decide', { approval_id: id, decision: act });
          showToast(act === 'approve' ? (lang === 'zh' ? '已批准并恢复' : 'Approved') : (lang === 'zh' ? '已拒绝' : 'Rejected'));
        }
        return refreshState();
      }
      if ((n = hit('data-probe-mcp'))) { const id = n.getAttribute('data-probe-mcp'); showToast('Probing MCP ' + id + '…'); const r = await callServer('collab_mcp_hub', { action: 'probe', id }); showToast(r.detail || ('Probed ' + id)); return refreshState(); }
      if ((n = hit('data-run-trigger'))) { const tid = n.getAttribute('data-run-trigger'); showToast('Running trigger ' + tid + '…'); const r = await callServer('collab_triggers', { action: 'run', trigger_id: tid }); showToast(r.summary || 'Trigger finished'); return refreshState(); }
      if ((n = hit('data-sync-skill'))) {
        const [skill_name, source_client] = n.getAttribute('data-sync-skill').split('::');
        const r = await callServer('collab_skills_hub', { action: 'sync_skill', skill_name, source_client, confirmed: false });
        return showOut('#skillsDiffOut', (r.plans || []).map((p) => p.diff_preview).join('\\n\\n') || 'Already in sync');
      }
      if ((n = hit('data-open-file')) && inIframe && appState.projectDir) {
        const uri = 'file:///' + appState.projectDir.replaceAll('\\\\', '/').replace(/^\\/+/, '') + '/' + n.getAttribute('data-open-file');
        try { await sendRpcRequest('com.google.antigravity/toggle-aux-pane', { tabType: 'fileView', uri }); } catch { showToast('Host does not support aux-pane file viewer'); }
      }
    } catch (err) { showToast(err.message); }
  });

  (async () => {
    const qp = new URLSearchParams(location.search), qL = (qp.get('lang') || '').toLowerCase(), qT = (qp.get('theme') || '').toLowerCase();
    if (qp.get('mode') === 'dock') document.body.classList.add('dock-mode');
    if (qL.startsWith('en')) lang = 'en'; else if (qL.startsWith('zh')) lang = 'zh';
    let th = (qT === 'light' || qT === 'dark') ? qT : null;
    if (!th) { try { const s = localStorage.getItem('collabhub.theme'); if (s === 'light' || s === 'dark') th = s; } catch {} }
    if (th) document.documentElement.dataset.theme = th;
    setText('#btnCockpitTheme', document.documentElement.dataset.theme === 'light' ? '☾' : '☀');
    applyI18n(); drawFleetCanvas();
    if (inIframe) {
      try {
        const initRes = await bridge.initApp({ name: 'CollabHub Cockpit', version: '${APP_VERSION}', minH: 240, maxH: 780, debounceMs: 90, initMs: 4000, onTheme: () => drawFleetCanvas(), onLocale: onHostLocale });
        appState.mode = 'mcp-app'; appState.hostCaps = initRes?.hostCapabilities || {};
        if (appState.hostCaps?.message) $('#btnAskHost').hidden = false;
        if (appState.hostCaps?.updateModelContext) $('#btnAttachCtx').hidden = false;
        onClick('#btnAttachCtx', async () => {
          await sendRpcRequest('ui/update-model-context', { content: [{ type: 'text', text: fleetTelemetry(true) }] });
          showToast('Attached live CollabHub pill to chat box');
        });
        setText('#hostBadge', 'MCP App | ' + (initRes?.hostInfo?.name || 'Native Host'));
        setTimeout(() => { if (!appState.data.members.length) refreshState(); }, 350);
        return;
      } catch { /* fall through to standalone */ }
    }
    appState.mode = 'standalone';
    if (document.querySelector('meta[name="collabhub-static-demo"]')?.content === '1') { setText('#hostBadge', 'Interactive Static Demo | GitHub Pages'); appState.isStaticDemo = true; ingestPayload(${JSON.stringify(STATIC_DEMO_DATA)}); return; }
    setText('#hostBadge', qp.get('mode') === 'dock' ? 'Resident Dock HUD | Live' : 'Standalone Cockpit Preview');
    try { ingestPayload(await callServer('collab_cockpit_state', {})); }
    catch (err) { setText('#hostBadge', 'Offline (' + (err?.message || 'disconnected') + ')'); renderAll(); }
    setInterval(() => { if (!document.hidden && appState.mode === 'standalone') callServer('collab_cockpit_state', {}).then(ingestPayload).catch(() => {}); }, 5000);
  })();
`;
  return wrapHtmlDoc({ title: `CollabHub v${APP_VERSION} | Glance Cockpit`, favicon: true, css: COCKPIT_CSS, body, script });
}

/* --------------------- Compact In-Chat HUD Strip HTML --------------------- */

export function buildChatStripAppHtml() {
  const body = `<div class="strip">
  <div class="top"><div class="brand"><span class="dot"></span><span>CollabHub In-Chat HUD</span><span class="pill" id="stripMode">v${APP_VERSION}</span></div><div class="chips" id="agentChips"></div></div>
  <div class="grid"><div class="cell"><span class="lbl">Today Tokens</span><span class="val" id="kTok">0</span></div><div class="cell"><span class="lbl">Est. Cost</span><span class="val" id="kCost">$0.00</span></div><div class="cell"><span class="lbl">Burn / Calls</span><span class="val" id="kCalls">0/m | 0</span></div></div>
  <div class="route-box" id="routeBox" hidden><div style="display:flex;justify-content:space-between;gap:6px;align-items:center"><strong id="routePick">Recommended: —</strong><span class="pill hi" id="routeScore">score —</span></div><div class="status" id="routeReasons"></div></div>
  <div class="actions"><span class="status" id="stripNote">Metadata-only live strip</span><div class="btn-row"><button type="button" class="btn cy" id="btnAttachPill" hidden>📌 Attach to Chat</button><button type="button" class="btn pri" id="btnOpenCockpit">◧ Open Side Cockpit</button></div></div>
</div>`;
  const script = `
  let lastPayload = null;
  const bridge = createMcpBridge({ idPrefix: 'cs_', timeoutMs: 5000, onToolResult: (sc) => renderData(sc), onHostContext: (ctx) => bridge.applyHostContext(ctx) });
  function renderData(sc) {
    if (!sc || typeof sc !== 'object') return;
    lastPayload = sc;
    const tot = sc.totals || sc.live_usage?.totals || {}, agents = sc.agents || sc.live_usage?.agents || sc.eligible || [];
    setText('#kTok', fmtTok(tot.today_tokens || tot.total_7d_tokens || 0)); setText('#kCost', '$' + Number(tot.est_cost_usd_today || 0).toFixed(2));
    setText('#kCalls', fmtTok(tot.tokens_per_min || 0) + '/m | ' + String(tot.mcp_calls_total || 0));
    setHtml('#agentChips', (Array.isArray(agents) ? agents : []).slice(0, 4).map((a) => '<span class="pill">' + esc(a.name || a.member || a.agent_id || 'agent') + (a.today_tokens ? ' ' + esc(fmtTok(a.today_tokens)) : '') + '</span>').join(''));
    const rec = sc.recommended && (sc.recommended.name || sc.recommended.member) ? sc.recommended : null;
    $('#routeBox').hidden = !rec;
    if (rec) { setText('#routePick', 'Recommended: ' + (rec.name || rec.member) + ' (' + (rec.model_tier || 'flagship') + ')'); setText('#routeScore', (sc.task_classification?.category || 'route') + ' | ' + String(rec.score ?? '')); setText('#routeReasons', (rec.routing_reasons || []).join(' | ')); }
  }
  bindClick('#btnAttachPill', async () => {
    const rec = lastPayload?.recommended;
    const summary = rec ? '[CollabHub Smart Route] ' + (rec.name || rec.member) + ' (score=' + rec.score + ', ' + (lastPayload?.task_classification?.category || '') + ') :: ' + (rec.routing_reasons || []).join('; ') : '[CollabHub Live HUD] Today=' + $('#kTok').textContent + ' tok (' + $('#kCost').textContent + ')';
    await bridge.sendRequest('ui/update-model-context', { content: [{ type: 'text', text: summary }] }); setText('#stripNote', 'Attached pill to next chat message!');
  }, (m) => setText('#stripNote', m));
  bindClick('#btnOpenCockpit', async () => {
    if (!inIframe) { window.open('/cockpit?mode=dock', '_blank', 'width=460,height=840'); return; }
    await bridge.sendRequest('tools/call', { name: 'collab_cockpit', arguments: {} }); setText('#stripNote', 'Opened CollabHub Side Cockpit');
  }, (m) => setText('#stripNote', m));
  (async () => {
    if (inIframe) {
      try { const res = await bridge.initApp({ name: 'CollabHub Chat Strip', version: '${APP_VERSION}', minH: 150, maxH: 340, initMs: 5000 }); if (res?.hostCapabilities?.updateModelContext) $('#btnAttachPill').hidden = false; }
      catch (err) { setText('#stripNote', 'Waiting for MCP host: ' + (err?.message || 'disconnected')); }
      return;
    }
    try { const r = await fetch('/api/usage/live?local=1'); if (!r.ok) throw new Error('HTTP ' + r.status); renderData(await r.json()); }
    catch (err) { setText('#stripNote', 'Live usage unavailable (' + (err?.message || 'offline') + ')'); renderData({ totals: { today_tokens: 0, tokens_per_min: 0, est_cost_usd_today: 0, mcp_calls_total: 0 }, agents: [] }); }
  })();
`;
  return wrapHtmlDoc({ title: 'CollabHub Chat Strip', css: STRIP_CSS, body, script });
}
