import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { MAIL_BASE_URL } from './config.mjs';

const endpoint = `${MAIL_BASE_URL}/mcp/`;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
let sessionId = null;

export function createSseParser(onEvent) {
  let buffer = '';
  let dataLines = [];
  const flushEvent = () => { if (dataLines.length > 0) { onEvent(dataLines.join('\n')); dataLines = []; } };
  const feedLine = (rawLine) => {
    if (rawLine === '') flushEvent();
    else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''));
  };
  return {
    push(chunk) {
      buffer += chunk;
      if (buffer.length > MAX_FRAME_BYTES) throw new Error(`SSE buffer exceeded ${MAX_FRAME_BYTES} byte limit`);
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        feedLine(buffer.slice(0, nl).replace(/\r$/, ''));
        buffer = buffer.slice(nl + 1);
      }
    },
    end() {
      if (buffer.length > 0) { feedLine(buffer.replace(/\r$/, '')); buffer = ''; }
      flushEvent();
    },
  };
}

export function parseSseEvents(text) {
  const events = [];
  const parser = createSseParser((ev) => events.push(ev));
  parser.push(String(text || ''));
  parser.end();
  return events;
}

const writeJson = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const writeErr = (id, code, message) => writeJson({ jsonrpc: '2.0', id, error: { code, message } });
const activeControllers = new Set();

function startProxy() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const abortAll = () => {
    for (const ac of activeControllers) { try { ac.abort(); } catch { /* ignore already aborted */ } }
    activeControllers.clear();
  };
  rl.on('close', abortAll);
  process.on('SIGINT', () => { abortAll(); process.exit(0); });
  process.on('SIGTERM', () => { abortAll(); process.exit(0); });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { writeErr(null, -32700, 'Parse error'); return; }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sessionId ? { 'mcp-session-id': sessionId } : {}) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    activeControllers.add(controller);

    try {
      const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(msg), signal: controller.signal });
      const nextSession = res.headers.get('mcp-session-id');
      if (nextSession) sessionId = nextSession;
      if (!hasId) { try { await res.body?.cancel(); } catch { /* ignore cancel error */ } return; }
      if (!res.ok) { writeErr(msg.id, -32001, `mcp-agent-mail HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`); return; }

      if ((res.headers.get('content-type') || '').includes('text/event-stream') && res.body) {
        let emitted = 0;
        const decoder = new TextDecoder();
        const parser = createSseParser((payload) => {
          try { writeJson(JSON.parse(payload)); emitted += 1; } catch { /* skip keepalive/non-JSON comment events */ }
        });
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(decoder.decode(value, { stream: true }));
        }
        parser.push(decoder.decode());
        parser.end();
        if (emitted === 0) writeErr(msg.id, -32002, 'mcp-agent-mail SSE stream contained no valid JSON-RPC payload');
      } else {
        const text = await res.text();
        if (text.length > MAX_FRAME_BYTES) { writeErr(msg.id, -32002, 'mcp-agent-mail response exceeded 4MB safety cap'); return; }
        if (text.trim()) {
          try { writeJson(JSON.parse(text.trim())); }
          catch { writeErr(msg.id, -32002, `mcp-agent-mail returned non-JSON body: ${text.slice(0, 160)}`); }
        }
      }
    } catch (err) {
      if (hasId) writeErr(msg.id, -32000, `mcp-agent-mail proxy error (${endpoint}): ${err.message}`);
    } finally { clearTimeout(timer); activeControllers.delete(controller); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) startProxy();
