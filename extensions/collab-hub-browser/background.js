// CollabHub — MV3 Loopback-Only Background Bridge (Zero Cookies, Read-Only GET)
'use strict';

async function fetchLoopbackJson(pathname) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2200);
  try {
    const res = await fetch(`http://127.0.0.1:5290${pathname}`, { method: 'GET', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  const path = msg.type === 'GET_SNAPSHOT' ? '/api/overview'
    : (msg.type === 'ROUTE_PROMPT' ? `/api/route/recommend?${new URLSearchParams({ prompt: String(msg.prompt || '').slice(0, 800), role: String(msg.role || 'researcher'), strategy: String(msg.strategy || 'balanced') })}` : null);
  if (!path) return false;
  fetchLoopbackJson(path).then((data) => sendResponse({ ok: true, data }), (err) => sendResponse({ ok: false, error: String(err.message || err) }));
  return true;
});
