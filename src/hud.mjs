/**
 * CollabHub — Ultra-fast read-only HUD, StatusLine & Glance renderer.
 * Zero npm dependencies; `collectHudSnapshot()` reads SQLite ONLY (0 fs.existsSync, 0 process.kill).
 */

import { canReplaceTerminalReader, getMemberStatuses } from './db.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { getTaskStepStats } from './step-parser.mjs';
import {
  AGENT_GLYPHS, AGENT_ORDER, HUD_PALETTE, ONLINE_STATES, PULSE_FRAMES, STATE_SYMBOLS,
  agentColor, boxRule, cardRow, clampInt, createReaderSwapper, detectColorSupport,
  displayWidth, formatAge, gradientText, healthColor, makePainter, mod, padAnsi,
  renderBar, safeAll, safeGet, sanitizeTerminalText, stripAnsi, toInt, truncateAnsi,
} from './term-kit.mjs';

export {
  HUD_PALETTE, sanitizeTerminalText, stripAnsi, displayWidth, truncateAnsi,
  padAnsi, makePainter, gradientText, detectColorSupport, formatAge,
};

const P = HUD_PALETTE;
const APPROVAL_LIVE_SQL = `created_at <= ? AND (expires_at IS NULL OR expires_at > ?)
  AND ((status = 'pending' AND decided_at IS NULL) OR (decided_at IS NOT NULL AND decided_at > ?))`;
const symbolForAgent = (st) => STATE_SYMBOLS[String(st || 'unknown').toLowerCase()] || '○';
const glyphForAgent = (id) => {
  const k = String(id || '').toLowerCase();
  return AGENT_GLYPHS[k] || k.replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase() || 'AGT';
};

export function collectHudSnapshot(db, { worktreeDir, now } = {}) {
  const startedNs = process.hrtime.bigint();
  const nowMs = Number.isFinite(now) ? Number(now) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const elapsedMs = () => Math.round((Number(process.hrtime.bigint() - startedNs) / 1e6) * 100) / 100;

  if (!db || typeof db.prepare !== 'function') {
    return {
      generated_at: nowIso, snapshot_ro: false, empty_db: true,
      agents: { total: 0, online: 0, busy: 0, cooldown: 0, offline: 0, items: [] },
      tasks: { total: 0, active: 0, running: 0, queued: 0, stalled: 0, failed: 0, completed: 0, latest_age_ms: null, latest_age_human: '—', latest: null },
      worktrees: { active: 0, total: 0 }, merge_queue: { queued: 0, ready: 0, validating: 0, conflict: 0, failed: 0, merged: 0 },
      rooms: { active_claims: 0 }, mcp: { registered: 0, healthy: 0, tools: 0 },
      lessons: { active: 0, total: 0 }, health: { score: null, overall: 'no-db', findings: 0, healable: 0 },
      duration_ms: elapsedMs(),
    };
  }

  let statuses = [];
  try { statuses = getMemberStatuses(db); } catch { statuses = []; }
  if (!Array.isArray(statuses) || !statuses.length) {
    statuses = safeAll(db, 'SELECT * FROM member_status ORDER BY member ASC').map((r) => ({
      member: r.member, name: r.member, state: r.state || 'unknown', channel: r.channel || '',
      age_s: Number.isFinite(Date.parse(r.checked_at)) ? Math.max(0, Math.round((nowMs - Date.parse(r.checked_at)) / 1000)) : null,
      in_cooldown: false,
    }));
  }
  const agentItems = statuses.map((a) => {
    const state = String(a.state || 'unknown').toLowerCase();
    return {
      id: a.member, name: a.name || a.member, glyph: glyphForAgent(a.member), symbol: symbolForAgent(state),
      state, online: ONLINE_STATES.has(state), cooldown: Boolean(a.in_cooldown) || state === 'cooldown',
      channel: a.channel || '', age_s: Number.isFinite(a.age_s) ? a.age_s : null,
    };
  }).sort((a, b) => (AGENT_ORDER[a.id] ?? 99) - (AGENT_ORDER[b.id] ?? 99) || String(a.id).localeCompare(String(b.id))).slice(0, 12);

  const agents = {
    total: agentItems.length, online: agentItems.filter((a) => a.online).length,
    busy: agentItems.filter((a) => a.state === 'busy' || a.state === 'running').length,
    cooldown: agentItems.filter((a) => a.state === 'cooldown' || a.cooldown).length,
    offline: agentItems.filter((a) => !a.online).length, items: agentItems,
  };

  const tAgg = safeGet(db, `SELECT COUNT(*) AS total,
    COALESCE(SUM(CASE WHEN state IN ('running','dispatching','dispatched') THEN 1 ELSE 0 END), 0) AS active,
    COALESCE(SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END), 0) AS running,
    COALESCE(SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
    COALESCE(SUM(CASE WHEN state IN ('stalled','uncertain','needs_input') THEN 1 ELSE 0 END), 0) AS stalled,
    COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
    COALESCE(SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END), 0) AS completed FROM tasks`) || {};
  const latest = safeGet(db, 'SELECT task_id, title, member, state, updated_at FROM tasks ORDER BY updated_at DESC LIMIT 1');
  const latestMs = latest && Number.isFinite(Date.parse(latest.updated_at)) ? Math.max(0, nowMs - Date.parse(latest.updated_at)) : null;
  const tasks = {
    total: toInt(tAgg.total), active: toInt(tAgg.active), running: toInt(tAgg.running), queued: toInt(tAgg.queued),
    stalled: toInt(tAgg.stalled), failed: toInt(tAgg.failed), completed: toInt(tAgg.completed),
    latest_age_ms: latestMs, latest_age_human: formatAge(latestMs),
    latest: latest ? { task_id: latest.task_id, title: latest.title, member: latest.member, state: latest.state, updated_at: latest.updated_at } : null,
  };

  const wtAgg = safeGet(db, "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END), 0) AS active FROM worktrees") || {};
  const queue = { total: 0, queued: 0, ready: 0, conflict: 0, failed: 0, validating: 0, merged: 0, mergeable: 0 };
  for (const row of safeAll(db, 'SELECT status, COUNT(*) AS c FROM merge_queue GROUP BY status')) {
    const c = toInt(row.c); queue.total += c;
    const k = String(row.status || '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(queue, k)) queue[k] = c;
  }
  queue.mergeable = queue.ready;

  const rooms = { active_claims: toInt(safeGet(db, "SELECT COUNT(*) AS c FROM room_claims WHERE status = 'active' AND lease_expires_at > ?", nowIso)?.c) };
  const mcpAgg = safeGet(db, `SELECT COUNT(*) AS total,
    COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled,
    COALESCE(SUM(CASE WHEN last_probe_ok = 1 THEN 1 ELSE 0 END), 0) AS probed,
    COALESCE(SUM(CASE WHEN last_probe_ok = 1 THEN last_probe_tools_count ELSE 0 END), 0) AS tools FROM mcp_servers`) || {};
  const lesAgg = safeGet(db, 'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS active FROM incident_lessons') || {};
  const lessons = { total: toInt(lesAgg.total), active: toInt(lesAgg.active) };

  let stuckLoops = 0;
  let health = { score: null, overall: 'unknown', findings: 0, healable: 0, active_lessons: lessons.active, last_heal_at: null };
  try {
    const sum = getSelfImproveSummary(db, { ...(worktreeDir ? { worktreeDir } : {}), sqlOnly: true });
    stuckLoops = toInt(sum?.stuck_loops_count);
    health = {
      score: Number.isFinite(sum?.health_score) ? sum.health_score : null, overall: sum?.overall || 'unknown',
      findings: toInt(sum?.findings_count), healable: toInt(sum?.healable_count),
      active_lessons: toInt(sum?.active_lessons), last_heal_at: sum?.last_heal_at || null,
    };
  } catch { /* fallback health */ }

  const aprAgg = safeGet(db, `SELECT COUNT(*) AS pending FROM approval_requests WHERE ${APPROVAL_LIVE_SQL}`, nowIso, nowIso, nowIso) || {};
  const uAgg = safeGet(db, 'SELECT COUNT(*) AS clients, COALESCE(SUM(mcp_calls), 0) AS calls, COALESCE(SUM(est_mcp_tokens), 0) AS mcp_tokens FROM client_usage_telemetry') || {};

  return {
    generated_at: nowIso,
    ...(db.__collabHubSnapshotAt ? { snapshot_at: db.__collabHubSnapshotAt, snapshot_mode: db.__collabHubSnapshotMode } : {}),
    worktree_dir: worktreeDir || null, agents, tasks,
    worktrees: { total: toInt(wtAgg.total), active: toInt(wtAgg.active) }, merge_queue: queue, rooms,
    mcp: { registered: toInt(mcpAgg.total), enabled: toInt(mcpAgg.enabled), probed: toInt(mcpAgg.probed), tools: toInt(mcpAgg.tools) },
    lessons, graph: { assets: toInt(safeGet(db, 'SELECT COUNT(*) AS total FROM asset_nodes')?.total), pending_approvals: toInt(aprAgg.pending), stuck_loops: stuckLoops },
    usage: { connected_clients: toInt(uAgg.clients), mcp_calls: toInt(uAgg.calls), est_mcp_tokens: toInt(uAgg.mcp_tokens) },
    health, duration_ms: elapsedMs(),
  };
}

const snapshotLabel = (snap) => (snap.snapshot_at ? `${snap.snapshot_mode === 'checkpoint' ? 'CHECKPOINT ' : 'SNAP '}${snap.snapshot_at.slice(11, 16)}` : (snap.snapshot_ro ? 'SNAP' : ''));

function renderOneLine(snap, { width, level, frame }) {
  const s = makePainter(level);
  const { agents = {}, tasks = {}, merge_queue: q = {}, mcp = {}, worktrees: wt = {}, health = {}, usage = {}, graph = {} } = snap;
  const score = Number.isFinite(health.score) ? health.score : null, hc = healthColor(score);
  const pulse = PULSE_FRAMES[mod(frame, PULSE_FRAMES.length)], sep = ` ${s('│', P.slate)} `;
  const badge = snapshotLabel(snap) ? ` ${s(snapshotLabel(snap), P.amber)}` : '';

  const brand = `${s(pulse, P.emerald, { bold: true })} ${gradientText('COLLAB HUB', P.indigo, P.cyan, level, { bold: true })}${badge}`;
  const shortBrand = `${s(pulse, P.emerald, { bold: true })} ${s('HUB', P.indigo, { bold: true })}${badge}`;
  const healthSeg = `${s('♥', hc)}${s(score === null ? '—' : String(score), hc, { bold: true })}`;
  const agentSeg = (agents.items || []).slice(0, 5).map((a) => s(`${a.glyph}${a.symbol}`, agentColor(a.state))).join(' ') || s('NO AGENTS', P.slate);
  const taskSeg = `${s(`⚡${toInt(tasks.active)}`, P.cyan, { bold: true })} ${s(`⛔${toInt(tasks.failed)}`, tasks.failed ? P.rose : P.slate)} ${s(`⏸${toInt(tasks.stalled)}`, tasks.stalled ? P.amber : P.slate)}`;
  const wtSeg = s(`WT${toInt(wt.active)}`, P.slate);
  const mqSeg = `${s('MQ', P.slate)} ${s(`${toInt(q.ready)}✓`, q.ready ? P.emerald : P.slate)} ${s(`${toInt(q.conflict)}⚠`, q.conflict ? P.rose : P.slate)}`;
  const mcpSeg = `${s('MCP', P.slate)}${s(String(toInt(mcp.registered)), P.indigo)}`;
  const extras = [
    toInt(graph.pending_approvals) > 0 && `${s('APR', P.slate)}${s(String(toInt(graph.pending_approvals)), P.amber, { bold: true })}`,
    toInt(graph.stuck_loops) > 0 && `${s('STK', P.slate)}${s(String(toInt(graph.stuck_loops)), P.rose, { bold: true })}`,
    (usage.connected_clients > 0 || usage.mcp_calls > 0) && `${s('CLI', P.slate)}${s(String(toInt(usage.connected_clients)), P.emerald)}/${s(`${toInt(usage.mcp_calls)}c`, P.cyan)}`,
  ].filter(Boolean);
  const tiers = [
    [108, [brand, healthSeg, agentSeg, taskSeg, wtSeg, mqSeg, mcpSeg, ...extras, s(tasks.latest_age_human || '—', P.slate)]],
    [88, [brand, healthSeg, agentSeg, taskSeg, wtSeg, mqSeg, mcpSeg]],
    [70, [shortBrand, healthSeg, agentSeg, taskSeg, mqSeg, mcpSeg]],
    [54, [shortBrand, healthSeg, agentSeg, taskSeg, mqSeg]],
    [40, [shortBrand, healthSeg, taskSeg, mqSeg]],
    [24, [healthSeg, taskSeg]],
    [0, [healthSeg]],
  ];
  const out = (tiers.find(([min]) => width >= min) || tiers.at(-1))[1].join(sep);
  return truncateAnsi(out, width, displayWidth(out) > width ? '…' : '');
}

function renderCard(snap, { width, level, frame }) {
  const s = makePainter(level), W = clampInt(width, 16, 78, 68), inner = W - 2;
  const { agents = {}, tasks = {}, merge_queue: q = {}, mcp = {}, worktrees: wt = {}, lessons = {}, health = {}, graph = {} } = snap;
  const score = Number.isFinite(health.score) ? health.score : null, hc = healthColor(score);
  const pulse = PULSE_FRAMES[mod(frame, PULSE_FRAMES.length)];
  const glyphs = (agents.items || []).slice(0, 5).map((a) => s(`${a.glyph}${a.symbol}`, agentColor(a.state))).join(' ') || s('—', P.slate);
  let title = ' COLLAB HUB | MISSION CONTROL ', right = ` ♥${score === null ? '—' : score} `, pad = W - 4 - displayWidth(title) - displayWidth(right);
  if (pad < 1) { title = ' COLLAB HUB '; pad = W - 4 - displayWidth(title) - displayWidth(right); }
  if (pad < 1) { right = ''; pad = Math.max(0, W - 4 - displayWidth(title)); }
  const top = `${s('╭─', P.indigo)}${s(title, P.white, { bold: true })}${s('─'.repeat(Math.max(0, pad)), P.slate)}${s(right, hc, { bold: true })}${s('─╮', P.indigo)}`;
  const row = (l, r = '') => cardRow(inner, l, r, s);
  const rows = [
    ...(snapshotLabel(snap) ? [row(` ${s(snapshotLabel(snap), P.amber)}`)] : []),
    row(` ${s(pulse, P.emerald)} ${s('FLEET', P.slate)}  ${glyphs}`, `${s(`${toInt(agents.online)}/${toInt(agents.total)}`, P.emerald, { bold: true })} `),
    row(` ${s('⚡', P.cyan)} ${s('TASKS', P.slate)}  ${s(`active ${toInt(tasks.active)}`, P.cyan)} | ${s(`failed ${toInt(tasks.failed)}`, tasks.failed ? P.rose : P.slate)} | ${s(`stalled ${toInt(tasks.stalled)}`, tasks.stalled ? P.amber : P.slate)} | ${s(`done ${toInt(tasks.completed)}`, P.emerald)}`, `${s('⏱', P.slate)} ${s(tasks.latest_age_human || '—', P.slate)} `),
    row(` ${s('▦', P.indigo)} ${s('WORKTREES', P.slate)} ${s(String(toInt(wt.active)), P.indigo)}   ${s('⧉', P.indigo)} ${s('MERGE', P.slate)} ${s(`${toInt(q.ready)} ready`, q.ready ? P.emerald : P.slate)} | ${s(`${toInt(q.conflict)} conflict`, q.conflict ? P.rose : P.slate)}`),
    row(` ${s('⚙', P.indigo)} ${s('MCP', P.slate)} ${s(String(toInt(mcp.registered)), P.indigo)} registered | ${s(`${toInt(mcp.tools)} tools`, P.cyan)}   ${s('▤', P.indigo)} ${s(`${toInt(lessons.active)} lessons`, P.slate)}`),
  ];
  if (toInt(graph.assets) > 0 || toInt(graph.pending_approvals) > 0 || toInt(graph.stuck_loops) > 0) {
    rows.push(row(` ${s('⬡', P.cyan)} ${s('GRAPH', P.slate)} ${s(`${toInt(graph.assets)} assets`, P.cyan)} | ${s(`${toInt(graph.pending_approvals)} apr`, graph.pending_approvals ? P.amber : P.slate)} | ${s(`${toInt(graph.stuck_loops)} stuck`, graph.stuck_loops ? P.rose : P.slate)}`));
  }
  rows.push(row(` ${s('♥', hc)} ${s('HEALTH', P.slate)} ${renderBar(score, Math.min(24, Math.max(6, inner - 34)), s)} ${s(score === null ? '—' : String(score), hc, { bold: true })} ${s(String(health.overall || 'unknown').toUpperCase(), hc)}`));
  if (tasks.latest) rows.push(row(` ${s('◆', P.indigo)} ${s('LATEST', P.slate)} ${s(sanitizeTerminalText(String(tasks.latest.state || '')).toUpperCase(), P.cyan)} ${truncateAnsi(sanitizeTerminalText(tasks.latest.title || tasks.latest.task_id || ''), Math.max(4, inner - 24), '…')}`));
  return [top, ...rows, boxRule(W, '╰', '╯', s)].join('\n');
}

function renderJson(snap) {
  const { agents = {}, tasks = {}, merge_queue: q = {}, mcp = {}, worktrees: wt = {}, health = {} } = snap;
  return JSON.stringify({
    ts: snap.generated_at || null,
    ...(snap.snapshot_at ? { snapshot_at: snap.snapshot_at, snapshot_mode: snap.snapshot_mode } : {}),
    health: Number.isFinite(health.score) ? health.score : null, overall: health.overall || 'unknown',
    agents: { online: toInt(agents.online), total: toInt(agents.total) },
    tasks: { active: toInt(tasks.active), failed: toInt(tasks.failed), stalled: toInt(tasks.stalled), completed: toInt(tasks.completed), latest_age: tasks.latest_age_human || null },
    worktrees: { active: toInt(wt.active) }, merge_queue: { ready: toInt(q.ready), conflict: toInt(q.conflict), queued: toInt(q.queued) },
    mcp: { registered: toInt(mcp.registered), tools: toInt(mcp.tools) },
    graph: snap.graph || { assets: 0, pending_approvals: 0, stuck_loops: 0 },
    usage: snap.usage || { connected_clients: 0, mcp_calls: 0, est_mcp_tokens: 0 },
  });
}

export function renderStatusLine(snap, { width, colorLevel = 0, frame = 0, format = 'statusline' } = {}) {
  const safe = snap || {}, level = clampInt(colorLevel, 0, 3, 0), cols = clampInt(width, 20, 400, 100), tick = Number.isFinite(frame) ? Math.floor(frame) : 0;
  return format === 'json' ? renderJson(safe) : (format === 'card' ? renderCard(safe, { width: cols, level, frame: tick }) : renderOneLine(safe, { width: cols, level, frame: tick }));
}

export function readStdinJson({ timeoutMs = 250, stream = process.stdin } = {}) {
  return new Promise((resolve) => {
    if (!stream || stream.isTTY || stream.readableEnded) { resolve(null); return; }
    let buf = '', settled = false, timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const [ev, fn] of [['data', onData], ['end', finish], ['error', finish]]) { try { stream.off(ev, fn); } catch {} }
      try { stream.pause(); } catch {}
      const text = buf.trim();
      if (!text) { resolve(null); return; }
      try { resolve(JSON.parse(text)); } catch { resolve(null); }
    };
    const onData = (chunk) => {
      buf += chunk;
      if (buf.length > 1024 * 1024) { finish(); return; }
      if (buf.includes('\n') && buf.trim()) { try { JSON.parse(buf.trim()); finish(); } catch { /* wait */ } }
    };
    timer = setTimeout(finish, Math.max(20, Math.min(5000, timeoutMs)));
    try { stream.setEncoding('utf8'); stream.on('data', onData); stream.once('end', finish); stream.once('error', finish); stream.resume?.(); }
    catch { finish(); }
  });
}

export async function runHudCli(db, { format = 'statusline', watch = false, intervalMs = 250, width, stdinJson = null, worktreeDir, reopenDb = null, stream = process.stdout, env = process.env } = {}) {
  let context = typeof stdinJson === 'string' ? (() => { try { return JSON.parse(stdinJson); } catch { return null; } })() : stdinJson;
  if (context == null) context = await readStdinJson();
  let stopped = false, frame = 0, timer = null, cursorHidden = false, altScreen = false, snapshot = null;
  const { promise: done, resolve: finish } = Promise.withResolvers();
  const refreshSnap = (h) => {
    try { const fresh = collectHudSnapshot(h, { worktreeDir }); if (context && typeof context === 'object') fresh.context = context; snapshot = fresh; }
    catch { /* keep previous */ }
  };
  const swapper = createReaderSwapper(db, reopenDb, { canReplace: canReplaceTerminalReader, isStopped: () => stopped, onSwap: (_p, next) => refreshSnap(next) });
  snapshot = collectHudSnapshot(swapper.getDb(), { worktreeDir });
  if (context && typeof context === 'object') snapshot.context = context;

  const colorLevel = detectColorSupport({ stream, env, allowPipedAnsi: Boolean(context) }).level;
  const fmt = format === 'card' ? 'card' : (format === 'json' ? 'json' : 'statusline');
  const paint = () => renderStatusLine(snapshot, { width: clampInt(width || stream?.columns || 100, 10, 400, 100), colorLevel, frame, format: fmt });
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    if (cursorHidden || altScreen) { try { stream.write(`\x1b[0m${cursorHidden ? '\x1b[?25h' : ''}${altScreen ? '\x1b[?1049l' : ''}`); } catch {} }
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) { try { process.off(sig, onSignal); } catch {} }
    try { process.off('exit', stop); } catch {}
    swapper.closeOwned();
    finish();
  };
  const onSignal = () => { stop(); try { stream.write('\n'); } catch {} process.exitCode = 0; };
  let rendered = paint();
  if (!watch || !stream?.isTTY) { try { stream.write(`${rendered}\n`); } catch {} stop(); return { snapshot, rendered, stop, done }; }

  const tick = Math.max(100, Math.min(1000, Math.round(Number(intervalMs) || 250)));
  let tickCount = 0;
  try { stream.write(fmt === 'card' ? '\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H' : '\x1b[?25l'); altScreen = fmt === 'card'; cursorHidden = true; } catch {}
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, onSignal);
  process.once('exit', stop);
  try { stream.write(fmt === 'card' ? `\x1b[2J\x1b[H${rendered}` : rendered); } catch {}

  timer = setInterval(() => {
    if (stopped) return;
    frame += 1; tickCount += 1;
    if (tickCount % 16 === 0) swapper.tryReopen(true);
    if (tickCount % 4 === 0) refreshSnap(swapper.getDb());
    rendered = paint();
    try { stream.write(fmt === 'card' ? `\x1b[H\x1b[J${rendered}` : `\r\x1b[2K${rendered}`); } catch {}
  }, tick);
  return { snapshot, rendered, stop, done };
}

export function buildGlanceState(db, { nowMs = Date.now() } = {}) {
  const members = db ? (getMemberStatuses(db) || []) : [], nowIso = new Date(nowMs).toISOString();
  const cols = 'task_id, member, role, title, prompt, state, branch_name, worktree_path, error_code, error_message, updated_at, created_at';
  const tasks = [];
  if (db) {
    const seen = new Set();
    for (const t of [
      ...safeAll(db, `SELECT ${cols} FROM tasks WHERE state IN ('running','dispatching','dispatched','needs_input','stalled','uncertain') ORDER BY updated_at DESC LIMIT 200`),
      ...safeAll(db, `SELECT ${cols} FROM tasks ORDER BY updated_at DESC LIMIT 120`),
    ]) {
      if (t?.task_id && !seen.has(t.task_id)) { seen.add(t.task_id); tasks.push(t); }
    }
    tasks.sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
  }
  const approvals = db ? safeAll(db, `SELECT approval_id, member, action_type, summary, risk_level, resume_payload_json, created_at FROM approval_requests WHERE ${APPROVAL_LIVE_SQL} ORDER BY created_at ASC LIMIT 20`, nowIso, nowIso, nowIso) : [];
  const mergeQueue = db ? safeAll(db, "SELECT task_id, branch_name, status FROM merge_queue WHERE status IN ('queued','ready','conflict') LIMIT 30") : [];
  const openImprovements = db ? toInt(safeGet(db, "SELECT COUNT(*) AS c FROM improvement_items WHERE status = 'open'")?.c) : 0;
  const cooldownEvents = db ? safeAll(db, "SELECT actor, created_at FROM events WHERE event_type = 'cooldown.reset_ready' AND created_at >= ? ORDER BY created_at DESC LIMIT 12", new Date(nowMs - 15 * 60 * 1000).toISOString()) : [];

  const latestBy = new Map(), byMember = new Map(), cdBy = new Map();
  for (const t of tasks) {
    const mk = String(t.member || '').toLowerCase();
    if (!mk) continue;
    if (!latestBy.has(mk)) latestBy.set(mk, t);
    if (!byMember.has(mk)) byMember.set(mk, []);
    byMember.get(mk).push(t);
  }
  for (const ev of cooldownEvents) { const mk = String(ev.actor || '').toLowerCase(); if (mk && !cdBy.has(mk)) cdBy.set(mk, ev); }

  const attentionQueue = [], queuedIds = new Set();
  const pushAttn = (kind, id, task_id, agent, risk, text, refMs, actions) => {
    if (task_id) queuedIds.add(task_id);
    attentionQueue.push({ kind, id, task_id, agent, risk, one_liner: sanitizeTerminalText(text).slice(0, 72), wait_ms: Math.max(0, nowMs - refMs), actions });
  };

  for (const ap of approvals) {
    let linked = null;
    try { linked = ap.resume_payload_json ? JSON.parse(ap.resume_payload_json)?.task_id || null : null; } catch { linked = null; }
    pushAttn('approval', ap.approval_id, linked, ap.member || 'system', ap.risk_level || 'medium', ap.summary || ap.action_type || 'Pending approval', Date.parse(ap.created_at || '') || nowMs, ['approve', 'reject', 'open']);
  }
  for (const t of tasks) {
    const isNeeds = t.state === 'needs_input', isStuck = isNeeds || t.state === 'stalled' || t.state === 'uncertain';
    const updMs = Date.parse(t.updated_at || t.created_at || '') || nowMs, mk = String(t.member || '').toLowerCase();
    const isRecentFail = t.state === 'failed' && latestBy.get(mk)?.task_id === t.task_id && (nowMs - updMs) <= 24 * 3600 * 1000;
    if (!isStuck && !isRecentFail) continue;
    const cdEv = cdBy.get(mk), cdMs = cdEv ? (Date.parse(cdEv.created_at || '') || 0) : 0;
    if (!isNeeds && cdEv && cdMs >= updMs) {
      pushAttn('cooldown_ready', t.task_id, t.task_id, t.member || cdEv.actor || 'auto', 'low', `Cooldown reset: inspect and retry ${t.title || t.task_id}`, cdMs, ['open', 'dismiss']);
    } else {
      pushAttn(isNeeds ? 'needs_input' : (t.state === 'failed' ? 'failed_task' : 'stalled_task'), t.task_id, t.task_id, t.member || 'auto', isNeeds || t.state === 'failed' ? 'high' : 'medium', t.error_message || t.title || t.prompt || t.error_code || t.state, updMs, isNeeds ? ['resolve', 'open'] : ['open', 'dismiss']);
    }
  }
  for (const ev of cooldownEvents) {
    const latest = latestBy.get(String(ev.actor || '').toLowerCase());
    if (latest && !queuedIds.has(latest.task_id) && ['failed', 'stalled', 'uncertain', 'needs_input'].includes(latest.state)) {
      pushAttn('cooldown_ready', latest.task_id, latest.task_id, ev.actor, 'low', `Cooldown reset: inspect and retry ${latest.title || latest.task_id}`, Date.parse(ev.created_at || '') || nowMs, ['open', 'dismiss']);
    }
  }
  attentionQueue.sort((a, b) => b.wait_ms - a.wait_ms);

  const memberCtx = (m) => {
    const key = String(m.member || '').toLowerCase(), list = byMember.get(key) || [];
    const urgent = attentionQueue.find((q) => String(q.agent || '').toLowerCase() === key);
    const active = list.find((t) => ['running', 'dispatching', 'dispatched'].includes(t.state));
    return { list, urgent, active, targetTid: active?.task_id || urgent?.task_id || list[0]?.task_id || null };
  };
  const stepStatsMap = getTaskStepStats(db, members.map((m) => memberCtx(m).targetTid).filter(Boolean));
  const herd = members.map((m) => {
    const { list, urgent, active, targetTid } = memberCtx(m), refTask = active || list[0] || null;
    const [status, statusColor] = urgent ? [urgent.kind === 'failed_task' ? 'blocked' : 'needs_you', 'red']
      : (active ? ['working', 'amber'] : (['offline', 'error', 'stale'].includes(m.state) ? ['offline', 'gray'] : (list[0]?.state === 'completed' ? ['done', 'green'] : ['idle', 'green'])));
    const doneN = list.filter((t) => t.state === 'completed').length, pipTot = Math.min(5, Math.max(list.length, active ? 1 : 0)) || 1;
    const pipDone = status === 'done' ? pipTot : Math.min(pipTot, active ? Math.max(1, doneN % pipTot) : doneN);
    const realSteps = targetTid ? stepStatsMap.get(targetTid) : null;
    const oneLiner = urgent ? urgent.one_liner : (active ? sanitizeTerminalText(active.title || active.prompt || 'Running task').slice(0, 56) : (list[0]?.title ? sanitizeTerminalText(list[0].title).slice(0, 56) : (status === 'offline' ? 'Offline or not started' : 'Standing by')));
    return {
      member: m.member, name: m.name || m.member, channel: m.channel || '', status, status_color: statusColor,
      current_task_id: targetTid, branch: refTask?.branch_name || null, one_liner: oneLiner,
      step_pips: realSteps?.total > 0 ? { done: realSteps.done, total: realSteps.total, errors: realSteps.errors, source: 'task_steps' } : { done: pipDone, total: pipTot, source: 'task_summary' },
      elapsed_ms: Math.max(0, nowMs - (Date.parse(refTask?.updated_at || m.last_seen || '') || nowMs)),
    };
  });

  const counts = {
    needs_you: attentionQueue.length, working: herd.filter((h) => h.status === 'working').length,
    idle: herd.filter((h) => h.status === 'idle' || h.status === 'done').length,
    offline: herd.filter((h) => h.status === 'offline').length, queued_merges: mergeQueue.length, open_improvements: openImprovements,
  };
  const lines = [
    `${counts.needs_you > 0 ? `NEEDS YOU: ${counts.needs_you}` : 'ALL CLEAR'} | working ${counts.working} | idle ${counts.idle} | offline ${counts.offline} | merges ${counts.queued_merges}`,
    ...herd.slice(0, 8).map((h) => `[${h.status_color === 'red' ? '!' : (h.status_color === 'amber' ? '*' : (h.status_color === 'green' ? '+' : '-'))} ${h.status.padEnd(9)}] ${String(h.member).padEnd(8)}${h.branch ? ` | ${h.branch}` : ''} | ${h.one_liner} (${h.step_pips.done}/${h.step_pips.total})`),
  ];
  return { generated_at: nowIso, counts, attention_queue: attentionQueue.slice(0, 12), herd, compact_text: lines.join('\n') };
}

export default { collectHudSnapshot, buildGlanceState, detectColorSupport, renderStatusLine, runHudCli };
