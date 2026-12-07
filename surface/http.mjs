import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { nowIso, PKG_VERSION, REPO_ROOT, resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
import { listAgents, verifyAuditChain } from '../core/db.mjs';
import { decideApproval, listApprovals, requireApproval, verifyWindowsHelloConsent } from '../core/gates.mjs';
import { reconcileOnce, startReconciler } from '../core/reconcile.mjs';
import { cancelTask, createTask, executeTask, getTask, listTasks, planExecution, steerTask } from '../core/runtime.mjs';
import { probeLocalSurfaces, verifyTools } from '../core/tools.mjs';
import { checkMailHubAvailable, mergeWorktree, removeWorktree } from '../adapters/vcs.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { handleMcpJsonRpc } from './mcp.mjs';

const MAX_BODY_BYTES = 512 * 1024;
const STARTED_AT = Date.now();

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    // P0-2: Enforce application/json on ALL POSTs so cross-origin text/plain simple requests are rejected!
    if (!ct.startsWith('application/json')) {
      return reject(Object.assign(new Error('Content-Type must be application/json'), { status_code: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }));
    }
    let buf = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) { reject(Object.assign(new Error('Body too large'), { status_code: 413 })); req.destroy(); return; }
      buf += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!buf.trim()) return resolve({});
      const parsed = safeJsonParse(buf, null);
      if (parsed === null || typeof parsed !== 'object') return reject(Object.assign(new Error('Invalid JSON body'), { status_code: 400 }));
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function safeTokenMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function buildUsageLive(db) {
  const agents = listAgents(db);
  const completed = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'completed'").get().n;
  const active = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('running', 'dispatched')").get().n;
  return {
    generated_at: nowIso(), version: PKG_VERSION,
    totals: { today_tokens: 0, total_7d_tokens: 0, est_cost_usd_7d: 0, est_cache_savings_usd_7d: 0, mcp_calls_total: completed + active, cache_hit_rate_pct: 0 },
    agents: agents.map((a) => ({ agent_id: a.id, status: a.status, today_tokens: 0 })),
  };
}

function makePairingCode() {
  const hex = randomBytes(4).toString('hex').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

/**
 * Hardened loopback HTTP server:
 * - Zero token leakage on GET / or on disk (one-time console pairing code or Windows Hello UV -> HttpOnly cookie)
 * - Strict Host + exact-port Origin + Sec-Fetch-Site: same-origin + X-CollabHub-CSRF: 1 + application/json
 */
export function createHttpServer(db, cfg = resolveRuntimeConfig(), {
  startLoop = true,
  reconcileIntervalMs = 15000,
  verifyHumanPresence = (msg) => verifyWindowsHelloConsent(msg),
} = {}) {
  const sseClients = new Set();
  const uiHtmlPath = path.join(REPO_ROOT, 'surface', 'ui.html');
  const uiJsPath = path.join(REPO_ROOT, 'surface', 'ui.js');
  // In-memory only: NEVER written to disk, NEVER returned by GET /, /api/status, /mcp, or hooks!
  const humanSessionToken = randomBytes(32).toString('hex');
  let pairingCode = makePairingCode();
  let pairingCodeUsed = false;
  let pairFailures = 0;

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) { try { res.write(frame); } catch { sseClients.delete(res); } }
  };

  let boundPort = cfg.port;
  const getAllowedHosts = () => {
    const port = boundPort || cfg.port;
    return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  };
  const getAllowedOrigins = () => {
    const port = boundPort || cfg.port;
    return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]);
  };

  const assertHost = (req) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (!getAllowedHosts().has(host)) {
      throw Object.assign(new Error(`Rejected Host header: ${host}`), { status_code: 403, code: 'HOST_REJECTED' });
    }
  };
  const assertPostGuard = (req) => {
    const origin = req.headers.origin;
    if (origin && !getAllowedOrigins().has(String(origin).toLowerCase())) {
      throw Object.assign(new Error(`Rejected Origin header: ${origin}`), { status_code: 403, code: 'ORIGIN_REJECTED' });
    }
    if (origin && req.headers['x-collabhub-csrf'] !== '1') {
      throw Object.assign(new Error('Missing X-CollabHub-CSRF: 1 header'), { status_code: 403, code: 'CSRF_REQUIRED' });
    }
  };
  // P0-A & P0-2: Strict browser-only guard for /api/pair, /api/approvals, and /api/gate
  const assertStrictBrowserPost = (req) => {
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!origin) throw Object.assign(new Error('Origin header is required'), { status_code: 403, code: 'ORIGIN_REQUIRED' });
    if (!getAllowedOrigins().has(origin)) {
      throw Object.assign(new Error(`Rejected Origin header: ${origin}`), { status_code: 403, code: 'ORIGIN_REJECTED' });
    }
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() !== 'same-origin') {
      throw Object.assign(new Error('Sec-Fetch-Site: same-origin header is required'), { status_code: 403, code: 'SEC_FETCH_SITE_REQUIRED' });
    }
    if (req.headers['x-collabhub-csrf'] !== '1') {
      throw Object.assign(new Error('Missing X-CollabHub-CSRF: 1 header'), { status_code: 403, code: 'CSRF_REQUIRED' });
    }
  };
  const assertHumanSessionCookie = (req) => {
    const cookies = parseCookies(req.headers.cookie);
    if (!safeTokenMatch(cookies.ch_human_session, humanSessionToken)) {
      throw Object.assign(new Error('Paired human browser session cookie required (pair via /api/pair first)'), { status_code: 403, code: 'HUMAN_AUTH_REQUIRED' });
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      if (addr && typeof addr === 'object') boundPort = addr.port;
      assertHost(req);

      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const p = url.pathname;
      const m = req.method || 'GET';

      if (m === 'GET' && (p === '/' || p === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(uiHtmlPath, 'utf8'));
        return;
      }
      if (m === 'GET' && p === '/ui.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(uiJsPath, 'utf8'));
        return;
      }

      // 1. Health
      if (m === 'GET' && p === '/api/health') {
        return sendJson(res, 200, { ok: true, version: PKG_VERSION, port: boundPort, db: path.basename(cfg.dbPath), uptime_s: Math.floor((Date.now() - STARTED_AT) / 1000), ts: nowIso() });
      }
      // 2. Status snapshot
      if (m === 'GET' && p === '/api/status') {
        const mail = await checkMailHubAvailable(cfg);
        const verify = url.searchParams.get('verify_tools') === '1' ? verifyTools({ cfg, writeStatus: false }) : null;
        const paired = safeTokenMatch(parseCookies(req.headers.cookie).ch_human_session, humanSessionToken);
        return sendJson(res, 200, {
          ok: true, version: PKG_VERSION, ts: nowIso(), paired,
          agents: listAgents(db),
          local_surfaces: probeLocalSurfaces(cfg),
          cooldowns: db.prepare('SELECT * FROM cooldowns ORDER BY until_at DESC').all(),
          approvals: listApprovals(db, { limit: 40 }),
          tasks: listTasks(db, { limit: 40 }),
          audit_chain: verifyAuditChain(db),
          mail_hub: mail,
          ...(verify ? { tools: verify } : {}),
        });
      }
      // 3. Usage live (keeps ultra-burn-advisor.mjs working cleanly)
      if (m === 'GET' && p === '/api/usage/live') return sendJson(res, 200, buildUsageLive(db));
      // 4. SSE live events
      if (m === 'GET' && p === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`event: hello\ndata: ${JSON.stringify({ ts: nowIso(), version: PKG_VERSION })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      // 5. Runs: GET, POST, steer, cancel, resume (P1-6!)
      if (m === 'GET' && p.startsWith('/api/runs/')) {
        const task = getTask(db, decodeURIComponent(p.slice('/api/runs/'.length)));
        return task ? sendJson(res, 200, { ok: true, task }) : sendJson(res, 404, { ok: false, error: 'TASK_NOT_FOUND' });
      }
      if (m === 'POST' && p === '/api/runs') {
        assertPostGuard(req);
        const body = await readJsonBody(req);
        const mail = Array.isArray(body.file_sets) && body.file_sets.length >= 2 ? await checkMailHubAvailable(cfg) : { ok: true };
        const reqCaps = Array.isArray(body.required_capabilities) ? body.required_capabilities : [];
        const plan = planExecution(db, { prompt: body.prompt || '', member: body.member || 'auto', role: body.role || 'implementer', intent: body.intent || 'implement', fileSets: body.file_sets || [], requiredCapabilities: reqCaps, leasesAvailable: mail.ok });
        const task = createTask(db, { title: body.title || '', prompt: body.prompt || '', member: plan.workers[0].member, role: body.role || 'implementer', intent: body.intent || 'implement', projectDir: body.project_dir || cfg.workspaceRoot, fileSets: body.file_sets || [], requiredCapabilities: reqCaps, maxCiRounds: body.max_ci_rounds || 2 });
        if (body.execute) {
          executeTask(db, task.id, { intent: body.intent || 'implement', approvalId: body.approval_id || null, dryRun: Boolean(body.dry_run), cfg })
            .then((t) => broadcast('task', { id: t.id, status: t.status }))
            .catch(() => broadcast('task', { id: task.id, status: 'failed' }));
        }
        broadcast('task', { id: task.id, status: task.status });
        return sendJson(res, 201, { ok: true, plan, task });
      }
      if (m === 'POST' && /^\/api\/runs\/[^/]+\/(steer|cancel|resume)$/.test(p)) {
        assertPostGuard(req);
        const [, , , rawId, op] = p.split('/');
        const taskId = decodeURIComponent(rawId);
        const body = await readJsonBody(req);
        let out;
        if (op === 'cancel') out = { task: cancelTask(db, taskId, body.reason || 'cancelled_via_http') };
        else if (op === 'resume') {
          executeTask(db, taskId, { intent: body.intent || null, approvalId: body.approval_id || null, dryRun: Boolean(body.dry_run), cfg })
            .then((t) => broadcast('task', { id: t.id, status: t.status }))
            .catch((err) => {
              if (err?.status_code !== 409) broadcast('task', { id: taskId, status: getTask(db, taskId)?.status || 'failed' });
            });
          out = { resumed: true, task_id: taskId };
        } else out = await steerTask(db, taskId, String(body.message || ''), cfg);
        broadcast('task', { id: taskId, op });
        return sendJson(res, 200, { ok: true, ...out });
      }
      // 6a. One-time Browser Pairing (Windows Hello UV or one-time console pairing code -> HttpOnly cookie)
      if (m === 'POST' && p === '/api/pair') {
        assertStrictBrowserPost(req);
        const body = await readJsonBody(req);
        if (body.mode === 'winhello') {
          const presence = await verifyHumanPresence('CollabHub: Pair browser session for Tier-2 approvals');
          if (!presence.available) throw Object.assign(new Error(`Windows Hello unavailable (${presence.reason || 'n/a'})`), { status_code: 400, code: 'WINHELLO_UNAVAILABLE' });
          if (!presence.verified) throw Object.assign(new Error(`Windows Hello verification failed (${presence.reason || 'denied'})`), { status_code: 403, code: 'HUMAN_PRESENCE_FAILED' });
        } else {
          if (pairFailures >= 5) throw Object.assign(new Error('Pairing locked after too many failed attempts'), { status_code: 429, code: 'PAIRING_LOCKED' });
          const supplied = String(body.code || '').trim().toUpperCase();
          if (pairingCodeUsed || !safeTokenMatch(supplied, pairingCode)) {
            pairFailures += 1;
            if (pairFailures >= 5) pairingCode = makePairingCode();
            throw Object.assign(new Error('Invalid or already-consumed one-time pairing code'), { status_code: 403, code: 'INVALID_PAIRING_CODE' });
          }
          pairingCodeUsed = true;
        }
        return sendJson(res, 200, { ok: true, paired: true }, {
          'Set-Cookie': `ch_human_session=${humanSessionToken}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }
      // 6b. Human-Authenticated Approvals (strict browser headers + HttpOnly cookie + Windows Hello UV when available)
      if (m === 'POST' && p === '/api/approvals') {
        assertStrictBrowserPost(req);
        assertHumanSessionCookie(req);
        const body = await readJsonBody(req);
        const presence = await verifyHumanPresence(`CollabHub Tier-2 ${body.decision || 'decision'} for ${body.approval_id || ''}`);
        if (presence.available && !presence.verified) {
          throw Object.assign(new Error(`Human presence verification failed (${presence.reason || 'denied'})`), { status_code: 403, code: 'HUMAN_PRESENCE_FAILED' });
        }
        const verifiedActor = (presence.available && presence.verified) ? 'human:winhello' : 'human:ui';
        const approval = decideApproval(db, body.approval_id, { decision: body.decision, verifiedActor, note: body.note || '' });
        broadcast('approval', { id: approval.id, status: approval.status });
        return sendJson(res, 200, { ok: true, approval });
      }
      // 7. Tier-2 Gated VCS & External Actions (strict browser headers required!)
      if (m === 'POST' && p === '/api/gate') {
        assertStrictBrowserPost(req);
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (action === 'merge_worktree') return sendJson(res, 200, mergeWorktree(db, { repoDir: body.repo_dir || cfg.workspaceRoot, branchName: body.branch_name, baseRef: body.base_ref || 'main', approvalId: body.approval_id || null, actor: 'http', surface: 'http', cfg }));
        if (action === 'delete_dirty_worktree' || action === 'delete_branch') return sendJson(res, 200, removeWorktree(db, { repoDir: body.repo_dir || cfg.workspaceRoot, worktreePath: body.worktree_path || '', branchName: body.branch_name || null, deleteBranch: action === 'delete_branch', approvalId: body.approval_id || null, branchApprovalId: body.branch_approval_id || null, actor: 'http', surface: 'http' }));
        if (action === 'external_send') {
          const gate = requireApproval(db, 'external_send', { targetId: body.target_id || 'external', summary: body.summary || 'External send', payload: body.payload || {}, approvalId: body.approval_id || null, actor: 'http', surface: 'http' });
          return sendJson(res, 200, { ok: true, allowed: true, approval_id: gate.approval?.id });
        }
        return sendJson(res, 400, { ok: false, code: 'UNKNOWN_GATE_ACTION', error: `Unsupported action: ${action}` });
      }
      // 8. Cross-family blind review (server-derived author via task_id/branch/git)
      if (m === 'POST' && p === '/api/review') {
        assertStrictBrowserPost(req);
        const body = await readJsonBody(req);
        const out = await runBlindReview(db, { repoDir: body.repo_dir || cfg.workspaceRoot, baseRef: body.base_ref || 'HEAD~1', headRef: body.head_ref || 'HEAD', spec: body.spec || '', taskId: body.task_id || null, authorMember: body.author_member || null, reviewerMember: body.reviewer_member || 'auto', compressDiff: Boolean(body.compress_diff), verifyFactLock: Boolean(body.verify_fact_lock), execute: Boolean(body.execute), cfg });
        return sendJson(res, 200, out);
      }
      // 9. Reconcile now
      if (m === 'POST' && p === '/api/reconcile') {
        assertPostGuard(req);
        await readJsonBody(req);
        const out = await reconcileOnce(db);
        broadcast('reconcile', out);
        return sendJson(res, 200, { ok: true, ...out });
      }
      // 10. Streamable HTTP MCP (P0-2: Host + exact-port Origin + CSRF + application/json enforced!)
      if (m === 'POST' && p === '/mcp') {
        assertPostGuard(req);
        const body = await readJsonBody(req);
        const reply = await handleMcpJsonRpc(db, body, cfg);
        return reply ? sendJson(res, 200, reply) : res.writeHead(202).end();
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: p });
    } catch (err) {
      const status = err.status_code || (err.code === 'APPROVAL_REQUIRED' ? 403 : 400);
      sendJson(res, status, { ok: false, code: err.code || 'ERROR', error: err.message, ...(err.approval_id ? { approval_id: err.approval_id } : {}) });
    }
  });

  const reconciler = startLoop ? startReconciler(db, cfg, { intervalMs: reconcileIntervalMs }) : null;
  server.on('close', () => {
    reconciler?.stop();
    for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
    sseClients.clear();
  });

  return { server, reconciler, broadcast, getPairingCode: () => (pairingCodeUsed ? null : pairingCode) };
}
