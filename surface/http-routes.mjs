import fs from 'node:fs';
import path from 'node:path';
import { nowIso, PKG_VERSION, REPO_ROOT } from '../core/config.mjs';
import { listAgents, verifyAuditChain } from '../core/db.mjs';
import { decideApproval, listApprovals, requireApproval } from '../core/gates.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { cancelTask, getTask, listTasks, steerTask } from '../core/runtime.mjs';
import { probeSandboxCached } from '../core/sandbox.mjs';
import { probeLocalSurfaces, probeUltraBurnAsync, verifyTools } from '../core/tools.mjs';
import { createOrchestratedRun, executeOrchestratedRun, resumeOrchestratedTask } from '../core/workflow.mjs';
import { checkMailHubAvailable } from '../adapters/mail.mjs';
import { mergeWorktree, removeWorktree } from '../adapters/vcs.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { handleMcpJsonRpc } from './mcp.mjs';

const UI_HTML_PATH = path.join(REPO_ROOT, 'surface', 'ui.html');
const UI_JS_PATH = path.join(REPO_ROOT, 'surface', 'ui.js');

async function buildUsageLive(db, cfg) {
  const agents = listAgents(db);
  const since24h = new Date(Date.now() - 86400 * 1000).toISOString();
  const since7d = new Date(Date.now() - 7 * 86400 * 1000).toISOString();
  const counts = db.prepare(`SELECT
    COUNT(*) AS total,
    SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
    SUM(CASE WHEN status IN ('running', 'dispatched', 'finalizing') THEN 1 ELSE 0 END) AS active,
    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
    SUM(CASE WHEN status = 'ci_failed' THEN 1 ELSE 0 END) AS ci_failed,
    SUM(CASE WHEN status = 'needs_human' THEN 1 ELSE 0 END) AS needs_human,
    SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS tasks_24h,
    SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS tasks_7d
    FROM tasks`).get(since24h, since7d);
  const perMember = new Map(
    db.prepare(`SELECT member, COUNT(*) AS total,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today
      FROM tasks GROUP BY member`).all(since24h).map((r) => [r.member, r]),
  );
  const outcomes = Number(counts.completed || 0) + Number(counts.failed || 0) + Number(counts.ci_failed || 0) + Number(counts.needs_human || 0);
  const successRatePct = outcomes > 0 ? Math.round((Number(counts.completed || 0) / outcomes) * 100) : null;
  const ultraBurn = await probeUltraBurnAsync(cfg);
  return {
    generated_at: nowIso(), version: PKG_VERSION,
    totals: {
      tasks_total: Number(counts.total || 0),
      tasks_24h: Number(counts.tasks_24h || 0),
      tasks_7d: Number(counts.tasks_7d || 0),
      completed: Number(counts.completed || 0),
      active: Number(counts.active || 0),
      failed: Number(counts.failed || 0),
      ci_failed: Number(counts.ci_failed || 0),
      needs_human: Number(counts.needs_human || 0),
      success_rate_pct: successRatePct,
    },
    ...(ultraBurn.available ? { ultra_burn: ultraBurn } : {}),
    agents: agents.map((a) => {
      const m = perMember.get(a.id);
      return {
        agent_id: a.id, status: a.status,
        tasks_total: Number(m?.total || 0), tasks_completed: Number(m?.completed || 0), tasks_24h: Number(m?.today || 0),
      };
    }),
  };
}

async function handleGetRoutes(ctx, req, res, p, url) {
  const { db, cfg, sendJson, isPaired, sseClients, startedAt, boundPort } = ctx;
  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(UI_HTML_PATH, 'utf8'));
    return true;
  }
  if (p === '/ui.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(UI_JS_PATH, 'utf8'));
    return true;
  }
  if (p === '/api/health') {
    sendJson(res, 200, { ok: true, version: PKG_VERSION, port: boundPort, db: path.basename(cfg.dbPath), uptime_s: Math.floor((Date.now() - startedAt) / 1000), ts: nowIso() });
    return true;
  }
  if (p === '/api/status') {
    const [mail, ultraBurn] = await Promise.all([checkMailHubAvailable(cfg), probeUltraBurnAsync(cfg)]);
    const verify = url.searchParams.get('verify_tools') === '1' ? verifyTools({ cfg, writeStatus: false }) : null;
    sendJson(res, 200, {
      ok: true, version: PKG_VERSION, ts: nowIso(), paired: isPaired(req),
      agents: listAgents(db), local_surfaces: probeLocalSurfaces(cfg),
      sandbox: probeSandboxCached(cfg, process.env, { skipWsl: true }),
      ...(ultraBurn.available ? { ultra_burn: ultraBurn } : {}),
      cooldowns: db.prepare('SELECT * FROM cooldowns ORDER BY until_at DESC').all(),
      approvals: listApprovals(db, { limit: 40 }), tasks: listTasks(db, { limit: 40 }),
      audit_chain: verifyAuditChain(db), mail_hub: mail, ...(verify ? { tools: verify } : {}),
    });
    return true;
  }
  if (p === '/api/usage/live') { sendJson(res, 200, await buildUsageLive(db, cfg)); return true; }
  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ ts: nowIso(), version: PKG_VERSION })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return true;
  }
  if (p.startsWith('/api/runs/')) {
    const task = getTask(db, decodeURIComponent(p.slice('/api/runs/'.length)));
    if (task) sendJson(res, 200, { ok: true, task });
    else sendJson(res, 404, { ok: false, error: 'TASK_NOT_FOUND' });
    return true;
  }
  return false;
}

async function handleRunControlPost(ctx, req, res, p) {
  const { db, cfg, readJsonBody, sendJson, broadcast, testExecutor } = ctx;
  const [, , , rawId, op] = p.split('/');
  const taskId = decodeURIComponent(rawId);
  const body = await readJsonBody(req);
  let out;
  if (op === 'cancel') out = { task: cancelTask(db, taskId, body.reason || 'cancelled_via_http') };
  else if (op === 'resume') {
    resumeOrchestratedTask(db, taskId, {
      intent: body.intent || null, approvalId: body.approval_id || null, dryRun: Boolean(body.dry_run),
      allowFailover: body.allow_failover !== undefined ? Boolean(body.allow_failover) : null,
      verifyCmd: body.verify_cmd || null, sandboxProfile: body.sandbox_profile || null, cfg, testExecutor,
    })
      .then((t) => broadcast('task', { id: t.id, status: t.status }))
      .catch((err) => { if (err?.status_code !== 409) broadcast('task', { id: taskId, status: getTask(db, taskId)?.status || 'failed' }); });
    out = { resumed: true, task_id: taskId };
  } else {
    out = await steerTask(db, taskId, String(body.message || ''), cfg);
  }
  broadcast('task', { id: taskId, op });
  sendJson(res, 200, { ok: true, ...out });
}

async function handleGatePost(ctx, req, res) {
  const { db, cfg, readJsonBody, sendJson } = ctx;
  const body = await readJsonBody(req);
  const action = String(body.action || '');
  if (action === 'merge_worktree') {
    sendJson(res, 200, mergeWorktree(db, { repoDir: body.repo_dir || cfg.workspaceRoot, branchName: body.branch_name, baseRef: body.base_ref || 'main', approvalId: body.approval_id || null, actor: 'http', surface: 'http', cfg }));
    return;
  }
  if (action === 'delete_dirty_worktree' || action === 'delete_branch') {
    sendJson(res, 200, removeWorktree(db, { repoDir: body.repo_dir || cfg.workspaceRoot, worktreePath: body.worktree_path || '', branchName: body.branch_name || null, deleteBranch: action === 'delete_branch', approvalId: body.approval_id || null, branchApprovalId: body.branch_approval_id || null, actor: 'http', surface: 'http' }));
    return;
  }
  if (action === 'external_send') {
    const gate = requireApproval(db, 'external_send', { targetId: body.target_id || 'external', summary: body.summary || 'External send', payload: body.payload || {}, approvalId: body.approval_id || null, actor: 'http', surface: 'http' });
    sendJson(res, 200, { ok: true, allowed: true, approval_id: gate.approval?.id });
    return;
  }
  sendJson(res, 400, { ok: false, code: 'UNKNOWN_GATE_ACTION', error: `Unsupported action: ${action}` });
}

async function handlePostRoutes(ctx, req, res, p) {
  const { db, cfg, readJsonBody, sendJson, broadcast, guards, pairSession, verifyHumanPresence, testExecutor } = ctx;
  if (p === '/api/runs') {
    guards.assertPostGuard(req);
    const body = await readJsonBody(req);
    const created = await createOrchestratedRun(db, {
      prompt: body.prompt || '', title: body.title || '', member: body.member || 'auto',
      role: body.role || 'implementer', intent: body.intent || 'implement',
      projectDir: body.project_dir || cfg.workspaceRoot, fileSets: body.file_sets === undefined ? [] : body.file_sets,
      requiredCapabilities: Array.isArray(body.required_capabilities) ? body.required_capabilities : [],
      useWorktree: body.use_worktree !== undefined ? Boolean(body.use_worktree) : null,
      verifyCmd: body.verify_cmd || null, sandboxProfile: body.sandbox_profile || null,
      maxCiRounds: body.max_ci_rounds || 2, cfg,
    });
    if (body.execute) {
      executeOrchestratedRun(db, created, {
        approvalId: body.approval_id || null, dryRun: Boolean(body.dry_run),
        allowFailover: body.allow_failover !== undefined ? Boolean(body.allow_failover) : null,
        cfg, testExecutor,
      })
        .then((res) => (res.tasks || [res.task]).forEach((t) => broadcast('task', { id: t.id, status: t.status })))
        .catch(() => broadcast('task', { id: created.task.id, status: 'failed' }));
    }
    const { _meta, ...pub } = created;
    broadcast('task', { id: created.task.id, status: created.task.status });
    sendJson(res, 201, { ok: true, ...pub });
    return true;
  }
  if (/^\/api\/runs\/[^/]+\/(steer|cancel|resume)$/.test(p)) {
    guards.assertPostGuard(req);
    await handleRunControlPost(ctx, req, res, p);
    return true;
  }
  if (p === '/api/pair') {
    guards.assertStrictBrowserPost(req);
    const body = await readJsonBody(req);
    const cookieHeader = await pairSession(body);
    sendJson(res, 200, { ok: true, paired: true }, { 'Set-Cookie': cookieHeader });
    return true;
  }
  if (p === '/api/approvals') {
    guards.assertStrictBrowserPost(req);
    guards.assertHumanSessionCookie(req);
    const body = await readJsonBody(req);
    const presence = await verifyHumanPresence(`CollabHub Tier-2 ${body.decision || 'decision'} for ${body.approval_id || ''}`);
    if (presence.available && !presence.verified) {
      throw Object.assign(new Error(`Human presence verification failed (${presence.reason || 'denied'})`), { status_code: 403, code: 'HUMAN_PRESENCE_FAILED' });
    }
    const verifiedActor = (presence.available && presence.verified) ? 'human:winhello' : 'human:ui';
    const approval = decideApproval(db, body.approval_id, { decision: body.decision, verifiedActor, note: body.note || '' });
    broadcast('approval', { id: approval.id, status: approval.status });
    sendJson(res, 200, { ok: true, approval });
    return true;
  }
  if (p === '/api/gate') { guards.assertStrictBrowserPost(req); await handleGatePost(ctx, req, res); return true; }
  if (p === '/api/review') {
    guards.assertStrictBrowserPost(req);
    const body = await readJsonBody(req);
    const out = await runBlindReview(db, {
      repoDir: body.repo_dir || cfg.workspaceRoot, baseRef: body.base_ref || 'HEAD~1', headRef: body.head_ref || 'HEAD',
      spec: body.spec || '', taskId: body.task_id || null, workingTree: Boolean(body.working_tree),
      authorMember: body.author_member || null, reviewerMember: body.reviewer_member || 'auto',
      compressDiff: Boolean(body.compress_diff), verifyFactLock: Boolean(body.verify_fact_lock), execute: Boolean(body.execute), cfg,
    });
    sendJson(res, 200, out);
    return true;
  }
  if (p === '/api/reconcile') {
    guards.assertPostGuard(req);
    await readJsonBody(req);
    const out = await reconcileOnce(db, { cfg });
    broadcast('reconcile', out);
    sendJson(res, 200, { ok: true, ...out });
    return true;
  }
  if (p === '/mcp') {
    guards.assertPostGuard(req);
    const body = await readJsonBody(req);
    const reply = await handleMcpJsonRpc(db, body, cfg);
    if (reply) sendJson(res, 200, reply);
    else res.writeHead(202).end();
    return true;
  }
  return false;
}

export async function routeHttpRequest(ctx, req, res) {
  const url = new URL(req.url || '/', `http://127.0.0.1:${ctx.boundPort}`);
  const p = url.pathname;
  const m = req.method || 'GET';
  if (m === 'GET' && await handleGetRoutes(ctx, req, res, p, url)) return;
  if (m === 'POST' && await handlePostRoutes(ctx, req, res, p)) return;
  ctx.sendJson(res, 404, { ok: false, error: 'NOT_FOUND', path: p });
}
