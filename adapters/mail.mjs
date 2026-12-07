import path from 'node:path';
import { resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';

async function mailRpc(cfg, method, params, sessionId = null) {
  const res = await fetch(`${cfg.mailUrl}/mcp/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: `ch_${Date.now()}`, method, params }),
    signal: AbortSignal.timeout(2500),
  });
  const nextSid = res.headers.get('mcp-session-id') || sessionId;
  const text = await res.text();
  const dataLine = text.split(/\r?\n/).find((l) => l.startsWith('data:'))?.slice(5).trim() || text.trim();
  const parsed = safeJsonParse(dataLine, null);
  return { ok: res.ok && !parsed?.error, status: res.status, sessionId: nextSid, result: parsed?.result || null, error: parsed?.error || null };
}

function extractLeaseOutcome(result) {
  if (!result) return { granted: [], conflicts: [] };
  const sc = result.structuredContent;
  const text = (result.content || []).map((c) => c.text || '').join('\n').trim();
  const parsed = safeJsonParse(text, null);
  const src = (sc && typeof sc === 'object') ? sc : (parsed && typeof parsed === 'object' ? parsed : {});
  return {
    granted: Array.isArray(src.granted) ? src.granted : [],
    conflicts: Array.isArray(src.conflicts) ? src.conflicts : [],
  };
}

export async function checkMailHubAvailable(cfg = resolveRuntimeConfig()) {
  try {
    const r = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: '11.0.0' } });
    return { ok: r.ok, url: cfg.mailUrl, status: r.status };
  } catch (err) {
    return { ok: false, url: cfg.mailUrl, error: err.message };
  }
}

export async function acquireMailFileLease(cfg = resolveRuntimeConfig(), { projectDir, paths = [], agentName = 'CollabHub', ttlSeconds = 1800 } = {}) {
  if (!paths.length) return { ok: true, skipped: true, reason: 'no_paths' };
  try {
    const init = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: '11.0.0' } });
    if (!init.ok) return { ok: false, skipped: true, reason: `mail_unavailable:${init.status}` };
    const humanKey = path.resolve(projectDir);
    await mailRpc(cfg, 'tools/call', { name: 'ensure_project', arguments: { human_key: humanKey } }, init.sessionId);
    await mailRpc(cfg, 'tools/call', {
      name: 'register_agent',
      arguments: { project_key: humanKey, name: agentName, program: 'collab-hub', model: 'orchestrator' },
    }, init.sessionId).catch(() => {});
    const res = await mailRpc(cfg, 'tools/call', {
      name: 'file_reservation_paths',
      arguments: { project_key: humanKey, agent_name: agentName, paths, ttl_seconds: ttlSeconds, exclusive: true, reason: 'collab-hub-v11 disjoint worktree' },
    }, init.sessionId);
    const { granted, conflicts } = extractLeaseOutcome(res.result);
    const ok = Boolean(res.ok && !res.result?.isError && conflicts.length === 0);
    return {
      ok,
      tool: 'mcp-agent-mail:file_reservation_paths',
      session_id: init.sessionId,
      granted,
      conflicts,
      ...(conflicts.length ? { reason: 'lease_conflict' } : {}),
      result: res.result,
    };
  } catch (err) {
    return { ok: false, skipped: true, reason: err.message };
  }
}

export async function releaseMailFileLease(cfg = resolveRuntimeConfig(), { projectDir, paths = [], agentName = 'CollabHub' } = {}) {
  try {
    const init = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: '11.0.0' } });
    if (!init.ok) return { ok: false, skipped: true };
    const res = await mailRpc(cfg, 'tools/call', {
      name: 'release_file_reservations',
      arguments: { project_key: path.resolve(projectDir), agent_name: agentName, ...(paths.length ? { paths } : {}) },
    }, init.sessionId);
    return { ok: res.ok, tool: 'mcp-agent-mail:release_file_reservations', result: res.result };
  } catch (err) {
    return { ok: false, skipped: true, reason: err.message };
  }
}
