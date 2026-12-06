'use strict';

const vscode = require('vscode');
const http = require('node:http');
const crypto = require('node:crypto');

const cfgNum = (key, def, min, max, int = false) => {
  const raw = Number(vscode.workspace.getConfiguration('collabHub').get(key, def));
  if (!Number.isFinite(raw) || (int && !Number.isInteger(raw))) return def;
  return raw < min || raw > max ? (int ? def : Math.max(min, Math.min(max, raw))) : raw;
};
const getLoopbackPort = () => cfgNum('port', 5290, 1024, 65535, true);
const getPollMs = () => cfgNum('pollIntervalSec', 6, 3, 60) * 1000;
const fmtTok = (n) => { const x = Number(n) || 0; return x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : (x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : String(x)); };

function requestLocalJson(method, pathName, bodyObj = null) {
  const payload = bodyObj ? JSON.stringify(bodyObj) : null;
  const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload, 'utf8'), 'X-CollabHub-CSRF': '1' } : {};
  return new Promise((resolve, reject) => {
    let done = false, bytes = 0;
    const finish = (err, val) => { if (!done) { done = true; clearTimeout(deadline); err ? reject(err) : resolve(val); } };
    const req = http.request({ hostname: '127.0.0.1', port: getLoopbackPort(), path: pathName, method, headers, timeout: 1500 }, (res) => {
      const chunks = [];
      res.on('data', (c) => { if ((bytes += c.length) > 512 * 1024) req.destroy(new Error('Response exceeded 512KB limit')); else chunks.push(c); });
      res.on('error', finish);
      res.on('end', () => {
        const s = res.statusCode;
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(s < 200 || s >= 300 ? new Error(`HTTP ${s}${typeof data?.error === 'string' ? `: ${data.error}` : ''}`) : null, data);
        } catch (err) { finish(s < 200 || s >= 300 ? new Error(`HTTP ${s}`) : err); }
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error('request deadline exceeded')), 2500);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', finish);
    if (payload) req.write(payload);
    req.end();
  });
}

function renderShellHtml() {
  const nonce = crypto.randomBytes(16).toString('hex');
  const kpis = [['Today Tok', 'kpiTodayTok', '0'], ['Cost Today', 'kpiCostToday', '$0.00'], ['MCP Calls', 'kpiMcpCalls', '0']]
    .map(([l, id, v]) => `<div class="kpi"><span class="kpi-l">${l}</span><span class="kpi-v mono" id="${id}">${v}</span></div>`).join('');
  const btns = [['btnPanel', 'Pin Split', 'sec', ''], ['btnCopyCtx', 'Copy Ctx', 'sec', ' title="Copy compact fleet context for chat"'], ['btnWeb', 'Web', 'sec', ''], ['btnSync', '↻', '', ' aria-label="Refresh telemetry" title="Refresh telemetry"']]
    .map(([id, t, c, attr]) => `<button id="${id}" type="button"${c ? ` class="${c}"` : ''}${attr}>${t}</button>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  * { box-sizing: border-box; } body { margin: 0; padding: 0 10px 14px; font-family: var(--vscode-font-family); color: var(--vscode-foreground); font-size: 12px; }
  code { background: var(--vscode-textCodeBlock-background); padding: 2px 5px; border-radius: 4px; }
  .card, .kpi, .agent-card { border: 1px solid var(--vscode-panel-border); border-radius: 7px; background: var(--vscode-editor-background); }
  .card { margin-top: 10px; padding: 12px; background: var(--vscode-sideBar-background); }
  .sticky-hud { position: sticky; top: 0; z-index: 20; padding: 8px 0; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); border-bottom: 1px solid var(--vscode-panel-border); backdrop-filter: blur(8px); }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .title, .kpi-v { font-weight: 700; font-size: 12px; } .pill { font-size: 10px; padding: 2px 6px; border-radius: 999px; border: 1px solid var(--vscode-panel-border); }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 7px; } .kpi { padding: 5px 6px; } .kpi-l { font-size: 9.5px; opacity: 0.72; display: block; }
  .section { margin-top: 10px; } .sec-title { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; opacity: 0.75; margin-bottom: 6px; font-weight: 700; }
  .agent-card { padding: 7px 8px; margin-bottom: 6px; } .bar { height: 4px; border-radius: 99px; background: var(--vscode-panel-border); margin: 5px 0 4px; overflow: hidden; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, #6366f1, #38bdf8); } .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 5px; background: #64748b; }
  .dot.active { background: #34d399; } .dot.recent { background: #38bdf8; } .mono { font-family: var(--vscode-editor-font-family, monospace); font-size: 10.5px; } .sub { opacity: 0.75; margin-top: 2px; }
  .input-row { display: flex; gap: 5px; } input { flex: 1; min-width: 0; padding: 5px 7px; border-radius: 5px; border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); background: var(--vscode-input-background); color: var(--vscode-input-foreground); font-size: 11px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; border-radius: 5px; padding: 4px 8px; cursor: pointer; font-size: 11px; }
  button.sec { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); } .route-out { margin-top: 6px; padding: 7px 8px; border-radius: 6px; border: 1px solid #6366f1; }
</style></head><body>
  <div id="offlineBox" class="card" hidden><strong>CollabHub Daemon Offline</strong><p>Start Mission Control: <code>collab-hub start</code> or <code>collab-hub cockpit --dock</code></p><button id="btnRetry" type="button">Retry Connection</button></div>
  <div id="liveContent">
    <div class="sticky-hud">
      <div class="row"><span class="title">⚡ CollabHub Live HUD</span><span class="pill" id="hudHealthPill">Connecting…</span></div>
      <div class="kpis">${kpis}</div>
      <div class="row" style="margin-top:6px">${btns}</div>
    </div>
    <div class="section"><div class="sec-title">Connected Agents &amp; Usage</div><div id="agentList"><div class="sub">No agent telemetry yet.</div></div></div>
    <div class="section"><div class="sec-title">Model-Strength Smart Router</div>
      <div class="input-row"><input id="routePrompt" aria-label="Task prompt for smart router" placeholder="Task e.g. Audit SSRF / Write README" /><button id="btnRoute" type="button">Route</button></div>
      <div id="routeOutWrap"></div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const $ = (id) => document.getElementById(id);
    const esc = (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    const fmtTok = (n) => { const x = Number(n) || 0; return x >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : (x >= 1e3 ? (x / 1e3).toFixed(1) + 'k' : String(x)); };
    for (const [id, type] of [['btnRetry', 'refresh'], ['btnSync', 'refresh'], ['btnPanel', 'openCockpit'], ['btnCopyCtx', 'copyContext'], ['btnWeb', 'openWorkbench']]) $(id).addEventListener('click', () => vscode.postMessage({ type }));
    $('btnRoute').addEventListener('click', () => vscode.postMessage({ type: 'routeCheck', prompt: $('routePrompt').value || '' }));
    window.addEventListener('message', ({ data: msg }) => {
      if (msg?.type !== 'snapshot') return;
      const snap = msg.snapshot || {}, ov = snap.overview, online = Boolean(snap.online && ov);
      $('offlineBox').hidden = online; $('liveContent').hidden = !online;
      if (!online) return;
      const tot = ov.live_usage?.totals || {}, agents = ov.live_usage?.agents || [], members = ov.members || [];
      $('hudHealthPill').textContent = '♥' + (ov.self_improve?.health_score ?? 100) + ' | ' + members.filter((m) => ['online', 'idle'].includes(m.state)).length + '/' + members.length;
      $('kpiTodayTok').textContent = fmtTok(tot.today_tokens);
      $('kpiCostToday').textContent = '$' + Number(tot.est_cost_usd_today || 0).toFixed(2);
      $('kpiMcpCalls').textContent = String(tot.mcp_calls_total || 0);
      const maxTok = Math.max(1, ...agents.map((a) => a.total_7d_tokens || a.today_tokens || 1));
      $('agentList').innerHTML = agents.slice(0, 8).map((a) => {
        const pct = Math.max(4, Math.round(((a.total_7d_tokens || a.today_tokens || 0) / maxTok) * 100));
        const cost = Number(a.est_cost_usd_7d || 0).toFixed(2);
        return '<div class="agent-card">'
          + '<div class="row"><span><span class="dot ' + esc(a.status) + '"></span><strong>' + esc(a.name) + '</strong></span>'
          + '<span class="mono">' + esc(fmtTok(a.today_tokens)) + ' | $' + esc(cost) + '</span></div>'
          + '<div class="bar"><div class="bar-fill" style="width:' + pct + '%"></div></div>'
          + '<div class="sub mono">' + esc(a.last_model || a.transport || 'local') + ' | ' + esc(a.mcp_calls || 0) + ' calls | ' + esc(a.last_tool || '-') + '</div>'
          + '</div>';
      }).join('') || '<div class="sub">No agent telemetry yet.</div>';
      const r = snap.route?.recommended;
      $('routeOutWrap').innerHTML = r
        ? '<div class="route-out"><strong>Best Match: ' + esc(r.name) + '</strong>'
          + '<div class="sub mono">' + esc(snap.route?.task_classification?.category || '')
          + ' (' + esc(snap.route?.task_classification?.complexity || '') + ') | score ' + esc(r.score) + '</div>'
          + '<div class="sub">' + (r.routing_reasons || []).map(esc).join(' | ') + '</div></div>'
        : '';
    });
    vscode.postMessage({ type: 'ready' });
  </script></body></html>`;
}

function activate(context) {
  const statusBar = Object.assign(vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100), { command: 'collabHub.openCockpit', text: '$(pulse) CollabHub: connecting…' });
  statusBar.show();
  context.subscriptions.push(statusBar);

  const state = { sidebar: null, panel: null, cockpit: null, snap: { online: false, overview: null, route: null }, routeReq: 0, telReq: 0 };

  const pushSnapshot = () => { for (const t of [state.sidebar, state.panel, state.cockpit]) t?.webview.postMessage({ type: 'snapshot', snapshot: state.snap }); };
  const fmtAgentList = (agents, tail) => (agents || []).slice(0, 6).map((a) => `- **${a.name}** (\`${a.status}\`): ${fmtTok(a.today_tokens)} today | ${tail(a)}`).join('\n');
  const refreshTelemetry = async () => {
    const seq = ++state.telReq;
    try {
      const ov = await requestLocalJson('GET', '/api/overview');
      if (seq !== state.telReq) return;
      state.snap = { ...state.snap, online: true, overview: ov };
      const tot = ov.live_usage?.totals || {};
      statusBar.text = `$(pulse) CollabHub ♥${ov.self_improve?.health_score ?? 100} | ${tot.connected_agents || 0} agents | ${fmtTok(tot.today_tokens)} ($${Number(tot.est_cost_usd_today || 0).toFixed(2)}) | ${ov.metrics?.tasks_active ?? 0}⚡`;
      statusBar.tooltip = new vscode.MarkdownString(`**CollabHub v${ov.version || '8.0.0'}** — Click to pin beside chat\n\n${fmtAgentList(ov.live_usage?.agents, (a) => `${a.mcp_calls || 0} MCP calls`)}`);
      pushSnapshot();
    } catch (err) {
      if (seq !== state.telReq) return;
      state.routeReq += 1;
      state.snap = { online: false, overview: null, route: null };
      statusBar.text = '$(circle-slash) CollabHub telemetry unavailable'; statusBar.tooltip = err.message;
      pushSnapshot();
    }
  };

  const msgHandlers = {
    ready: pushSnapshot,
    refresh: refreshTelemetry,
    openCockpit: () => vscode.commands.executeCommand('collabHub.pinBesideChat'),
    openWorkbench: () => vscode.commands.executeCommand('collabHub.openWorkbench'),
    async copyContext() {
      if (!state.snap.online) return vscode.window.showWarningMessage('Live CollabHub telemetry is unavailable.');
      const ov = state.snap.overview, tot = ov?.live_usage?.totals || {}, rec = state.snap.route?.recommended;
      const base = `[CollabHub Live HUD] Health=${ov?.self_improve?.health_score ?? 100}/100 | Agents=${tot.connected_agents || 0} | Today=${fmtTok(tot.today_tokens)} ($${Number(tot.est_cost_usd_today || 0).toFixed(2)})`;
      await vscode.env.clipboard.writeText(rec ? `${base} | Recommended=${rec.name} (${rec.model_tier}, score=${rec.score})` : base);
      vscode.window.showInformationMessage('Copied CollabHub context pill to clipboard.');
    },
    async routeCheck(msg) {
      const seq = ++state.routeReq;
      state.snap.route = null;
      pushSnapshot();
      try {
        const route = await requestLocalJson('POST', '/api/route/recommend', { prompt: String(msg.prompt || ''), role: 'researcher', strategy: 'balanced' });
        if (seq === state.routeReq) { state.snap.route = route; pushSnapshot(); }
      } catch (err) { if (seq === state.routeReq) vscode.window.showWarningMessage(`CollabHub routing failed: ${err.message}`); }
    },
  };
  const handleMessage = (msg) => (msg && Object.hasOwn(msgHandlers, msg.type) ? msgHandlers[msg.type](msg) : undefined);
  const mountWebview = (wv) => { wv.onDidReceiveMessage(handleMessage); wv.html = renderShellHtml(); refreshTelemetry(); };
  const makeView = (key) => ({ resolveWebviewView(v) { state[key] = v; v.webview.options = { enableScripts: true }; mountWebview(v.webview); } });
  const openOrRevealCockpit = () => {
    if (state.cockpit) { state.cockpit.reveal(vscode.ViewColumn.Beside); return; }
    state.cockpit = vscode.window.createWebviewPanel('collabHubCockpit', 'CollabHub Beside-Chat HUD', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
    state.cockpit.onDidDispose(() => { state.cockpit = null; });
    mountWebview(state.cockpit.webview);
  };

  context.subscriptions.push(
    ...['sidebar', 'panel'].map((k) => vscode.window.registerWebviewViewProvider(`collabHub.${k}`, makeView(k), { webviewOptions: { retainContextWhenHidden: true } })),
    ...[
      ['refresh', refreshTelemetry], ['openCockpit', openOrRevealCockpit], ['pinBesideChat', openOrRevealCockpit],
      ['openWorkbench', () => vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${getLoopbackPort()}/`))],
    ].map(([id, fn]) => vscode.commands.registerCommand(`collabHub.${id}`, fn)),
  );

  if (vscode.chat && typeof vscode.chat.createChatParticipant === 'function') {
    context.subscriptions.push(vscode.chat.createChatParticipant('collabhub.assistant', async (request, _ctx, stream) => {
      const cmd = request.command || 'usage';
      try {
        if (cmd === 'route' || (request.prompt && cmd !== 'usage' && cmd !== 'roster')) {
          const res = await requestLocalJson('GET', `/api/route/recommend?${new URLSearchParams({ prompt: String(request.prompt || ''), role: 'researcher', strategy: 'balanced' })}`);
          const rec = res?.recommended;
          stream.markdown(rec ? `**Recommended Agent:** \`${rec.name}\` (${rec.model_tier}, score **${rec.score}**)\n\nCategory: \`${res.task_classification?.category}\` | Reasons: ${(rec.routing_reasons || []).join(', ')}` : 'No online agent matched the request.');
        } else if (cmd === 'roster') {
          const res = await requestLocalJson('GET', '/api/overview');
          stream.markdown(`### CollabHub Fleet Roster\n${(res?.members || []).map((m) => `- **${m.name || m.member}**: \`${m.state}\` (${m.channel || 'native'})`).join('\n') || 'No agents registered.'}`);
        } else {
          const res = await requestLocalJson('GET', '/api/usage/live'), t = res?.totals || {};
          const top = fmtAgentList(res?.agents, (a) => `$${Number(a.est_cost_usd_7d || 0).toFixed(2)} (7d)`);
          stream.markdown(`### CollabHub Live Usage\n- Today: **${fmtTok(t.today_tokens)}** | Cost: **$${Number(t.est_cost_usd_today || 0).toFixed(2)}** | Burn: **${fmtTok(t.tokens_per_min)}/m**\n\n${top}`);
        }
      } catch (err) { stream.markdown(`CollabHub request failed (\`127.0.0.1:${getLoopbackPort()}\`). (${err.message})`); }
      return { metadata: { command: cmd } };
    }));
  }
  const timer = setInterval(refreshTelemetry, getPollMs());
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  refreshTelemetry();
}

module.exports = { activate, deactivate() { /* noop */ } };
