/**
 * CollabHub — 24-bit TrueColor Animated Terminal Mission Control Cockpit.
 * Pure deterministic `renderTuiFrame`/`renderTaskDrawer` + interactive TTY driver.
 */

import path from 'node:path';
import { CONFIRM_WINDOW_MS, armConfirm, confirmVerdict } from './confirm-arm.mjs';
import { canReplaceTerminalReader } from './db.mjs';
import { cancelTask } from './executors.mjs';
import { collectHudSnapshot } from './hud.mjs';
import { buildMcpHubSnapshot } from './mcp-hub.mjs';
import { validateMergeQueue } from './merge-queue.mjs';
import { applySelfHeal, diagnoseSystem } from './self-improve.mjs';
import { buildSkillsRulesSnapshot } from './skills-hub.mjs';
import {
  PULSE_FRAMES, TUI_PALETTE as P, ageOf, agentColor, alignRow, boxRow, boxRule,
  clampInt, createReaderSwapper, detectColorSupport, fitAnsi, formatAge, formatTableRow,
  gradientText, healthColor, isReadOnlyDb, isReadOnlyError, kvStrip, makePainter, mod,
  padAnsi, parseJsonArray, presenceGlyph, readTaskLogTail, renderBar, safeAll, safeGet,
  sanitizeTerminalText, sectionBar, shortError, taskStateColor, timeOf, toCount, truncateAnsi,
} from './term-kit.mjs';

export const TUI_TABS = Object.freeze(['Radar', 'Kanban & Logs', 'MCP Hub', 'Skills & Rules', 'Merge Queue']);
export const TUI_KEYBINDINGS = Object.freeze([
  ['1-5 / Tab', 'switch', 'Switch between the five cockpit tabs'],
  ['↑↓ / j k', 'navigate', 'Move the task selection'],
  ['Enter', 'detail', 'Toggle the Task Detail & Live Log Drawer for the selected task'],
  ['x', 'cancel', 'Two-step cancel: 1st press arms a 4 s window, 2nd press executes cancelTask'],
  ['h', 'health', 'diagnoseSystem + dry-run applySelfHeal preview (0 writes)'],
  ['Shift+H', 'heal', 'applySelfHeal({ apply: true }) on a writable DB'],
  ['m', 'merge', 'validateMergeQueue on a writable DB, summary in the status toast'],
  ['r', 'refresh', 'Force an immediate full data refresh'],
  ['Esc', 'close', 'Close the drawer / dismiss the status toast'],
  ['q / Ctrl+C', 'quit', 'Leave the cockpit and restore the terminal'],
].map(([key, action, description]) => Object.freeze({ key, action, description })));

const DRAWER_MAX_LINES = 16, PREVIEW_LOG_LINES = 8, TASKS_TAB = 1;
const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);
const STATE_PRIORITY = Object.freeze({ running: 0, dispatching: 0, dispatched: 1, queued: 2, needs_input: 3, stalled: 4, uncertain: 4, failed: 5, completed: 6, cancelled: 7, rerouted: 7 });
const CLIENT_ABBREV = Object.freeze({ antigravity: 'AGY', agy: 'AGY', claude: 'CLD', codex: 'CDX', cursor: 'CUR', windsurf: 'WND', vscode: 'VSC', zed: 'ZED', claudecli: 'CLI' });
const MERGE_STATUS = Object.freeze({
  validating: ['VALIDATE', P.amber], ready: ['READY', P.emerald], queued: ['QUEUED', P.cyan],
  conflict: ['CONFLICT', P.rose], failed: ['FAILED', P.rose], merged: ['MERGED', P.emerald],
});
const STATUS_TONES = Object.freeze({ info: ['ℹ', P.cyan], ok: ['✔', P.emerald], warn: ['⚠', P.amber], error: ['✖', P.rose] });
const READ_ONLY_SNAPSHOT_BANNER = 'Read-only snapshot DB — cannot mutate';
const READ_ONLY_DB_BANNER = 'Read-only DB — cannot mutate';

const readOnlyBanner = (db) => (db?.__collabHubSnapshot === true ? READ_ONLY_SNAPSHOT_BANNER : READ_ONLY_DB_BANNER);
const fillLine = (ctx, text) => fitAnsi(text, ctx.inner);
const secBar = (ctx, label) => sectionBar(ctx.inner, label, ctx.s);
const clientAbbrev = (id) => { const k = String(id || '').toLowerCase().replace(/[^a-z0-9]/g, ''); return CLIENT_ABBREV[k] || k.slice(0, 3).toUpperCase() || 'CLI'; };

function normalizeStatus(status) {
  if (!status) return null;
  const raw = typeof status === 'string' ? { text: status } : status;
  const text = String(raw?.text ?? raw?.message ?? '').trim();
  if (!text) return null;
  const [glyph, color] = STATUS_TONES[String(raw?.tone || 'info').toLowerCase()] || STATUS_TONES.info;
  return { text, color, glyph };
}

function taskStatsFrom(tasks) {
  const st = { total: tasks.length, active: 0, queued: 0, failed: 0, stalled: 0, completed: 0 };
  for (const t of tasks) {
    const s = String(t.state || '').toLowerCase();
    if (s === 'running' || s === 'dispatching' || s === 'dispatched') st.active += 1;
    else if (s === 'queued') st.queued += 1;
    else if (s === 'failed') st.failed += 1;
    else if (s === 'stalled' || s === 'uncertain' || s === 'needs_input') st.stalled += 1;
    else if (s === 'completed') st.completed += 1;
  }
  return st;
}

function orderedTasks(tasks) {
  return [...tasks].sort((a, b) => {
    const dp = (STATE_PRIORITY[String(a.state || '').toLowerCase()] ?? 9) - (STATE_PRIORITY[String(b.state || '').toLowerCase()] ?? 9);
    if (dp !== 0) return dp;
    const ta = Date.parse(a.updated_at), tb = Date.parse(b.updated_at);
    return (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) ? tb - ta : String(a.task_id || '').localeCompare(String(b.task_id || ''));
  });
}

function formatLogLines(ctx, logs, maxRows, indent, margin, emptyMsg, textColor = null) {
  const { s, inner } = ctx, tail = logs.slice(-maxRows);
  if (!tail.length) return [fillLine(ctx, `  ${s(emptyMsg, P.slate)}`)];
  return tail.map((log) => {
    const stream = sanitizeTerminalText(String(log.stream || 'stdout')).toLowerCase();
    const sc = stream === 'stderr' ? P.rose : (stream === 'system' ? P.amber : P.cyan);
    const msg = truncateAnsi(sanitizeTerminalText(log.text || '').replace(/\s+/g, ' ').trim(), Math.max(4, inner - margin));
    return fillLine(ctx, `${indent}${s(timeOf(log.created_at), P.slate)} ${fitAnsi(s(stream, sc), 7)} ${textColor ? s(msg, textColor) : msg}`);
  });
}

function frameDims(data, uiState) {
  const d = data || {};
  const level = clampInt(uiState.colorLevel ?? d.color_level ?? d.colorLevel ?? 0, 0, 3, 0);
  const W = Math.max(20, Math.min(220, clampInt(uiState.width ?? d.width, 20, 221, 100) - 1));
  const H = Math.max(4, Math.min(80, clampInt(uiState.height ?? d.height, 4, 80, 32)));
  return { d, level, s: makePainter(level), W, H, inner: W - 2, contentH: Math.max(1, H - 9), selected: Math.max(0, Math.floor(Number(uiState.selected ?? uiState.selectedIndex ?? 0) || 0)) };
}

/* ----------------------------- Tab 1: Radar ------------------------------- */

function drawLine(x0, y0, x1, y1, visit) {
  let x = x0, y = y0;
  const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1, total = Math.max(dx, -dy);
  for (let err = dx + dy, step = 0; step <= 4096; step += 1) {
    visit(x, y, step, total);
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
}

function renderOrbit(agents, { width, height, frame, s, animate = true }) {
  const grid = Array.from({ length: height }, () => Array.from({ length: width }, () => ({ ch: ' ', color: null, bold: false })));
  const put = (x, y, ch, color, bold = false) => { if (x >= 0 && x < width && y >= 0 && y < height) grid[y][x] = { ch, color, bold }; };
  const cx = Math.floor(width / 2), cy = Math.floor((height - 1) / 2), rx = Math.max(6, Math.min(30, cx - 9)), ry = Math.max(1, Math.min(cy, 2));
  const slice = agents.slice(0, 8);
  const nodes = slice.map((agent, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, slice.length) + (animate ? frame * 0.035 : 0);
    return { agent, x: Math.round(cx + Math.cos(a) * rx), y: Math.round(cy + Math.sin(a) * ry) };
  });
  for (const n of nodes) drawLine(cx, cy, n.x, n.y, (x, y, st, tot) => { if ((x !== cx || y !== cy) && st >= 3 && st <= tot - 5) put(x, y, '.', P.slate); });
  nodes.forEach((n, i) => {
    const ph = animate ? frame * 0.5 : 0;
    for (const [t, ch] of (animate ? [[mod(ph + i * 1.9, 11) / 11, '•'], [mod(ph + i * 1.9 + 5.5, 11) / 11, '◦']] : [[mod(i * 1.9, 11) / 11, '•']])) {
      const px = Math.round(cx + (n.x - cx) * t), py = Math.round(cy + (n.y - cy) * t);
      if (Math.abs(px - cx) > 2 || Math.abs(py - cy) > 1) put(px, py, ch, n.agent.online ? P.cyan : P.slate, ch === '•');
    }
  });
  const hub = '[HUB]', hubX = cx - 2;
  for (let i = 0; i < hub.length; i += 1) put(hubX + i, cy, hub[i], i === 0 || i === 4 ? P.indigo : P.cyan, true);
  for (const n of nodes) {
    const lbl = `${n.agent.glyph || 'AGT'}${n.agent.symbol || '○'}`;
    const lx = Math.min(width - lbl.length - 1, Math.max(1, n.x >= cx ? n.x - lbl.length + 1 : n.x));
    for (let i = 0; i < lbl.length; i += 1) put(lx + i, n.y, lbl[i], agentColor(n.agent.state), true);
  }
  return grid.map((r) => r.map((c) => (c.color ? s(c.ch, c.color, { bold: c.bold }) : c.ch)).join(''));
}

function renderRadarTab(ctx) {
  const { d, s, inner, contentH, frame } = ctx, agents = Array.isArray(d.agents) ? d.agents : [];
  const orbitH = inner >= 46 && contentH >= 14 ? Math.min(7, Math.max(5, contentH - 12)) : 0;
  const animate = (Number(d.stats?.active) || 0) > 0 || agents.some((a) => a.state === 'busy' || a.state === 'running');
  const lines = orbitH > 0 && agents.length ? renderOrbit(agents, { width: inner, height: orbitH, frame, s, animate }) : [secBar(ctx, 'AGENT CONSTELLATION')];
  lines.push(secBar(ctx, 'FLEET'));
  const chanW = Math.max(8, inner - 27);
  lines.push(formatTableRow([[s('AGENT', P.slate), 7], [s('STATE', P.slate), 11], [s('CHANNEL', P.slate), chanW], [s('SEEN', P.slate), 6]]));
  for (const a of agents.slice(0, Math.max(1, Math.min(agents.length, contentH - lines.length - 4)))) {
    const c = agentColor(a.state);
    lines.push(formatTableRow([
      [s(`${a.glyph || 'AGT'}${a.symbol || '○'}`, c, { bold: true }), 7], [s(String(a.state || 'unknown').toUpperCase(), c), 11],
      [s(a.channel || '—', P.slate), chanW], [s(Number.isFinite(a.age_s) ? formatAge(a.age_s * 1000) : '—', P.slate), 6],
    ]));
  }
  const events = Array.isArray(d.events) ? d.events : [], rem = contentH - lines.length - 2;
  if (rem >= 2) {
    lines.push(secBar(ctx, 'RECENT EVENTS'));
    if (!events.length) lines.push(fillLine(ctx, `  ${s('(no events recorded yet)', P.slate)}`));
    else for (const ev of events.slice(0, Math.max(1, rem - 1))) {
      lines.push(fillLine(ctx, `  ${s(timeOf(ev.created_at), P.slate)}  ${fitAnsi(s(truncateAnsi(String(ev.event_type || 'event'), 22), P.cyan), 22)} ${fitAnsi(s(String(ev.actor || 'system'), P.indigo), 9)} ${s(String(ev.task_id || ''), P.slate)}`));
    }
  }
  return lines;
}

/* --------------------- Tabs 2-5: Kanban, MCP, Skills, MQ ------------------ */

function renderKanbanTab(ctx) {
  const { d, s, inner, contentH, selected } = ctx, tasks = orderedTasks(Array.isArray(d.tasks) ? d.tasks : []);
  const st = taskStatsFrom(tasks);
  const lanes = [['ACTIVE', st.active, P.cyan], ['QUEUED', st.queued, P.indigo], ['ATTENTION', st.stalled + st.failed, P.amber], ['DONE', st.completed, P.emerald]];
  const lines = [fillLine(ctx, ` ${lanes.map(([l, v, c]) => `${s('▌', c)} ${s(l, P.slate)} ${s(String(v), c, { bold: true })}`).join('   ')}`), ''];
  if (!tasks.length) { lines.push(fillLine(ctx, `  ${s('(no tasks in the hub yet)', P.slate)}`)); return lines; }

  const sel = Math.min(selected, tasks.length - 1), listH = Math.max(3, Math.min(9, contentH - 12));
  const start = Math.max(0, Math.min(sel - Math.floor(listH / 2), Math.max(0, tasks.length - listH)));
  const slice = tasks.slice(start, start + listH), titleW = Math.max(8, inner - 28);
  lines.push(`  ${formatTableRow([[s('STATE', P.slate), 10], [s('MEMBER', P.slate), 7], [s('TITLE', P.slate), titleW], [s('AGE', P.slate), 5]])}`);
  slice.forEach((t, off) => {
    const isSel = start + off === sel;
    lines.push(`${isSel ? s('▶', P.amber, { bold: true }) : ' '} ${formatTableRow([
      [s(fitAnsi(sanitizeTerminalText(String(t.state || '?')).toUpperCase(), 10), taskStateColor(t.state), { bold: isSel }), 10],
      [s(sanitizeTerminalText(t.member || '—'), P.indigo), 7],
      [s(truncateAnsi(sanitizeTerminalText(t.title || t.task_id || ''), titleW), isSel ? P.white : P.slate, { bold: isSel }), titleW],
      [s(ageOf(t.updated_at, d.generated_at), P.slate), 5],
    ])}`);
  });
  const below = tasks.length - (start + slice.length);
  if (start > 0 || below > 0) lines.push(fillLine(ctx, `  ${s([start > 0 && `▲ ${start} above`, below > 0 && `▼ ${below} below`].filter(Boolean).join(' | '), P.slate)}`));
  const selTask = tasks[sel];
  lines.push(secBar(ctx, `LOG TAIL | ${selTask.task_id} | ${String(selTask.state || '').toUpperCase()}`));
  const logs = Object.hasOwn(d.logs ?? {}, selTask.task_id) ? d.logs[selTask.task_id] : [];
  lines.push(...formatLogLines(ctx, logs, Math.max(3, Math.min(PREVIEW_LOG_LINES, contentH - lines.length - 3)), '  ', 20, '(no log lines yet — output streams here)'));
  lines.push(fillLine(ctx, alignRow(inner, ` ${s('↑↓', P.cyan)} select | ${s(`${sel + 1}/${tasks.length}`, P.indigo)}`, `${s('r', P.cyan)} ${s('refresh logs', P.slate)}`)));
  return lines;
}

function renderMcpTab(ctx) {
  const { d, s, inner, contentH } = ctx, mcp = d.mcp || {}, servers = Array.isArray(mcp.servers) ? mcp.servers : [], sum = mcp.summary || {};
  const det = Array.isArray(mcp.clients) ? mcp.clients.filter((c) => c.exists !== false) : [];
  const clients = det.length ? det.slice(0, 5) : [...new Set(servers.flatMap((sv) => Object.keys(sv.client_presence || {})))].slice(0, 5).map((id) => ({ id, name: id, exists: true }));
  const lines = [fillLine(ctx, ` ${kvStrip([['REGISTERED', sum.registered_count ?? servers.length, P.indigo, true], ['CLIENTS', sum.clients_detected ?? clients.length, P.emerald], ['SYNCED', sum.synced_pairs ?? 0, P.emerald], ['DRIFT', sum.drift_count ?? 0, (sum.drift_count || 0) > 0 ? P.amber : P.slate], ['TOOLS', sum.cached_tools_total ?? 0, P.cyan]], s)}`), ''];
  if (!servers.length) { lines.push(fillLine(ctx, `  ${s('(no MCP servers registered — run collab-hub MCP import)', P.slate)}`)); return lines; }

  const serverW = Math.max(10, Math.min(24, inner - 18 - clients.length * 5));
  lines.push(`${fitAnsi(s('SERVER', P.slate), serverW)} ${fitAnsi(s('TRANSPORT', P.slate), 9)} ${clients.map((c) => fitAnsi(s(clientAbbrev(c.id), P.slate), 4)).join('')} ${fitAnsi(s('TOOLS', P.slate), 5)}`);
  for (const srv of servers.slice(0, Math.max(1, Math.min(servers.length, contentH - lines.length - 4)))) {
    const tools = Number.isFinite(srv.last_probe_tools_count) ? srv.last_probe_tools_count : (Number.isFinite(srv.tools) ? srv.tools : null);
    lines.push(`${fitAnsi(s(truncateAnsi(String(srv.id || srv.name || '?'), serverW), srv.enabled !== false ? P.white : P.slate), serverW)} ${fitAnsi(s(String(srv.transport || '—'), P.slate), 9)} ${clients.map((c) => fitAnsi(presenceGlyph((srv.client_presence || {})[c.id], s, '.'), 4)).join('')} ${fitAnsi(s(tools === null ? '—' : String(tools), P.cyan), 5)}`);
  }
  const drifts = servers.flatMap((srv) => clients.filter((c) => (srv.client_presence || {})[c.id] === 'drifted').map((c) => `  ${s('◐', P.amber)} ${s(String(srv.id || '?'), P.white)} ${s('→', P.slate)} ${s(c.name || c.id, P.indigo)} ${s('drifted', P.amber)}`));
  if (drifts.length && lines.length < contentH - 1) {
    lines.push(secBar(ctx, 'DRIFT MATRIX'), ...drifts.slice(0, Math.max(1, contentH - lines.length - 1)).map((r) => fillLine(ctx, r)));
  }
  return lines;
}

function renderSkillsTab(ctx) {
  const { d, s, inner, contentH } = ctx, sk = d.skills || {}, sum = sk.summary || {};
  const clients = Array.isArray(sk.clients) ? sk.clients.filter((c) => c.exists !== false) : [];
  const skillRows = Array.isArray(sk.skills) ? sk.skills : [], rules = Array.isArray(sk.rules) ? sk.rules : [];
  const lines = [fillLine(ctx, ` ${kvStrip([['SKILLS', sum.skills_total ?? skillRows.length, P.indigo, true], ['CLIENTS', sum.clients_detected ?? clients.length, P.emerald], ['SYNCED', sum.skill_synced_pairs ?? 0, P.emerald], ['DRIFT', sum.skill_drift_count ?? 0, (sum.skill_drift_count || 0) > 0 ? P.amber : P.slate], ['RULES', sum.rules_detected ?? 0, P.cyan], ['DRIFTED', sum.rules_drifted ?? 0, (sum.rules_drifted || 0) > 0 ? P.amber : P.slate]], s)}`), ''];
  if (clients.length) lines.push(fillLine(ctx, ` ${clients.map((c) => `${s('●', P.emerald)} ${s(c.name || c.id, P.white)} ${s(String(c.skills_count ?? 0), P.cyan)}`).join('   ')}`), '');
  if (!skillRows.length) lines.push(fillLine(ctx, `  ${s('(no skills discovered for this project)', P.slate)}`));
  else {
    lines.push(secBar(ctx, 'SKILLS'));
    for (const skill of skillRows.slice(0, Math.max(1, Math.min(skillRows.length, contentH - lines.length - rules.length - 3)))) {
      const pres = clients.map((c) => presenceGlyph((skill.client_presence || {})[c.id], s)).join('');
      lines.push(fillLine(ctx, `  ${pres} ${fitAnsi(s(truncateAnsi(String(skill.name || '?'), 24), P.white), 24)} ${s(truncateAnsi(String(skill.description || skill.title || ''), Math.max(4, inner - 30 - clients.length)), P.slate)}`));
    }
  }
  if (rules.length && lines.length < contentH - 1) {
    lines.push(secBar(ctx, 'PROJECT RULES'));
    for (const r of rules.slice(0, Math.max(1, contentH - lines.length - 1))) {
      const c = r.status === 'present' ? P.emerald : (r.status === 'drifted' ? P.amber : P.slate);
      lines.push(fillLine(ctx, `  ${presenceGlyph(r.status, s)} ${fitAnsi(s(String(r.name || r.id || '?'), P.white), 16)} ${s(padAnsi(String(r.status || 'missing').toUpperCase(), 8), c)} ${s(String(r.rel_path || ''), P.slate)}`));
    }
  }
  return lines;
}

function renderMergeTab(ctx) {
  const { d, s, inner, contentH } = ctx, queue = Array.isArray(d.merge_queue) ? d.merge_queue : [];
  const counts = { ready: 0, conflict: 0, queued: 0, failed: 0 };
  for (const it of queue) { const st = String(it.status || '').toLowerCase(); if (Object.prototype.hasOwnProperty.call(counts, st)) counts[st] += 1; }
  const lines = [fillLine(ctx, ` ${kvStrip([['READY', counts.ready, P.emerald, true], ['CONFLICT', counts.conflict, counts.conflict ? P.rose : P.slate, true], ['QUEUED', counts.queued, P.cyan], ['FAILED', counts.failed, counts.failed ? P.rose : P.slate]], s)}`), ''];
  if (!queue.length) { lines.push(fillLine(ctx, `  ${s('(merge queue empty — nothing waiting to land)', P.slate)}`)); return lines; }

  const branchW = Math.max(8, inner - 47);
  lines.push(formatTableRow([[s('STATUS', P.slate), 10], [s('TASK', P.slate), 20], [s('BRANCH', P.slate), branchW], [s('MEMBER', P.slate), 7], [s('PRIO', P.slate), 5]]));
  for (const item of queue) {
    if (lines.length >= contentH) break;
    const [lbl, col] = MERGE_STATUS[String(item.status || '').toLowerCase()] || [String(item.status || '?').toUpperCase(), P.slate];
    lines.push(formatTableRow([
      [s(padAnsi(lbl, 10), col, { bold: true }), 10], [s(truncateAnsi(String(item.task_id || '?'), 20), P.white), 20],
      [s(truncateAnsi(String(item.branch_name || '—'), branchW), P.indigo), branchW], [s(String(item.member || '—'), P.slate), 7], [s(String(item.priority ?? 100), P.slate), 5],
    ]));
    const conflicts = Array.isArray(item.conflict_files) ? item.conflict_files : [];
    if (conflicts.length && lines.length < contentH) lines.push(fillLine(ctx, `  ${s('⚠', P.rose)} ${s(conflicts.join(', '), P.rose)}`));
    else if (item.check_summary && lines.length < contentH - 1) lines.push(fillLine(ctx, `  ${s('-', P.slate)} ${s(truncateAnsi(String(item.check_summary), Math.max(8, inner - 4)), P.slate)}`));
  }
  return lines;
}

/* --------------------- Drawer & Complete Frame Renderer ------------------- */

const normalizeDrawer = (dr) => (!dr ? null : (dr === true ? {} : (typeof dr === 'string' ? { task_id: dr } : (typeof dr === 'object' ? dr : null))));
function resolveDrawerTask(data, drawer, selected) {
  if (!drawer) return null;
  if (drawer.task && typeof drawer.task === 'object') return drawer.task;
  const tasks = orderedTasks(Array.isArray(data.tasks) ? data.tasks : []);
  if (!tasks.length) return null;
  const wanted = drawer.task_id ?? drawer.taskId ?? null;
  return (wanted != null && wanted !== '')
    ? (tasks.find((t) => String(t.task_id) === String(wanted)) || null)
    : (tasks[Math.min(Math.max(0, Math.floor(Number(selected) || 0)), tasks.length - 1)] || null);
}

export function renderTaskDrawer(data, uiState = {}) {
  const dims = frameDims(data, uiState), { d, s, inner, contentH, selected } = dims;
  const drawer = normalizeDrawer(uiState.drawer ?? d.drawer), task = resolveDrawerTask(d, drawer, selected);
  if (!task) return [];
  const ordered = orderedTasks(Array.isArray(d.tasks) ? d.tasks : []);
  const pos = ordered.findIndex((i) => String(i.task_id) === String(task.task_id));
  const state = String(task.state || 'unknown').toLowerCase();
  const logs = Array.isArray(drawer?.logs) ? drawer.logs : (Object.hasOwn(d?.logs ?? {}, task.task_id) ? d.logs[task.task_id] : []);
  const lines = [
    fillLine(dims, secBar(dims, `TASK DETAIL | ${sanitizeTerminalText(task.task_id)} | ${(pos >= 0 ? pos : selected) + 1}/${ordered.length || 1}`)),
    fillLine(dims, ` ${kvStrip([['STATE', sanitizeTerminalText(state).toUpperCase(), taskStateColor(state), true], ['MEMBER', sanitizeTerminalText(task.member || '—'), P.indigo], ['CHANNEL', sanitizeTerminalText(task.channel || '—'), P.cyan], ['ROLE', sanitizeTerminalText(task.role || '—'), P.slate]], s)}`),
    fillLine(dims, ` ${kvStrip([['UPDATED', timeOf(task.updated_at), P.slate], ['AGE', ageOf(task.updated_at, d.generated_at), P.slate], ['TITLE', truncateAnsi(sanitizeTerminalText(task.title || '—'), Math.max(6, inner - 34)), P.white]], s)}`),
    fillLine(dims, (task.error_code || task.error_message)
      ? ` ${s('ERROR', P.slate)} ${s(sanitizeTerminalText(task.error_code || 'error'), P.rose, { bold: true })} ${s(truncateAnsi(sanitizeTerminalText(task.error_message || ''), Math.max(6, inner - 12)), P.rose)}`
      : ` ${s('ERROR', P.slate)} ${s('none', P.slate)}`),
    fillLine(dims, secBar(dims, `LIVE LOG | ${sanitizeTerminalText(task.task_id)} | ${logs.length} line${logs.length === 1 ? '' : 's'}`)),
  ];
  const maxLines = Math.min(contentH, DRAWER_MAX_LINES);
  lines.push(...formatLogLines(dims, logs, Math.max(1, maxLines - lines.length - 1), ' ', 11, '(no log lines captured yet — stream output appears here)', P.slate));
  lines.push(fillLine(dims, ` ${s('Enter', P.cyan)} close | ${s('x', P.cyan)} cancel | ${s('h', P.cyan)}/${s('H', P.cyan)} health | ${s('m', P.cyan)} merge | ${s('esc', P.cyan)} close`));
  return lines.slice(0, maxLines);
}

const TAB_RENDERERS = [renderRadarTab, renderKanbanTab, renderMcpTab, renderSkillsTab, renderMergeTab];

export function renderTuiFrame(data, uiState = {}) {
  const dims = frameDims(data, uiState), { d, level, s, W, H, inner, contentH, selected } = dims;
  const frame = Math.max(0, Math.floor(Number(uiState.frame) || 0)), tab = clampInt(uiState.tab, 0, TUI_TABS.length - 1, 0), fps = clampInt(uiState.fps ?? d.fps, 1, 10, 8);
  const stats = d.stats || taskStatsFrom(Array.isArray(d.tasks) ? d.tasks : []);
  const score = Number.isFinite(d.health?.score) ? d.health.score : null, hc = healthColor(score), pulse = PULSE_FRAMES[mod(frame, PULSE_FRAMES.length)];
  const ctx = { ...dims, frame, tab }, status = normalizeStatus(uiState.status ?? d.status), drawer = normalizeDrawer(uiState.drawer ?? d.drawer);

  const claimsRaw = d.rooms?.active_claims ?? stats.rooms_claims;
  const activeClaims = claimsRaw != null && Number.isFinite(Number(claimsRaw)) ? Math.max(0, Math.round(Number(claimsRaw))) : null;
  const roomsChip = activeClaims !== null && (d.rooms?.available === true || activeClaims > 0) ? `   ${s('ROOMS', P.slate)} ${s(String(activeClaims), activeClaims > 0 ? P.emerald : P.slate, { bold: activeClaims > 0 })} ${s('claims', P.slate)}` : '';
  const usageChip = Number(stats.mcp_calls) > 0 || Number(stats.connected_clients) > 0 ? `   ${s('CLIENTS', P.slate)} ${s(String(stats.connected_clients || 0), P.emerald)}/${s(`${stats.mcp_calls || 0}c`, P.cyan)}` : '';

  const indCol = d.snapshot_at ? P.amber : P.emerald;
  const indTxt = d.snapshot_at ? `${d.snapshot_mode === 'checkpoint' ? 'CHECKPOINT ' : 'SNAPSHOT '}${timeOf(d.snapshot_at)}` : 'LIVE';
  const titleL = ` ${s(pulse, P.emerald, { bold: true })} ${gradientText('COLLAB HUB', P.indigo, P.cyan, level, { bold: true })} ${s('|', P.slate)} ${s('MISSION CONTROL', P.white, { bold: true })}`;
  const titleR = `${s('●', indCol, { bold: true })} ${s(indTxt, indCol, { bold: true })}  ${s('♥', hc)}${s(score === null ? '—' : String(score), hc, { bold: true })} ${renderBar(score, 10, s)} `;
  const statL = ` ${s('⚡', P.cyan)} ${s(String(stats.active || 0), P.cyan, { bold: true })} ${s('active', P.slate)}   ${s('⛔', P.rose)} ${s(String(stats.failed || 0), stats.failed ? P.rose : P.slate)}   ${s('⏸', P.amber)} ${s(String(stats.stalled || 0), stats.stalled ? P.amber : P.slate)}   ${s('▦', P.indigo)} ${s(String(stats.worktrees || 0), P.indigo)} ${s('wt', P.slate)}   ${s('⧉', P.indigo)} ${s(String(stats.mq_ready || 0), stats.mq_ready ? P.emerald : P.slate)} ${s('ready', P.slate)}`;
  const statR = `${s('MCP', P.slate)} ${s(String(stats.mcp_registered || 0), P.indigo)}   ${s('SKILLS', P.slate)} ${s(String(stats.skills_total || 0), P.indigo)}${usageChip}${roomsChip}   ${s(timeOf(d.generated_at), P.slate)} `;
  const tabBar = TUI_TABS.map((name, i) => (i === tab ? `${s(`[${i + 1}]`, P.obsidian, { bg: P.indigo, bold: true })} ${s(name, P.white, { bold: true })}` : `${s(`[${i + 1}]`, P.slate, { bg: P.panel })} ${s(name, P.slate)}`)).join('  ');

  const content = TAB_RENDERERS[tab](ctx);
  const fitted = Array.from({ length: contentH }, (_, i) => fillLine(ctx, i < content.length ? content[i] : ''));
  if (drawer) {
    const overlay = renderTaskDrawer(d, { width: W + 1, height: H, colorLevel: level, selected, drawer });
    for (let i = 0, lim = Math.min(overlay.length, fitted.length); i < lim; i += 1) fitted[fitted.length - lim + i] = overlay[overlay.length - lim + i];
  }
  const keyL = status
    ? ` ${s(status.glyph, status.color, { bold: true })} ${s(truncateAnsi(status.text, Math.max(8, inner - 18)), status.color, { bold: true })}`
    : ` ${s('1-5', P.cyan)}/${s('Tab', P.cyan)} | ${s('↑↓', P.cyan)}/${s('jk', P.cyan)} | ${s('⏎', P.cyan)} detail | ${s('x', P.cyan)} cancel | ${s('h', P.cyan)}/${s('H', P.cyan)} health | ${s('m', P.cyan)} merge | ${s('r', P.cyan)} | ${s('q', P.cyan)} quit`;
  const midRule = boxRule(W, '├', '┤', s, P.slate);
  const lines = [
    boxRule(W, '╭', '╮', s), boxRow(inner, titleL, titleR, s), boxRow(inner, statL, statR, s), midRule,
    boxRow(inner, ` ${tabBar} `, '', s), midRule, ...fitted.map((l) => `${s('│', P.slate)}${l}${s('│', P.slate)}`),
    midRule, boxRow(inner, keyL, `${s(`frame ${String(frame).padStart(4, '0')}`, P.slate)} | ${s(`${fps}fps`, P.slate)} `, s), boxRule(W, '╰', '╯', s),
  ];
  return (lines.length > H ? [lines[0], ...lines.slice(1, 1 + Math.max(0, H - 2)), lines.at(-1)].slice(0, H) : lines).join('\n');
}

/* ----------------------------- Data Collection ---------------------------- */

const HEAVY_CACHE = new WeakMap(), SKILLS_CACHE = new Map();
const emptyMcp = () => ({ summary: { total_servers: 0, registered_count: 0, clients_detected: 0, synced_pairs: 0, drift_count: 0, cached_tools_total: 0 }, clients: [], servers: [] });
const emptySkills = () => ({ summary: { skills_total: 0, clients_detected: 0, skill_synced_pairs: 0, skill_drift_count: 0, rules_detected: 0, rules_drifted: 0 }, clients: [], skills: [], rules: [] });

function getMcpSnapshot(db) {
  let c = HEAVY_CACHE.get(db);
  if (!c) { c = { at: 0, data: null }; HEAVY_CACHE.set(db, c); }
  const now = Date.now();
  if (c.data && now - c.at < 15000) return c.data;
  try { c.data = buildMcpHubSnapshot(db); } catch {
    const servers = safeAll(db, 'SELECT * FROM mcp_servers ORDER BY server_id ASC').map((r) => ({ id: r.server_id, name: r.name, transport: r.transport, enabled: Boolean(r.enabled), registered: true, client_presence: {}, tools: Number.isFinite(r.last_probe_tools_count) ? r.last_probe_tools_count : 0, last_probe_ok: r.last_probe_ok, last_probe_tools_count: r.last_probe_tools_count }));
    c.data = { summary: { ...emptyMcp().summary, total_servers: servers.length, registered_count: servers.length, cached_tools_total: servers.reduce((a, b) => a + b.tools, 0) }, clients: [], servers };
  }
  c.at = now;
  return c.data;
}

function getSkillsSnapshot(projectDir) {
  if (!projectDir) return emptySkills();
  const now = Date.now(), hit = SKILLS_CACHE.get(projectDir);
  if (hit && now - hit.at < 30000) return hit.data;
  let data;
  try { data = buildSkillsRulesSnapshot({ projectDir }); } catch { data = emptySkills(); }
  SKILLS_CACHE.set(projectDir, { at: now, data });
  return data;
}

export function collectTuiData(db, { demo = false, colorLevel = 0, width = 100, height = 32, projectDir = process.cwd(), drawerTaskId, includeRecentLogs = true } = {}) {
  const generatedAt = new Date().toISOString();
  if (demo) return buildDemoData({ colorLevel, width, height });
  if (!db || typeof db.prepare !== 'function') {
    return {
      generated_at: generatedAt, project_name: path.basename(projectDir || 'workspace'), color_level: colorLevel,
      agents: [], tasks: [], stats: { total: 0, active: 0, queued: 0, failed: 0, stalled: 0, completed: 0 }, events: [], logs: {},
      worktrees: [], merge_queue: [], rooms: { available: false, active_claims: 0, budget_policies: 0 },
      mcp: emptyMcp(), skills: emptySkills(), health: { score: null, overall: 'unknown', findings: 0, healable: 0 }, fps: 8,
    };
  }
  let hud;
  try { hud = collectHudSnapshot(db); } catch { hud = { agents: { items: [], online: 0, total: 0 }, tasks: {}, worktrees: {}, merge_queue: {}, mcp: {}, health: {} }; }
  const tasks = safeAll(db, 'SELECT task_id, title, member, role, channel, state, updated_at, created_at, error_code FROM tasks ORDER BY updated_at DESC LIMIT 80');
  const events = safeAll(db, 'SELECT id, task_id, event_type, actor, payload_json, created_at FROM events ORDER BY id DESC LIMIT 16');
  const logRows = includeRecentLogs ? safeAll(db, 'SELECT id, task_id, stream, text, created_at FROM task_logs ORDER BY id DESC LIMIT 240') : [];
  const worktrees = safeAll(db, 'SELECT task_id, repo_dir, worktree_path, branch_name, member, state, updated_at FROM worktrees ORDER BY updated_at DESC LIMIT 20');
  const queueRows = safeAll(db, `SELECT * FROM merge_queue ORDER BY CASE status WHEN 'validating' THEN 0 WHEN 'ready' THEN 1 WHEN 'queued' THEN 2 WHEN 'conflict' THEN 3 WHEN 'failed' THEN 4 ELSE 5 END, priority ASC, id ASC LIMIT 20`);

  const logBuckets = new Map();
  for (const { task_id, stream, text, created_at } of logRows) {
    const b = logBuckets.get(task_id) ?? [];
    if (!b.length) logBuckets.set(task_id, b);
    if (b.length < PREVIEW_LOG_LINES) b.unshift({ stream, text, created_at });
  }
  if (drawerTaskId && tasks.some((t) => t.task_id === drawerTaskId)) logBuckets.set(drawerTaskId, readTaskLogTail(db, drawerTaskId, DRAWER_MAX_LINES));

  const claimRow = safeGet(db, "SELECT COUNT(*) AS c FROM room_claims WHERE status = 'active' AND lease_expires_at > ?", generatedAt);
  const budgetRow = safeGet(db, 'SELECT COUNT(*) AS c FROM budget_policies');
  const rooms = { available: claimRow !== null || budgetRow !== null, active_claims: toCount(claimRow?.c), budget_policies: toCount(budgetRow?.c) };
  const wtById = new Map(worktrees.map((w) => [w.task_id, w]));
  const mergeQueue = queueRows.map((r) => ({ id: r.id, task_id: r.task_id, branch_name: r.branch_name, member: wtById.get(r.task_id)?.member || '—', priority: r.priority, status: r.status, check_summary: r.check_summary || null, conflict_files: parseJsonArray(r.conflict_files_json), updated_at: r.updated_at }));
  const mcp = getMcpSnapshot(db), skills = getSkillsSnapshot(projectDir), der = taskStatsFrom(tasks);
  return {
    generated_at: generatedAt,
    ...(db.__collabHubSnapshotAt ? { snapshot_at: db.__collabHubSnapshotAt, snapshot_mode: db.__collabHubSnapshotMode } : {}),
    project_name: path.basename(projectDir || 'workspace'), color_level: colorLevel, hud,
    agents: Array.isArray(hud.agents?.items) ? hud.agents.items : [], tasks, events, logs: Object.fromEntries(logBuckets), worktrees, merge_queue: mergeQueue, rooms, mcp, skills,
    stats: {
      ...der, total: Number(hud.tasks?.total) || der.total, active: Number.isFinite(hud.tasks?.active) ? hud.tasks.active : der.active,
      failed: Number.isFinite(hud.tasks?.failed) ? hud.tasks.failed : der.failed, stalled: Number.isFinite(hud.tasks?.stalled) ? hud.tasks.stalled : der.stalled,
      completed: Number.isFinite(hud.tasks?.completed) ? hud.tasks.completed : der.completed, online: Number(hud.agents?.online) || 0,
      agents_total: Number(hud.agents?.total) || 0, worktrees: Number(hud.worktrees?.active) || 0, mq_ready: Number(hud.merge_queue?.ready) || 0,
      mq_conflict: Number(hud.merge_queue?.conflict) || 0, mcp_registered: Number(mcp.summary?.registered_count) || 0, skills_total: Number(skills.summary?.skills_total) || 0,
      rooms_claims: rooms.active_claims, budget_policies: rooms.budget_policies, connected_clients: Number(hud.usage?.connected_clients) || 0, mcp_calls: Number(hud.usage?.mcp_calls) || 0,
    },
    health: hud.health || { score: null, overall: 'unknown', findings: 0, healable: 0 }, fps: 8,
  };
}

function buildDemoData({ colorLevel = 0, width = 100, height = 32 } = {}) {
  const now = Date.now(), iso = (ms) => new Date(now - ms).toISOString(), cp = (a, c, x) => ({ antigravity: a, claude: c, codex: x });
  const agents = [
    ['agy', 'AGY (Antigravity)', 'AGY', '●', 'online', true, false, 'desktop-native', 12],
    ['codex', 'Codex', 'COD', '●', 'online', true, false, 'desktop-native', 31],
    ['claude', 'Claude', 'CLD', '◐', 'cooldown', true, true, 'dual-mode', 180],
    ['dsh', 'WSL DSH', 'DSH', '●', 'online', true, false, 'dsh-baton', 8],
    ['muse', 'Muse (Cloud)', 'MUS', '○', 'offline', false, false, 'muse-tailnet', 940],
  ].map(([id, name, glyph, symbol, state, online, cooldown, channel, age_s]) => ({ id, name, glyph, symbol, state, online, cooldown, channel, age_s }));
  const tasks = [
    ['T-1042', 'Design 24-bit TUI cockpit layout', 'agy', 'implementer', 'running', 42e3],
    ['T-1041', 'HUD StatusLine sub-30ms SQLite snapshot', 'dsh', 'implementer', 'running', 96e3],
    ['T-1040', 'Merge queue conflict pre-flight', 'codex', 'reviewer', 'queued', 210e3],
    ['T-1038', 'Skills sync backup retention', 'claude', 'reviewer', 'stalled', 900e3, 'INPUT_REQUIRED', 'Awaiting operator reconciliation of 2 diverged skill manifests.'],
    ['T-1037', 'Worktree inline diff comments', 'agy', 'tester', 'completed', 1500e3],
    ['T-1036', 'DAG resume after relay timeout', 'dsh', 'implementer', 'failed', 2100e3, 'RELAY_TIMEOUT', 'DAG relay stopped responding after 300s.'],
  ].map(([task_id, title, member, role, state, age, error_code, error_message]) => ({
    task_id, title, member, role, channel: 'desktop-native', state, created_at: iso(age + 60e3), updated_at: iso(age), ...(error_code ? { error_code, error_message } : {}),
  }));
  const clients = [{ id: 'antigravity', name: 'Antigravity', exists: true, skills_count: 6 }, { id: 'claude', name: 'Claude Code', exists: true, skills_count: 5 }, { id: 'codex', name: 'Codex', exists: true, skills_count: 4 }];
  return {
    generated_at: new Date(now).toISOString(), project_name: 'collab-hub', color_level: colorLevel, width, height, agents, tasks,
    stats: { ...taskStatsFrom(tasks), online: 3, agents_total: 5, worktrees: 2, mq_ready: 1, mq_conflict: 1, mcp_registered: 3, skills_total: 6, rooms_claims: 3, budget_policies: 2 },
    events: [['task.running', 'agy', 'T-1042', 42e3], ['merge.ready', 'codex', 'T-1037', 320e3], ['task.stalled', 'claude', 'T-1038', 900e3]].map(([event_type, actor, task_id, age], i) => ({ id: i + 1, event_type, actor, task_id, payload_json: '{}', created_at: iso(age) })),
    logs: { 'T-1042': [{ stream: 'stdout', text: 'renderTuiFrame(data, uiState) -> 1 frame @ 8fps', created_at: iso(30e3) }], 'T-1038': [{ stream: 'system', text: 'awaiting operator reconciliation (stalled 15m)', created_at: iso(900e3) }] },
    worktrees: [{ task_id: 'T-1042', branch_name: 'collab/agy/tui-cockpit', member: 'agy', state: 'active', updated_at: iso(42e3) }],
    merge_queue: [
      { id: 3, task_id: 'T-1037', branch_name: 'collab/agy/inline-diff', member: 'agy', priority: 100, status: 'ready', check_summary: 'verify:node-test passed', conflict_files: [] },
      { id: 4, task_id: 'T-1040', branch_name: 'collab/codex/merge-preflight', member: 'codex', priority: 100, status: 'conflict', check_summary: '2 conflicts', conflict_files: ['src/dashboard.mjs'] },
    ],
    mcp: { summary: { total_servers: 3, registered_count: 3, clients_detected: 3, synced_pairs: 7, drift_count: 1, cached_tools_total: 81 }, clients, servers: [
      { id: 'collab-hub', name: 'collab-hub', transport: 'stdio', enabled: true, tools: 43, client_presence: cp('present', 'present', 'present'), last_probe_tools_count: 43 },
      { id: 'github', name: 'github', transport: 'stdio', enabled: true, tools: 26, client_presence: cp('present', 'drifted', 'present'), last_probe_tools_count: 26 },
    ] },
    skills: { summary: { skills_total: 6, clients_detected: 3, skill_synced_pairs: 5, skill_drift_count: 1, rules_detected: 3, rules_drifted: 1 }, clients, skills: [{ name: 'code-review', title: 'standards + spec review', client_presence: cp('present', 'drifted', 'present') }], rules: [{ id: 'agents', name: 'AGENTS.md', rel_path: 'AGENTS.md', status: 'present' }] },
    rooms: { available: true, active_claims: 3, budget_policies: 2 }, health: { score: 92, overall: 'healthy', findings: 2, healable: 1, active_lessons: 3 }, fps: 8,
  };
}

/* -------------------------- Interactive Cockpit --------------------------- */

export async function startInteractiveTui(db, { demo = false, fps = 8, width, height, projectDir = process.cwd(), reopenDb = null } = {}) {
  const colorLevel = detectColorSupport({ stream: process.stdout, env: process.env }).level;
  let cols = Math.max(1, clampInt(width, 1, 400, process.stdout.columns || 100)), rows = Math.max(1, clampInt(height, 1, 100, process.stdout.rows || 32));
  const rate = clampInt(fps, 1, 10, 8), interval = Math.max(100, Math.round(1000 / rate));
  const state = { tab: 0, selected: 0, frame: 0, drawer: null, status: null, cancelArm: null, forceArm: null, healArm: null };
  let closed = false, onAsyncSwap = null;
  const swapper = createReaderSwapper(db, reopenDb, {
    canReplace: canReplaceTerminalReader, isStopped: () => closed,
    onSwap: (prev, next, { isAsync }) => { const c = HEAVY_CACHE.get(prev); if (c) HEAVY_CACHE.set(next, c); if (isAsync) onAsyncSwap?.(); },
  });
  const collect = () => collectTuiData(swapper.getDb(), { demo, colorLevel, width: cols, height: rows, projectDir, includeRecentLogs: false });
  let data = collect();
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const rendered = renderTuiFrame(data, { ...state, width: cols, height: rows, colorLevel, fps: rate });
    process.stdout.write(`${rendered}\n`);
    swapper.closeOwned();
    return { mode: 'snapshot', rendered };
  }

  const out = process.stdout, input = process.stdin;
  let timer = null, statusTimer = null, armTimer = null, lastFrame = '', lastRefresh = Date.now(), loadedTail;

  await new Promise((resolve) => {
    const curDb = () => swapper.getDb(), hasDb = () => Boolean(curDb()) && typeof curDb().prepare === 'function';
    const taskList = () => orderedTasks(Array.isArray(data.tasks) ? data.tasks : []);
    const selectedTask = () => { const l = taskList(); return l[Math.min(Math.max(0, state.selected), l.length - 1)] || null; };

    const draw = (force = false) => {
      if (closed) return;
      if (!demo && (state.drawer || state.tab === TASKS_TAB)) {
        const id = state.drawer?.task_id ?? selectedTask()?.task_id, limit = state.drawer ? DRAWER_MAX_LINES : PREVIEW_LOG_LINES;
        if (id && (loadedTail?.data !== data || loadedTail.id !== id || loadedTail.limit !== limit)) {
          data.logs = { [id]: readTaskLogTail(curDb(), id, limit) };
          loadedTail = { data, id, limit };
        }
      }
      const rendered = renderTuiFrame(data, { ...state, width: cols, height: rows, colorLevel, fps: rate });
      if (force || rendered !== lastFrame) { out.write(`\x1b[H${rendered}\x1b[J`); lastFrame = rendered; }
    };
    const setStatus = (text, tone = 'info', ttlMs = 6000) => {
      state.status = { text: String(text), tone };
      if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
      if (ttlMs > 0) statusTimer = setTimeout(() => { statusTimer = null; if (!closed) { state.status = null; draw(true); } }, Math.max(250, ttlMs));
    };
    const notify = (text, tone = 'info', ttlMs = 6000) => { setStatus(text, tone, ttlMs); draw(true); };
    const clearArm = () => { if (armTimer) { clearTimeout(armTimer); armTimer = null; } Object.assign(state, { cancelArm: null, forceArm: null, healArm: null }); };
    const setArm = (slot, key, now) => {
      state[slot] = armConfirm(key, now);
      armTimer = setTimeout(() => { armTimer = null; state[slot] = null; if (!closed) draw(true); }, CONFIRM_WINDOW_MS);
    };
    const pressSlot = (slots, key, now) => {
      for (const slot of slots) {
        const v = confirmVerdict(state[slot], key, now);
        if (v === 'early') return { early: true };
        if (v === 'ready') { clearArm(); return { slot }; }
      }
      clearArm(); setArm(slots.at(-1), key, now);
      return null;
    };

    const refreshFrame = (force = false) => {
      if (closed) return;
      const prevId = state.drawer?.task_id ?? selectedTask()?.task_id;
      try { data = collect(); } catch { /* retain previous */ }
      const tasks = taskList(), idx = tasks.findIndex((t) => t.task_id === prevId);
      if (idx >= 0) state.selected = idx;
      else {
        if (state.drawer) { state.drawer = null; setStatus(`Task left the current list: ${prevId}`, 'info', 4000); }
        clearArm();
        state.selected = Math.min(state.selected, Math.max(0, tasks.length - 1));
      }
      lastRefresh = Date.now();
      if (force) draw(true);
    };
    onAsyncSwap = () => refreshFrame(true);
    const refresh = (force = false) => { swapper.tryReopen(true); refreshFrame(force); };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const t of [timer, statusTimer, armTimer]) if (t) clearTimeout(t);
      try { input.off('data', onKey); input.off('end', finish); out.off('resize', onResize); } catch {}
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'exit']) { try { process.off(sig, finish); } catch {} }
      try { process.off('uncaughtException', onFatal); input.setRawMode(false); input.pause(); } catch {}
      try { out.write('\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l'); } catch {}
      swapper.closeOwned();
    };
    const finish = () => { if (!closed) { cleanup(); resolve({ mode: 'interactive', frames: state.frame }); } };

    const selectIndex = (index) => {
      const tasks = taskList(), next = Math.min(Math.max(0, tasks.length - 1), Math.max(0, index));
      if (state.selected === next) return;
      state.selected = next;
      if (state.drawer && tasks[next]) state.drawer = { task_id: tasks[next].task_id };
      clearArm();
    };
    const toggleDrawer = () => {
      const task = selectedTask();
      if (!task) return notify('No task selected — nothing to inspect', 'warn', 4000);
      const id = String(task.task_id);
      if (state.drawer && String(state.drawer.task_id) === id) { state.drawer = null; notify(`Drawer closed | ${id}`, 'info', 2500); }
      else { state.drawer = { task_id: id }; setStatus(`Task detail | ${id} | Enter closes | x cancels`, 'info', 4000); refresh(true); }
    };

    const handleCancel = () => {
      const task = state.drawer ? resolveDrawerTask(data, state.drawer, state.selected) : selectedTask();
      if (!hasDb()) return notify('Demo mode — nothing to cancel', 'warn', 4000);
      if (!task) return notify('No task selected — nothing to cancel', 'warn', 4000);
      const id = String(task.task_id);
      if (TERMINAL_TASK_STATES.has(String(task.state || '').toLowerCase())) { clearArm(); return notify(`${id} is already terminal (${String(task.state || '').toUpperCase()})`, 'info', 5000); }
      if (isReadOnlyDb(curDb())) { clearArm(); return notify(readOnlyBanner(curDb()), 'error', 6000); }
      const press = pressSlot(['forceArm', 'cancelArm'], id, Date.now());
      if (press?.early) return;
      if (!press) return notify(`Confirm cancel ${id}? Press x again within 4s`, 'warn', CONFIRM_WINDOW_MS);
      const force = press.slot === 'forceArm';
      notify(`${force ? 'Forcing cancel' : 'Cancelling'} ${id}…`, 'warn', 0);
      Promise.resolve().then(() => cancelTask(curDb(), id, { reason: `Cancelled from interactive TUI${force ? ' (forced)' : ''}`, force }))
        .then((res) => {
          if (closed) return;
          setStatus(res?.cancelled === false ? `${id}: ${res.message || 'cancel not confirmed'}` : `Cancelled ${id}${force ? ' (forced)' : ''}`, res?.cancelled === false ? 'warn' : 'ok', res?.cancelled === false ? 9000 : 5000);
          refresh(true);
        })
        .catch((err) => {
          if (closed) return;
          if (isReadOnlyError(err)) return notify(readOnlyBanner(curDb()), 'error', 8000);
          if (!force && /Cannot confirm cancellation/i.test(String(err?.message || err))) {
            clearArm(); setArm('forceArm', id, Date.now());
            return notify(`Cancel unconfirmed for ${id} — press x again within 4s to force`, 'error', CONFIRM_WINDOW_MS);
          }
          notify(`Cancel failed: ${shortError(err)}`, 'error', 8000);
        });
    };

    const handleHealth = (apply = false) => {
      if (!hasDb()) return notify('Demo mode — health diagnostics need a live hub DB', 'warn', 5000);
      notify('Running health diagnostics…', 'info', 5000);
      setTimeout(() => {
        if (closed) return;
        let diag, preview = null;
        try { diag = diagnoseSystem(curDb()); } catch (err) { return notify(`Health check failed: ${shortError(err)}`, 'error', 8000); }
        try { preview = applySelfHeal(curDb(), { apply: false }); } catch { /* advisory */ }
        const score = Number.isFinite(diag?.health_score) ? diag.health_score : (Number.isFinite(diag?.score) ? diag.score : null);
        const healable = Number.isFinite(diag?.counts?.healable) ? diag.counts.healable : (Array.isArray(diag?.findings) ? diag.findings.filter((f) => f?.auto_healable).length : 0);
        if (!apply) return notify(`Health: ${score === null ? '—' : score} (${healable} healable) | Press Shift+H to apply`, healable > 0 ? 'warn' : 'ok', 9000);
        if (isReadOnlyDb(curDb())) return notify(readOnlyBanner(curDb()), 'error', 7000);
        const press = pressSlot(['healArm'], 'self-heal', Date.now());
        if (press?.early) return;
        if (!press) return notify(`Confirm apply self-heal (${healable} healable)? Press Shift+H again within 4s`, 'warn', CONFIRM_WINDOW_MS);
        try {
          const res = applySelfHeal(curDb(), { apply: true });
          setStatus(`Healed ${res?.healed_count ?? 0} item(s) in ${(res?.actions_taken || []).length} action(s) | health ${res?.before_score ?? '—'}→${res?.after_score ?? '—'}`, 'ok', 10000);
        } catch (err) {
          const dryN = Array.isArray(preview?.actions_taken) ? preview.actions_taken.length : 0;
          setStatus(isReadOnlyError(err) ? readOnlyBanner(curDb()) : `Self-heal failed: ${shortError(err)}${dryN ? ` (dry-run proposed ${dryN} action(s))` : ''}`, 'error', 9000);
        }
        refresh(true); draw(true);
      }, 0);
    };

    const handleMerge = () => {
      if (!hasDb()) return notify('Demo mode — merge queue needs a live hub DB', 'warn', 5000);
      if (isReadOnlyDb(curDb())) return notify(curDb()?.__collabHubSnapshot === true ? READ_ONLY_SNAPSHOT_BANNER : 'Read-only DB — cannot validate merge queue', 'error', 6000);
      notify('Validating merge queue…', 'info', 0);
      setTimeout(() => {
        if (closed) return;
        try {
          const res = validateMergeQueue(curDb()), rowsRes = Array.isArray(res?.results) ? res.results : [];
          const ready = rowsRes.filter((r) => r?.status === 'ready').length, blocked = rowsRes.filter((r) => r?.status === 'conflict' || r?.status === 'failed').length;
          setStatus(`Merge queue: ${(Array.isArray(res?.queue) ? res.queue.length : rowsRes.length)} in queue | ${ready} ready | ${blocked} blocked | ${rowsRes.length} re-checked`, blocked > 0 ? 'warn' : 'ok', 9000);
        } catch (err) {
          setStatus(isReadOnlyError(err) ? 'Read-only DB — cannot validate merge queue' : `Merge validation failed: ${shortError(err)}`, 'error', 9000);
        }
        refresh(true); draw(true);
      }, 0);
    };

    const dismiss = () => {
      if (state.drawer) { state.drawer = null; return notify('Drawer closed', 'info', 2000); }
      if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
      if (state.status) { state.status = null; draw(true); }
    };
    const KEY_MAP = {
      q: finish, '\x03': finish, esc: dismiss, '\r': toggleDrawer, '\n': toggleDrawer, enter: toggleDrawer,
      '\t': () => { state.tab = mod(state.tab + 1, TUI_TABS.length); },
      up: () => selectIndex(state.selected - 1), k: () => selectIndex(state.selected - 1),
      down: () => selectIndex(state.selected + 1), j: () => selectIndex(state.selected + 1),
      home: () => selectIndex(0), g: () => selectIndex(0), end: () => selectIndex((data.tasks?.length ?? 0) - 1), G: () => selectIndex((data.tasks?.length ?? 0) - 1),
      x: handleCancel, h: () => handleHealth(false), H: () => handleHealth(true), m: handleMerge, r: () => refresh(true),
    };
    const handle = (key) => (key >= '1' && key <= '5' ? (state.tab = mod(Number(key) - 1, TUI_TABS.length)) : KEY_MAP[key]?.());

    let inPaste = false;
    const MUTATING = new Set(['x', 'H', 'm']);
    const onKey = (chunk) => {
      if (closed) return;
      let str = String(chunk);
      if (inPaste) { const e = str.indexOf('\x1b[201~'); if (e < 0) return; str = str.slice(e + 6); inPaste = false; }
      str = str.replace(/\x1b\[200~[\s\S]*?\x1b\[201~/g, '');
      const open = str.indexOf('\x1b[200~');
      if (open >= 0) { str = str.slice(0, open); inPaste = true; }
      let handledMut = false;
      for (let i = 0; i < str.length && !closed;) {
        if (str[i] === '\x1b') {
          let j = i + 1;
          if (str[j] === '[' || str[j] === 'O') {
            j += 1; while (j < str.length && !/[@-~]/.test(str[j])) j += 1;
            const seq = str.slice(i, Math.min(str.length, j + 1));
            if (seq.endsWith('A')) handle('up'); else if (seq.endsWith('B')) handle('down');
            else if (seq.endsWith('Z')) state.tab = mod(state.tab - 1, TUI_TABS.length);
            else if (seq.endsWith('H')) handle('home'); else if (seq.endsWith('F')) handle('end');
            i = Math.min(str.length, j + 1); continue;
          }
          handle('esc'); i += 1; continue;
        }
        const ch = str[i++];
        if (MUTATING.has(ch)) { if (handledMut) continue; handledMut = true; }
        handle(ch);
      }
      if (!closed) draw();
    };

    const onResize = () => { cols = Math.max(1, clampInt(out.columns, 1, 400, cols)); rows = Math.max(1, clampInt(out.rows, 1, 100, rows)); draw(true); };
    const onFatal = (err) => { finish(); throw err; };
    try { input.setRawMode(true); input.resume(); input.setEncoding('utf8'); } catch { /* fallback */ }
    out.write('\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[2J\x1b[H');
    input.on('data', onKey); input.once('end', finish); out.on('resize', onResize);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, finish);
    process.once('exit', finish); process.once('uncaughtException', onFatal);
    draw(true);
    timer = setInterval(() => {
      if (closed) return;
      state.frame += 1;
      if (Date.now() - lastRefresh >= 4000) refresh(false);
      draw();
    }, interval);
  });
  return { mode: 'interactive', frames: state.frame };
}

export default { renderTuiFrame, renderTaskDrawer, startInteractiveTui, collectTuiData, TUI_TABS, TUI_KEYBINDINGS };
