import { createHash } from 'node:crypto';
import { MAIL_BASE_URL, WORKSPACE_ROOT } from './config.mjs';
import { clampInt, safeJsonParse } from './kernel/util.mjs';

const MAIL_ENDPOINT = `${MAIL_BASE_URL}/mcp/`;
const DEFAULT_TIMEOUT_MS = 3500;
let cachedSessionId = null;

async function mailRpc(method, params, { timeoutMs = DEFAULT_TIMEOUT_MS, endpoint = MAIL_ENDPOINT } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (cachedSessionId) headers['mcp-session-id'] = cachedSessionId;
  const res = await fetch(endpoint, {
    method: 'POST', headers, signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ jsonrpc: '2.0', id: `ch_${Date.now()}`, method, params }),
  });
  const sid = res.headers.get('mcp-session-id');
  if (sid) cachedSessionId = sid;
  if (!res.ok) throw new Error(`mail HTTP ${res.status}`);
  const parsed = JSON.parse((await res.text()).trim());
  if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
  return parsed.result;
}

async function callMailTool(name, args, opts = {}) {
  const res = await mailRpc('tools/call', { name, arguments: args }, opts);
  if (res?.isError) throw new Error((res.content || []).map((c) => c.text || '').join(' ') || `mail tool ${name} failed`);
  if (res?.structuredContent) return res.structuredContent;
  for (const item of res?.content || []) {
    if (item.type === 'text' && item.text) {
      const parsed = safeJsonParse(item.text, null);
      if (parsed !== null) return parsed;
    }
  }
  return res;
}

const DEFAULT_MAIL_NAMES = Object.freeze({ agy: 'BlueFalcon', codex: 'GreenCastle', claude: 'AmberOwl', dsh: 'SilverWolf', muse: 'CoralCrane' });
const CUSTOM_ADJECTIVES = ['Azure', 'Cobalt', 'Jade', 'Ivory', 'Crimson', 'Golden', 'Onyx', 'Slate', 'Copper', 'Indigo', 'Emerald', 'Scarlet', 'Topaz', 'Opal', 'Cedar', 'Frost'];
const CUSTOM_NOUNS = ['Heron', 'Lynx', 'Otter', 'Hawk', 'Fox', 'Raven', 'Bison', 'Eagle', 'Viper', 'Finch', 'Moose', 'Stag', 'Wren', 'Puma', 'Badger', 'Drake'];
const resolvedAgentCache = new Map();

export function mailNameForMember(member) {
  if (DEFAULT_MAIL_NAMES[member]) return DEFAULT_MAIL_NAMES[member];
  const digest = createHash('sha256').update(String(member || 'custom')).digest();
  return CUSTOM_ADJECTIVES[digest[0] % CUSTOM_ADJECTIVES.length] + CUSTOM_NOUNS[digest[1] % CUSTOM_NOUNS.length];
}

export async function ensureMailIdentity({ projectDir, member }, opts = {}) {
  try {
    const projectKey = String(projectDir || WORKSPACE_ROOT).replaceAll('\\', '/');
    const cacheKey = `${projectKey}::${member}`;
    if (resolvedAgentCache.has(cacheKey)) return { synced: true, ...resolvedAgentCache.get(cacheKey) };
    const projRes = await callMailTool('ensure_project', { human_key: projectKey }, opts);
    const slugKey = projRes?.slug || projRes?.human_key || projectKey;
    const preferred = mailNameForMember(member);
    const baseArgs = { project_key: slugKey, program: 'collab-hub', model: member, task_description: `CollabHub ${member} participant` };
    let actualName = preferred;
    try {
      actualName = (await callMailTool('register_agent', { ...baseArgs, name: preferred }, opts))?.name || preferred;
    } catch {
      actualName = (await callMailTool('register_agent', baseArgs, opts))?.name || preferred;
    }
    resolvedAgentCache.set(cacheKey, { project_key: slugKey, agent_name: actualName });
    return { synced: true, project_key: slugKey, agent_name: actualName };
  } catch (err) { return { synced: false, reason: err.message }; }
}

export async function reserveMailPaths({ projectDir, member, paths = [], reason = '', ttlSeconds = 3600 }, opts = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return { synced: false, attempted: false, reason: 'no_paths' };
  const ident = await ensureMailIdentity({ projectDir, member }, opts);
  if (!ident.synced) return { ...ident, attempted: false };
  try {
    const result = await callMailTool('file_reservation_paths', {
      project_key: ident.project_key, agent_name: ident.agent_name, paths,
      ttl_seconds: clampInt(ttlSeconds, 60, 86400, 3600), exclusive: true,
      reason: String(reason || `CollabHub ${member} task`).slice(0, 240),
    }, opts);
    const rawGranted = Array.isArray(result?.granted) ? result.granted : (Array.isArray(result?.reservations) ? result.reservations : null);
    const conflicts = result?.conflicts || result?.data?.conflicts || [];
    return {
      synced: true, attempted: true, project_key: ident.project_key, agent_name: ident.agent_name,
      granted: rawGranted || [], granted_known: rawGranted !== null, conflicts,
      has_conflicts: Array.isArray(conflicts) && conflicts.length > 0,
    };
  } catch (err) { return { synced: false, attempted: true, reason: err.message }; }
}

function unwrapReservationArray(val) {
  if (Array.isArray(val)) return val;
  if (val && Array.isArray(val.reservations)) return val.reservations;
  return null;
}

function extractReservationList(res) {
  const direct = unwrapReservationArray(res);
  if (direct) return direct;
  if (typeof res?.text === 'string') {
    const fromText = unwrapReservationArray(safeJsonParse(res.text, null));
    if (fromText) return fromText;
  }
  if (Array.isArray(res?.contents)) {
    for (const item of res.contents) {
      const rawText = typeof item?.text === 'string' ? item.text : (typeof item?.text?.text === 'string' ? item.text.text : null);
      if (rawText !== null) {
        const parsed = unwrapReservationArray(safeJsonParse(rawText, null));
        if (parsed) return parsed;
      }
    }
  }
  return null;
}

function parsePositiveIntId(val) {
  if (typeof val === 'number') return Number.isSafeInteger(val) && val > 0 ? val : null;
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export async function findMailReservationsByToken({ projectDir, member, dispatchToken }, opts = {}) {
  const cleanTok = String(dispatchToken || '').trim();
  if (!cleanTok) return { verified: false, reason: 'dispatch_token_required' };
  const ident = await ensureMailIdentity({ projectDir, member }, opts);
  if (!ident.synced) return { verified: false, reason: ident.reason || 'mail_identity_unavailable' };
  try {
    const res = await mailRpc('resources/read', { uri: `resource://file_reservations/${encodeURIComponent(ident.project_key)}?active_only=true` }, opts);
    const list = extractReservationList(res);
    if (!Array.isArray(list)) return { verified: false, reason: 'unexpected_reservations_payload' };
    const tokRe = new RegExp(`(?:^|\\s)#${cleanTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s,;:)\\]])`);
    const matchedIds = [];
    for (const r of list) {
      if (!r || typeof r !== 'object') return { verified: false, reason: 'malformed_reservation_record' };
      if (r.released_ts || !tokRe.test(String(r.reason || ''))) continue;
      const rAgent = (typeof r.agent_name === 'string' && r.agent_name.trim()) ? r.agent_name.trim()
        : ((typeof r.agent === 'string' && r.agent.trim()) ? r.agent.trim() : '');
      if (!rAgent) return { verified: false, reason: 'incomplete_reservation_owner' };
      if (rAgent !== ident.agent_name) continue;
      const rid = parsePositiveIntId(r.id ?? r.file_reservation_id);
      if (rid === null) return { verified: false, reason: 'incomplete_reservation_id' };
      matchedIds.push(rid);
    }
    return { verified: true, reservation_ids: [...new Set(matchedIds)], project_key: ident.project_key, agent_name: ident.agent_name };
  } catch (err) { return { verified: false, reason: err?.message || String(err) }; }
}

export async function releaseMailPaths({ projectDir, member, paths = [], reservationIds = [], requireReservationIds = false }, opts = {}) {
  const cleanIds = Array.isArray(reservationIds) ? reservationIds.map(parsePositiveIntId).filter((n) => n !== null) : [];
  if (requireReservationIds && cleanIds.length === 0) return { synced: false, reason: 'reservation_ids_required' };
  const ident = await ensureMailIdentity({ projectDir, member }, opts);
  if (!ident.synced) return ident;
  try {
    const args = { project_key: ident.project_key, agent_name: ident.agent_name };
    if (cleanIds.length > 0) args.file_reservation_ids = cleanIds;
    else if (Array.isArray(paths) && paths.length > 0) args.paths = paths;
    return { synced: true, released: await callMailTool('release_file_reservations', args, opts) };
  } catch (err) { return { synced: false, reason: err.message }; }
}

export async function postMailUpdate({ projectDir, fromMember, toMembers = [], threadId = null, subject, bodyMd }, opts = {}) {
  const ident = await ensureMailIdentity({ projectDir, member: fromMember }, opts);
  if (!ident.synced) return ident;
  const recipients = [];
  for (const m of (toMembers.length ? toMembers : ['agy', 'codex'])) {
    const r = await ensureMailIdentity({ projectDir, member: m }, opts);
    if (r.synced) recipients.push(r.agent_name);
  }
  if (!recipients.length) return { synced: false, reason: 'no_valid_recipients' };
  try {
    const args = {
      project_key: ident.project_key, sender_name: ident.agent_name, to: [...new Set(recipients)],
      subject: String(subject || 'CollabHub update').slice(0, 180),
      body_md: String(bodyMd || '').slice(0, 16000),
      ...(threadId ? { thread_id: String(threadId) } : {}),
    };
    const result = await callMailTool('send_message', args, opts);
    const msgId = result?.deliveries?.[0]?.payload?.id || result?.message?.id || result?.id || null;
    return { synced: true, message_id: msgId !== null ? String(msgId) : null, thread_id: threadId };
  } catch (err) { return { synced: false, reason: err.message }; }
}
