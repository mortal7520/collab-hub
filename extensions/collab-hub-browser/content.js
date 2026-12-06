// CollabHub — Shadow DOM Chat-Box Companion (Loopback telemetry only; reads composer on click)
'use strict';

(() => {
  if (document.getElementById('collabhub-shadow-host')) return;
  const esc = (v) => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  const fmtTok = (n) => { const x = Number(n) || 0; return x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : (x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : String(x)); };

  const host = document.createElement('div');
  host.id = 'collabhub-shadow-host';
  host.style.cssText = 'position:fixed;right:18px;bottom:22px;z-index:2147483640;font-family:system-ui,-apple-system,sans-serif;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    :host { all: initial; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #e2e8f0; }
    * { box-sizing: border-box; } [hidden] { display: none !important; }
    .pill-btn, .drawer { border: 1px solid rgba(129, 140, 248, 0.4); color: #f8fafc; font-size: 12px; backdrop-filter: blur(14px); }
    .pill-btn { display: inline-flex; align-items: center; gap: 7px; padding: 7px 12px; border-radius: 999px; background: rgba(15, 23, 42, 0.92); font-weight: 600; cursor: pointer; box-shadow: 0 10px 28px -10px rgba(0, 0, 0, 0.75); }
    .drawer { width: 340px; max-height: 76vh; overflow-y: auto; border-radius: 13px; background: rgba(11, 16, 32, 0.96); color: #e2e8f0; padding: 12px; margin-bottom: 8px; box-shadow: 0 18px 42px -12px rgba(0, 0, 0, 0.85); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; } .dot.ok { background: #34d399; box-shadow: 0 0 8px #34d399; }
    .head, .ag { display: flex; align-items: center; justify-content: space-between; gap: 8px; } .head, .kpis, .agents { margin-bottom: 10px; }
    .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; } .kpi { border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 8px; padding: 6px; background: rgba(15, 23, 42, 0.8); }
    .lbl { font-size: 9.5px; text-transform: uppercase; color: #94a3b8; display: block; } .val { font-size: 13px; font-weight: 700; font-family: ui-monospace, monospace; }
    .agents { display: flex; flex-direction: column; gap: 5px; max-height: 150px; overflow-y: auto; } .ag { padding: 5px 8px; border-radius: 7px; background: rgba(30, 41, 59, 0.55); border: 1px solid rgba(148, 163, 184, 0.14); }
    .row { display: flex; gap: 6px; margin-bottom: 6px; } input, select, button.act { border-radius: 7px; border: 1px solid rgba(148, 163, 184, 0.28); color: #f8fafc; }
    input, select { min-width: 0; padding: 5px 8px; background: #0f172a; font-size: 11.5px; } input { flex: 1; }
    button.act { background: #1e293b; padding: 5px 9px; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; } button.act.pri { background: #6366f1; border-color: #6366f1; }
    .route-card { border: 1px solid rgba(99, 102, 241, 0.45); border-radius: 8px; padding: 7px 9px; background: rgba(99, 102, 241, 0.12); margin-bottom: 8px; } .muted { color: #94a3b8; font-size: 11px; }
  </style>
  <div id="drawer" class="drawer" hidden>
    <div class="head"><strong>⚡ CollabHub Chat-Box HUD</strong><div style="display:flex;gap:5px"><button type="button" class="act" id="btnOpen">Workbench ↗</button><button type="button" class="act" id="btnClose" aria-label="Collapse">×</button></div></div>
    <div class="kpis"><div class="kpi"><span class="lbl">Today Tok</span><span class="val" id="kTok">0</span></div><div class="kpi"><span class="lbl">Cost</span><span class="val" id="kCost">$0.00</span></div><div class="kpi"><span class="lbl">Health</span><span class="val" id="kHealth">—</span></div></div>
    <div class="agents" id="agentsBox"></div>
    <div class="row"><input id="promptIn" placeholder="Task prompt or click Route Draft…" /><select id="stratSel"><option value="balanced">balanced</option><option value="quality">quality</option><option value="cost">cost</option><option value="speed">speed</option></select></div>
    <div class="row"><button type="button" class="act pri" id="btnRoute">Route Prompt</button><button type="button" class="act" id="btnRouteDraft">Route Draft</button><button type="button" class="act" id="btnInsert">Insert into Chat</button></div>
    <div id="routeOut" class="route-card" hidden></div>
    <div id="note" class="muted">Loopback-only metadata | Zero cookies accessed</div>
  </div>
  <button type="button" class="pill-btn" id="togglePill"><span class="dot" id="dot"></span><span id="pillText">CollabHub HUD</span></button>`;

  (document.body || document.documentElement).appendChild(host);
  const $ = (sel) => shadow.querySelector(sel);
  let latestOverview = null, latestRoute = null, routeRequest = 0;

  const findComposer = () => Array.from(document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], div[contenteditable="true"].ProseMirror, div[contenteditable="true"]'))
    .find((el) => !host.contains(el) && el.getBoundingClientRect().width > 120 && el.getBoundingClientRect().height > 20) || null;

  function insertIntoComposer(text) {
    const el = findComposer();
    if (!el) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const next = el.value ? `${el.value}\n\n${text}` : text;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter ? setter.call(el, next) : (el.value = next);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    const sel = window.getSelection(), range = document.createRange();
    range.selectNodeContents(el); range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
    document.execCommand('insertText', false, (el.textContent ? '\n\n' : '') + text);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    return true;
  }

  function renderSnapshot(ov) {
    latestOverview = ov;
    const set = (sel, v) => { $(sel).textContent = v; };
    if (!ov) {
      $('#dot').className = 'dot'; set('#pillText', 'CollabHub offline');
      for (const id of ['#kTok', '#kCost', '#kHealth']) set(id, '—');
      set('#agentsBox', 'Telemetry unavailable.'); latestRoute = null; routeRequest += 1; $('#routeOut').hidden = true;
      return;
    }
    const tot = ov.live_usage?.totals || {}, health = ov.self_improve?.health_score ?? 100, agents = ov.live_usage?.agents || [];
    $('#dot').className = 'dot ok';
    set('#pillText', `CollabHub ♥${health} | ${agents.length} agents | ${fmtTok(tot.today_tokens || 0)}`);
    set('#kTok', fmtTok(tot.today_tokens || 0));
    set('#kCost', `$${Number(tot.est_cost_usd_today || 0).toFixed(2)}`);
    set('#kHealth', `${health}/100`);
    $('#agentsBox').innerHTML = agents.slice(0, 6).map((a) => `<div class="ag"><span><strong>${esc(a.name)}</strong> <span class="muted">${esc(a.status)}</span></span><span class="muted">${esc(fmtTok(a.today_tokens || 0))} | $${esc(Number(a.est_cost_usd_7d || 0).toFixed(2))}</span></div>`).join('') || '<div class="muted">No live agent telemetry yet.</div>';
  }

  const poll = () => chrome.runtime.sendMessage({ type: 'GET_SNAPSHOT' }, (resp) => renderSnapshot(chrome.runtime.lastError || !resp?.ok ? null : resp.data));

  function runRoute(promptText) {
    const id = ++routeRequest, box = $('#routeOut');
    latestRoute = null; box.hidden = true;
    chrome.runtime.sendMessage({ type: 'ROUTE_PROMPT', prompt: String(promptText || '').trim(), strategy: $('#stratSel').value || 'balanced' }, (resp) => {
      const err = chrome.runtime.lastError;
      if (id !== routeRequest) return;
      box.hidden = false;
      if (err || !resp?.ok || !resp.data?.recommended) {
        box.textContent = err?.message || resp?.error || (resp?.ok ? 'No eligible agent matched this request.' : 'CollabHub routing is unavailable.');
        return;
      }
      latestRoute = resp.data;
      const r = resp.data.recommended;
      box.innerHTML = `<strong>Best: ${esc(r.name)} (${esc(r.model_tier)}) | ${esc(r.score)}</strong><div class="muted">${esc(resp.data.task_classification?.category || '')} | ${(r.routing_reasons || []).map(esc).join(' | ')}</div>`;
    });
  }

  for (const [sel, fn] of [
    ['#togglePill', () => { $('#drawer').hidden = !$('#drawer').hidden; }],
    ['#btnClose', () => { $('#drawer').hidden = true; }],
    ['#btnOpen', () => window.open('http://127.0.0.1:5290/', '_blank', 'noopener')],
    ['#btnRoute', () => runRoute($('#promptIn').value)],
    ['#btnRouteDraft', () => {
      const el = findComposer();
      const draft = el ? ('value' in el && typeof el.value === 'string' ? el.value : el.textContent || '').trim() : '';
      if (draft) $('#promptIn').value = draft;
      runRoute(draft || $('#promptIn').value);
    }],
    ['#btnInsert', () => {
      const rec = latestRoute?.recommended;
      if (!rec && !latestOverview) { $('#note').textContent = 'Live CollabHub telemetry is unavailable.'; return; }
      const tot = latestOverview?.live_usage?.totals || {};
      const snippet = rec
        ? `[CollabHub Route] Best=${rec.name} (${rec.model_tier}, score=${rec.score}) :: ${(rec.routing_reasons || []).join('; ')}`
        : `[CollabHub HUD] Today=${fmtTok(tot.today_tokens || 0)} tok ($${Number(tot.est_cost_usd_today || 0).toFixed(2)}), Health=${latestOverview?.self_improve?.health_score ?? 100}/100`;
      $('#note').textContent = insertIntoComposer(snippet) ? 'Inserted live context into chat composer!' : 'No active chat input found on this page.';
    }],
  ]) $(sel).addEventListener('click', fn);

  poll();
  setInterval(() => { if (!document.hidden) poll(); }, 8000);
})();
