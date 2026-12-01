/**
 * CollabHub v3.0 — Modular HTTP Routes (Rooms, Artifacts, Handoff, Consensus, Budget, Triggers,
 * Outbound Webhooks, Setup Wizard, Stale Task Reconcile) & Streamable HTTP MCP Endpoint (`/mcp`)
 */
import { randomUUID } from 'node:crypto';
import { deleteArtifact, getArtifact, listArtifacts, putArtifact } from './artifacts.mjs';
import {
  createApprovalRequest, decideApprovalRequest, deleteExecutionBrake,
  expireStaleApprovals, listApprovalRequests, listExecutionBrakes, saveExecutionBrake,
} from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { APP_VERSION, normalizeRole } from './config.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import {
  analyzeArchitectureHealth, anchorNodeToAsset, claimIntent, completeIntent, computeAssetCoverage,
  computeBlastRadius, distillGraphContext, getMissionGraph, linkAssets, linkExplorationNodes,
  listEvidenceReceipts, rankAssetsPageRank, recordEvidenceReceipt, scanProjectAssets, upsertAsset,
  upsertExplorationNode, verifyFindingWithReceipt,
} from './dual-graph.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { handleMcpJsonRpcMessage } from './mcp-server.mjs';
import { getAutostartStatus, installAutostart } from './autostart.mjs';
import { getMemberStatuses } from './db.mjs';
import { getLiveAgentUsageAsync, auditTokenEfficiency, getLiveAgentUsage } from './live-usage.mjs';
import { exportOtlpGenAiTraces } from './interop.mjs';
import { installNativePlugins, planPluginInstall } from './plugin-installer.mjs';
import { planDispatch } from './prober.mjs';
import { TASK_CATEGORIES, buildCapabilityMatrix, decomposeFirstPrinciplesSquad, planWorkOrder } from './router.mjs';
import {
  analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask,
  getEvolutionSummary, listImprovementItems, recordImprovementItem, resolveImprovementItem, verifyUpgradeTask,
} from './self-evolution.mjs';
import { reconcileStaleTasks } from './self-improve.mjs';
import { bootstrapWorkspace } from './bootstrap.mjs';
import { buildSessionBrief } from './session-hooks.mjs';
import { applySetup, planSetup } from './setup.mjs';
import { encodeToon, estimateToonSavings } from './toon.mjs';
import { ALLOWED_TRIGGER_ACTIONS, deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';
import {
  appendRoomLog, claimRoomPath, createCollabRoom, getRoomStatus, listCollabRooms,
  promoteInboxFile, reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim, stageInboxFile,
} from './workspace-room.mjs';
import { reconcileWorktreeMerge } from './worktree.mjs';
import { DESIGN_PRESETS, auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';

const HTTP_MCP_SESSIONS = new Map();
const HTTP_MCP_SESSION_TTL_MS = 30 * 60 * 1000;

function pruneExpiredMcpSessions(now = Date.now()) {
  for (const [id, sess] of HTTP_MCP_SESSIONS.entries()) {
    if ((now - (sess.lastUsedAt || 0)) > HTTP_MCP_SESSION_TTL_MS) {
      HTTP_MCP_SESSIONS.delete(id);
    }
  }
}

function isAllowedMcpHttpOrigin(req, actualPort) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  const origin = req.headers.origin;
  if (origin) {
    const okOrigins = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`, `http://[::1]:${actualPort}`]);
    if (!okOrigins.has(String(origin).toLowerCase())) return false;
  }
  return true;
}

/**
 * Streamable HTTP MCP endpoint (`/mcp`) reusing the exact shared JSON-RPC 2.0 dispatcher
 * as stdio MCP, with loopback-only Origin verification and optional `?profile=core|cockpit|full`.
 */
export async function handleStreamableMcpHttp(req, res, url, db, { actualPort, readBoundedJson, baseHeaders, sendJson }) {
  if (url.pathname !== '/mcp') return false;

  if (!isAllowedMcpHttpOrigin(req, actualPort)) {
    sendJson(res, 403, { error: 'Forbidden: cross-origin /mcp request rejected' });
    return true;
  }

  pruneExpiredMcpSessions();
  const incomingSessionId = String(req.headers['mcp-session-id'] || '').trim();

  if (req.method === 'DELETE') {
    if (!incomingSessionId || !HTTP_MCP_SESSIONS.has(incomingSessionId)) {
      sendJson(res, 404, { error: 'Unknown or expired Mcp-Session-Id' });
      return true;
    }
    HTTP_MCP_SESSIONS.delete(incomingSessionId);
    res.writeHead(204, baseHeaders);
    res.end();
    return true;
  }

  if (req.method === 'GET') {
    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
      sendJson(res, 405, { error: 'SSE stream on GET /mcp is not supported; use POST /mcp with application/json' });
      return true;
    }
    sendJson(res, 200, {
      name: 'collab-hub',
      version: APP_VERSION,
      transport: 'streamable-http',
      endpoint: '/mcp',
      profiles: ['core', 'cockpit', 'full'],
    });
    return true;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed for /mcp (use POST, GET, or DELETE)' });
    return true;
  }

  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    sendJson(res, 415, { error: 'Unsupported Media Type: /mcp requires application/json' });
    return true;
  }

  let parsed;
  try {
    parsed = await readBoundedJson(req);
  } catch (err) {
    sendJson(res, 400, { error: String(err.message || 'Invalid JSON body') });
    return true;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const hasInitialize = messages.some((m) => m && m.method === 'initialize');

  const PROFILE_RANK = { core: 1, cockpit: 2, full: 3 };
  const serverMaxProfile = PROFILE_RANK[process.env.COLLAB_HUB_MCP_PROFILE] ? process.env.COLLAB_HUB_MCP_PROFILE : 'full';
  const serverMaxTools = process.env.COLLAB_HUB_MCP_TOOLS !== undefined
    ? process.env.COLLAB_HUB_MCP_TOOLS.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const clampProfile = (reqProf) => {
    const p = PROFILE_RANK[reqProf] ? reqProf : serverMaxProfile;
    return PROFILE_RANK[p] <= PROFILE_RANK[serverMaxProfile] ? p : serverMaxProfile;
  };
  const clampAllowlist = (reqTools) => {
    if (!Array.isArray(serverMaxTools)) return reqTools;
    if (!Array.isArray(reqTools)) return [...serverMaxTools];
    const allow = new Set(serverMaxTools);
    return reqTools.filter((t) => allow.has(t));
  };
  const reqProfile = clampProfile(url.searchParams.get('profile'));
  const toolsParam = url.searchParams.get('tools');
  const parsedReqTools = toolsParam !== null
    ? toolsParam.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const reqAllowlist = clampAllowlist(parsedReqTools);

  let sessState;
  if (incomingSessionId) {
    sessState = HTTP_MCP_SESSIONS.get(incomingSessionId);
    if (!sessState) {
      sendJson(res, 404, { error: 'Unknown or expired Mcp-Session-Id' });
      return true;
    }
    sessState.lastUsedAt = Date.now();
  } else if (hasInitialize) {
    const newId = randomUUID();
    sessState = {
      id: newId,
      profile: reqProfile,
      allowlist: reqAllowlist,
      detectedHostMember: null,
      detectedClientName: '',
      cancelledIds: new Set(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    if (HTTP_MCP_SESSIONS.size >= 100) {
      const oldest = HTTP_MCP_SESSIONS.keys().next().value;
      if (oldest) HTTP_MCP_SESSIONS.delete(oldest);
    }
    HTTP_MCP_SESSIONS.set(newId, sessState);
  } else {
    const requiresSession = messages.some((m) => m && m.method === 'tools/call');
    if (requiresSession) {
      sendJson(res, 400, { error: 'Missing Mcp-Session-Id header; initialize a session first.' });
      return true;
    }
    sessState = {
      id: null,
      profile: reqProfile,
      allowlist: reqAllowlist,
      detectedHostMember: null,
      detectedClientName: '',
      cancelledIds: new Set(),
    };
  }

  const profile = sessState.profile || serverMaxProfile;
  const allowlist = sessState.allowlist !== undefined ? sessState.allowlist : reqAllowlist;

  const ac = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      try { ac.abort('http_client_disconnected'); } catch {}
    }
  });

  const responses = [];
  for (const m of messages) {
    const out = await handleMcpJsonRpcMessage(db, m, {
      profile,
      allowlist,
      transport: 'http',
      signal: ac.signal,
      sessionState: sessState,
      allowOperatorMutations: false,
    });
    if (out !== null && out !== undefined) responses.push(out);
  }

  const headers = {
    ...baseHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    ...(sessState.id ? { 'Mcp-Session-Id': sessState.id } : {}),
  };
  if (responses.length === 0) {
    res.writeHead(202, headers);
    res.end();
    return true;
  }
  const body = Array.isArray(parsed) ? responses : responses[0];
  res.writeHead(200, headers);
  res.end(JSON.stringify(body));
  return true;
}

export async function handleV3Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson, baseHeaders = {} }) {
  const sendToonOrJson = (payload) => {
    if (url.searchParams.get('format') === 'toon') {
      const toon = encodeToon(payload);
      const sav = estimateToonSavings(payload);
      const body = Buffer.from(toon, 'utf8');
      res.writeHead(200, {
        ...baseHeaders,
        'X-Content-Type-Options': 'nosniff',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'X-CollabHub-Format': 'toon',
        'X-CollabHub-Saved-Pct': String(sav.saved_pct),
      });
      res.end(body);
      return;
    }
    sendJson(res, 200, payload);
  };
  // ---- Shared Rooms ----
  if (req.method === 'GET' && url.pathname === '/api/rooms') {
    const roomId = url.searchParams.get('room_id');
    if (roomId) {
      try { sendJson(res, 200, { room: getRoomStatus(db, roomId) }); }
      catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
      return true;
    }
    sendJson(res, 200, { rooms: listCollabRooms(db) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/create') {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await createCollabRoom(db, {
        name: parsed.name,
        goal: parsed.goal || '',
        projectDir: parsed.project_dir || null,
        writeAgentPointers: parsed.write_agent_pointers !== false,
        agents: parsed.agents,
        createGitRepo: parsed.create_git_repo !== false,
        autoRegisterClis: parsed.auto_register_clis || [],
        launchApps: parsed.launch_apps || [],
        confirmed: parsed.confirmed === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/stage') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, stageInboxFile(db, {
        roomId: parsed.room_id || parsed.name || parsed.project_dir,
        agent: parsed.agent || parsed.owner_agent,
        relPath: parsed.rel_path,
        content: parsed.content,
        overwrite: parsed.overwrite !== false,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/claim') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        claim: claimRoomPath(db, {
          roomId: parsed.room_id || parsed.name,
          pathGlob: parsed.path_glob,
          ownerAgent: parsed.owner_agent,
          ttlMinutes: parsed.ttl_minutes ?? 30,
          notes: parsed.notes || '',
        }),
      });
    } catch (err) {
      const msg = String(err.message || err);
      sendJson(res, msg.includes('CLAIM_CONFLICT') ? 409 : 400, { error: msg });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/renew') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        claim: renewRoomClaim(db, { claimId: parsed.claim_id, ownerAgent: parsed.owner_agent, ttlMinutes: parsed.ttl_minutes ?? 30 }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/release') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        claim: releaseRoomClaim(db, {
          claimId: parsed.claim_id || null,
          roomId: parsed.room_id || parsed.name || null,
          pathGlob: parsed.path_glob || null,
          ownerAgent: parsed.owner_agent,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/log') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        entry: appendRoomLog(db, { roomId: parsed.room_id || parsed.name, actor: parsed.actor || 'cockpit', kind: parsed.kind || 'note', message: parsed.message }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/promote') {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, promoteInboxFile(db, {
        roomId: parsed.room_id || parsed.name,
        agent: parsed.agent || parsed.owner_agent,
        relPath: parsed.rel_path,
        destRelPath: parsed.dest_rel_path || null,
        taskScope: parsed.task_scope || '',
        confirmed: parsed.confirmed === true,
        approvalId: parsed.approval_id || null,
      }));
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') {
        sendJson(res, 202, {
          ok: false,
          code: err.code,
          error: String(err.message || err),
          approval: err.approval || null,
          gate: err.gate || null,
        });
      } else {
        sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
      }
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/rooms/reconcile-stale') {
    await readBoundedJson(req);
    sendJson(res, 200, reconcileStaleClaimsInAllRooms(db));
    return true;
  }

  // ---- Artifact Vault & Handoff Pack ----
  if (req.method === 'GET' && url.pathname === '/api/artifacts') {
    const id = url.searchParams.get('id');
    if (id) {
      const artifact = getArtifact(db, id);
      if (!artifact) { sendJson(res, 404, { error: 'Artifact not found or expired' }); return true; }
      sendJson(res, 200, { artifact });
      return true;
    }
    sendJson(res, 200, {
      artifacts: listArtifacts(db, {
        roomId: url.searchParams.get('room_id') || null,
        project: url.searchParams.get('project') || null,
        limit: Number(url.searchParams.get('limit')) || 30,
      }),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/artifacts/put') {
    const parsed = await readBoundedJson(req, 320 * 1024);
    try {
      sendJson(res, 200, {
        artifact: putArtifact(db, {
          artifactId: parsed.artifact_id || null,
          roomId: parsed.room_id || null,
          project: parsed.project || null,
          name: parsed.name,
          content: parsed.content,
          mimeType: parsed.mime_type || 'text/markdown',
          author: parsed.author || 'cockpit',
          tags: parsed.tags || [],
          ttlHours: parsed.ttl_hours ?? 72,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/artifacts/delete') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, deleteArtifact(db, parsed.artifact_id || parsed.id)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/handoff-pack') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, buildHandoffPack(db, {
        projectDir: parsed.project_dir || undefined,
        roomId: parsed.room_id || null,
        targetMember: parsed.target_member || null,
        saveArtifact: Boolean(parsed.save_artifact),
        maxBytes: parsed.max_bytes ?? 24000,
        workspaceRoot: dispatchDeps.workspaceRoot,
        extraRoots: dispatchDeps.extraRoots,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }

  // ---- Multi-Agent Consensus ----
  if (req.method === 'GET' && url.pathname === '/api/consensus') {
    sendJson(res, 200, {
      rounds: listConsensusRounds(db, {
        roomId: url.searchParams.get('room_id') || null,
        limit: Number(url.searchParams.get('limit')) || 20,
      }),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/consensus/create') {
    const parsed = await readBoundedJson(req);
    if (parsed.auto_dispatch !== undefined && typeof parsed.auto_dispatch !== 'boolean') {
      sendJson(res, 400, { error: 'auto_dispatch must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await createConsensusRound(db, {
        roundId: parsed.round_id || null,
        roomId: parsed.room_id || null,
        topic: parsed.topic,
        members: parsed.members,
        projectDir: parsed.project_dir || undefined,
        autoDispatch: parsed.auto_dispatch === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/consensus/vote') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        round: recordConsensusVote(db, {
          roundId: parsed.round_id,
          member: parsed.member,
          stance: parsed.stance,
          confidence: parsed.confidence ?? 0.85,
          rationale: parsed.rationale || '',
          blockers: parsed.blockers || [],
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/consensus/sync') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, await syncConsensusVotesFromTasks(db, parsed.round_id, {
        poll: Boolean(parsed.poll),
        waitSec: parsed.wait_sec ?? 0,
        autoSynthesize: Boolean(parsed.auto_synthesize),
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/consensus/synthesize') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, { round: synthesizeConsensus(db, parsed.round_id) }); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }

  // ---- Budgets, Triggers & Stale Reconcile ----
  if (req.method === 'GET' && url.pathname === '/api/budget') {
    sendJson(res, 200, {
      policies: listBudgetPolicies(db),
      evaluation: evaluateBudget(db, {
        member: url.searchParams.get('member') || null,
        projectDir: url.searchParams.get('project_dir') || null,
      }),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/budget/policy') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        policy: setBudgetPolicy(db, {
          policyId: parsed.policy_id || null,
          scopeType: parsed.scope_type || 'agent',
          scopeId: parsed.scope_id || '*',
          dailyTokenLimit: parsed.daily_token_limit ?? null,
          dailyCallLimit: parsed.daily_call_limit ?? null,
          softWarnPct: parsed.soft_warn_pct ?? 80,
          onExceed: parsed.on_exceed || 'warn',
          enabled: parsed.enabled !== false,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/budget/delete') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, deleteBudgetPolicy(db, parsed.policy_id || parsed.id)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/triggers') {
    sendJson(res, 200, {
      triggers: listTriggers(db),
      allowed_actions: [...ALLOWED_TRIGGER_ACTIONS],
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/triggers/save') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        trigger: saveTrigger(db, {
          triggerId: parsed.trigger_id || null,
          name: parsed.name,
          kind: parsed.kind || 'interval',
          action: parsed.action || parsed.trigger_action,
          intervalSec: parsed.interval_sec ?? 900,
          eventMatch: parsed.event_match || null,
          enabled: parsed.enabled !== false,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/triggers/delete') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, deleteTrigger(db, parsed.trigger_id || parsed.id)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/triggers/run') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, runTriggerNow(db, parsed.trigger_id || parsed.id)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/tasks/reconcile-stale') {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, reconcileStaleTasks(db, {
        taskIds: Array.isArray(parsed.task_ids) ? parsed.task_ids : null,
        resolution: parsed.resolution || 'cancelled',
        note: parsed.note || '',
        confirmed: parsed.confirmed === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }

  // ---- v3.0 Outbound Webhooks ----
  if (req.method === 'GET' && url.pathname === '/api/webhooks') {
    sendJson(res, 200, { webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/webhooks/save') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        webhook: await saveWebhook(db, {
          webhookId: parsed.webhook_id || null,
          name: parsed.name,
          format: parsed.format || 'generic',
          url: parsed.url,
          secretEnv: parsed.secret_env || null,
          events: parsed.events || ['*'],
          enabled: parsed.enabled !== false,
        }, dispatchDeps.webhookDeps || {}),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/webhooks/delete') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, deleteWebhook(db, parsed.webhook_id || parsed.id)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/webhooks/test') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, await deliverWebhook(db, parsed.webhook_id || parsed.id, {
        event_type: 'webhook.test',
        actor: 'collab-hub',
        payload: { message: 'CollabHub v3.0 webhook delivery test' },
      }, dispatchDeps.webhookDeps || {}));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }

  // ---- v3.0 Guided Setup Wizard ----
  if (req.method === 'GET' && url.pathname === '/api/setup/plan') {
    sendJson(res, 200, await planSetup(db, {
      profile: url.searchParams.get('profile') || 'cockpit',
      clientSpecs: dispatchDeps.mcpClientSpecs || null,
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/setup/apply') {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    if (parsed.install_claude_statusline !== undefined && typeof parsed.install_claude_statusline !== 'boolean') {
      sendJson(res, 400, { error: 'install_claude_statusline must be a strict boolean' });
      return true;
    }
    if (parsed.register_local_clis !== undefined && typeof parsed.register_local_clis !== 'boolean') {
      sendJson(res, 400, { error: 'register_local_clis must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await applySetup(db, {
        profile: parsed.profile || 'cockpit',
        clients: Array.isArray(parsed.clients) ? parsed.clients : null,
        installClaudeStatusLine: parsed.install_claude_statusline !== false,
        registerLocalClis: parsed.register_local_clis !== false,
        confirmed: parsed.confirmed === true,
        clientSpecs: dispatchDeps.mcpClientSpecs || null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }

  // ---- v3.0 Live Cross-Agent Usage & Always-On Resident Autostart ----
  if (req.method === 'GET' && url.pathname === '/api/usage/live') {
    const includeOllama = url.searchParams.get('ollama') === '1';
    const includeLocalScan = url.searchParams.get('local') !== '0';
    sendToonOrJson(await getLiveAgentUsageAsync(db, { includeLocalScan, includeOllama }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/usage/audit') {
    const includeLocalScan = url.searchParams.get('local') !== '0';
    sendToonOrJson(auditTokenEfficiency(db, { includeLocalScan }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/traces/otlp') {
    const q = url.searchParams;
    sendJson(res, 200, exportOtlpGenAiTraces(db, {
      batchId: q.get('batch_id') || null,
      taskId: q.get('task_id') || null,
      limit: Number(q.get('limit')) || 50,
    }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/session/brief') {
    const q = url.searchParams;
    sendToonOrJson(buildSessionBrief(db, {
      projectDir: q.get('project_dir') || null,
      client: q.get('client') || 'http',
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/system/bootstrap') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, bootstrapWorkspace(db, {
        ...(Number.isFinite(Number(parsed.max_repos)) ? { maxRepos: Number(parsed.max_repos) } : {}),
        ...(parsed.install_default_brakes !== undefined ? { installDefaultBrakes: Boolean(parsed.install_default_brakes) } : {}),
        ...(parsed.install_default_triggers !== undefined ? { installDefaultTriggers: Boolean(parsed.install_default_triggers) } : {}),
        ...(parsed.seed_project_memory !== undefined ? { seedProjectMemory: Boolean(parsed.seed_project_memory) } : {}),
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/autostart/status') {
    sendJson(res, 200, await getAutostartStatus());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/autostart/install') {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    if (parsed.force !== undefined && typeof parsed.force !== 'boolean') {
      sendJson(res, 400, { error: 'force must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await installAutostart({
        confirmed: parsed.confirmed === true,
        force: parsed.force === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }

  // ---- v3.1 Self-Evolution & Strength-Routed Squad ----
  if (req.method === 'GET' && url.pathname === '/api/system/evolve') {
    const status = url.searchParams.get('status') || null;
    const category = url.searchParams.get('category') || null;
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJson(res, 200, {
      summary: getEvolutionSummary(db),
      items: listImprovementItems(db, { status, category, limit }),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/system/evolve') {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'analyze').trim();
    try {
      if (act === 'record') {
        sendJson(res, 200, {
          item: recordImprovementItem(db, {
            source: parsed.source || 'manual',
            category: parsed.category || 'reliability',
            severity: parsed.severity || 'medium',
            project: parsed.project || '*',
            component: parsed.component || '*',
            title: parsed.title,
            evidenceSummary: parsed.evidence_summary || '',
            rootCause: parsed.root_cause || '',
            proposedFix: parsed.proposed_fix || '',
          }),
        });
      } else if (act === 'analyze') {
        sendJson(res, 200, await analyzeEvolutionOpportunities(db, { syncBeads: Boolean(parsed.sync_beads), projectDir: parsed.project_dir || undefined }));
      } else if (act === 'apply_tuning') {
        sendJson(res, 200, applyEvolutionTuning(db, { days: parsed.days ?? 30 }));
      } else if (act === 'analyze_and_tune') {
        const analyzed = await analyzeEvolutionOpportunities(db, { syncBeads: Boolean(parsed.sync_beads), projectDir: parsed.project_dir || undefined });
        const tuned = applyEvolutionTuning(db, { days: parsed.days ?? 30 });
        sendJson(res, 200, { analyzed, tuned, summary: getEvolutionSummary(db), items: listImprovementItems(db, { limit: 50 }) });
      } else if (act === 'dispatch_upgrade') {
        sendJson(res, 200, await dispatchUpgradeTask(db, { itemId: parsed.item_id, projectDir: parsed.project_dir || undefined, member: parsed.member || null, approvalId: parsed.approval_id || null }, dispatchDeps));
      } else if (act === 'verify_upgrade') {
        sendJson(res, 200, await verifyUpgradeTask(db, { itemId: parsed.item_id, preset: parsed.preset || 'auto', enqueue: parsed.enqueue !== false }));
      } else if (act === 'resolve') {
        sendJson(res, 200, { item: resolveImprovementItem(db, { itemId: parsed.item_id, status: parsed.status || 'applied', note: parsed.note || '' }) });
      } else {
        sendJson(res, 400, { error: `Unsupported evolve action: ${act}` });
      }
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') {
        sendJson(res, 202, {
          ok: false,
          code: err.code,
          error: String(err.message || err),
          approval: err.approval || null,
          gate: err.gate || null,
        });
      } else {
        sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
      }
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/route/squad') {
    const goal = url.searchParams.get('goal') || url.searchParams.get('prompt') || '';
    sendJson(res, 200, decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/route/squad') {
    const parsed = await readBoundedJson(req);
    sendJson(res, 200, decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal: parsed.goal || parsed.prompt || '' }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/route/work-order') {
    const q = url.searchParams;
    sendToonOrJson(planWorkOrder(getMemberStatuses(db), {
      goal: q.get('goal') || q.get('prompt') || '',
      projectDir: q.get('project_dir') || null,
      strategy: q.get('strategy') || 'balanced',
      sharedCachePrefixSha: q.get('shared_cache_prefix_sha256') || null,
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/route/work-order') {
    const parsed = await readBoundedJson(req);
    sendJson(res, 200, planWorkOrder(getMemberStatuses(db), {
      goal: parsed.goal || parsed.prompt || '',
      projectDir: typeof parsed.project_dir === 'string' && parsed.project_dir.trim() ? parsed.project_dir.trim() : null,
      strategy: parsed.strategy || 'balanced',
      sharedCachePrefixSha: typeof parsed.shared_cache_prefix_sha256 === 'string' && parsed.shared_cache_prefix_sha256.trim()
        ? parsed.shared_cache_prefix_sha256.trim()
        : null,
    }));
    return true;
  }

  // ---- v3.0 Model-Strength Smart Router & Cross-IDE Native Plugin Installer ----
  if (req.method === 'GET' && url.pathname === '/api/route/matrix') {
    const members = getMemberStatuses(db);
    const liveUsage = getLiveAgentUsage(db, { includeLocalScan: true });
    sendJson(res, 200, {
      categories: [...TASK_CATEGORIES],
      strategies: ['balanced', 'quality', 'cost', 'speed'],
      matrix: buildCapabilityMatrix(members, liveUsage),
    });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/route/recommend') {
    try {
      const q = url.searchParams;
      sendJson(res, 200, planDispatch(db, {
        role: normalizeRole(q.get('role') || 'researcher'),
        prompt: q.get('prompt') || '',
        title: q.get('title') || '',
        taskCategory: q.get('category') || null,
        complexity: q.get('complexity') || null,
        strategy: q.get('strategy') || 'balanced',
        requireLocalFiles: q.get('local_files') === '1',
        requireLinux: q.get('linux') === '1',
        requireBackgroundAuto: q.get('bg') === '1',
        projectDir: q.get('project_dir') || null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/route/recommend') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, planDispatch(db, {
        role: normalizeRole(parsed.role || 'researcher'),
        prefer: Array.isArray(parsed.prefer) ? parsed.prefer : [],
        exclude: Array.isArray(parsed.exclude) ? parsed.exclude : [],
        prompt: parsed.prompt || '',
        title: parsed.title || '',
        taskCategory: parsed.task_category || null,
        complexity: parsed.complexity || null,
        strategy: parsed.strategy || 'balanced',
        requireLocalFiles: Boolean(parsed.require_local_files),
        requireLinux: Boolean(parsed.require_linux),
        requireBackgroundAuto: Boolean(parsed.require_background_auto),
        projectDir: typeof parsed.project_dir === 'string' && parsed.project_dir.trim() ? parsed.project_dir.trim() : null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/plugins/plan') {
    const ides = url.searchParams.get('ides') ? url.searchParams.get('ides').split(',').map((s) => s.trim()).filter(Boolean) : null;
    sendJson(res, 200, planPluginInstall({ ides }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/plugins/install') {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, installNativePlugins({
        confirmed: parsed.confirmed === true,
        ides: Array.isArray(parsed.ides) ? parsed.ides : null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }

  // ---- v3.2 Dual-Graph, Evidence Receipts & Runtime Approval Gates ----
  if (req.method === 'GET' && url.pathname === '/api/graph/overview') {
    const project = url.searchParams.get('project') || null;
    const missionId = url.searchParams.get('mission_id') || null;
    sendJson(res, 200, getMissionGraph(db, { project, missionId }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/graph/coverage') {
    const project = url.searchParams.get('project') || null;
    const missionId = url.searchParams.get('mission_id') || null;
    sendJson(res, 200, computeAssetCoverage(db, { project, missionId }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/graph/distill') {
    const project = url.searchParams.get('project') || null;
    const missionId = url.searchParams.get('mission_id') || null;
    const maxChars = Number(url.searchParams.get('max_chars')) || 1800;
    const focus = url.searchParams.get('focus') ? url.searchParams.get('focus').split(',').map((s) => s.trim()).filter(Boolean) : [];
    sendJson(res, 200, { markdown: distillGraphContext(db, { project, missionId, focusFiles: focus, maxChars }) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/graph/rank') {
    const project = url.searchParams.get('project') || null;
    const focus = url.searchParams.get('focus') ? url.searchParams.get('focus').split(',').map((s) => s.trim()).filter(Boolean) : [];
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJson(res, 200, rankAssetsPageRank(db, { project, focusAssets: focus, limit }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/graph/blast-radius') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, computeBlastRadius(db, {
        project: parsed.project || null,
        targetAssets: parsed.target_assets || (parsed.asset_id ? [parsed.asset_id] : []),
        maxDepth: parsed.max_depth ?? 4,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/graph/stuck') {
    const windowMinutes = Number(url.searchParams.get('window_minutes')) || 120;
    const project = url.searchParams.get('project') || null;
    const batchId = url.searchParams.get('batch_id') || null;
    const missionId = url.searchParams.get('mission_id') || null;
    sendJson(res, 200, detectStuckPatterns(db, { windowMinutes, project, batchId, missionId }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/graph/scan-assets') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, scanProjectAssets(db, {
        projectDir: parsed.project_dir || dispatchDeps.workspaceRoot || undefined,
        project: parsed.project || null,
        maxFiles: parsed.max_files ?? 200,
        workspaceRoot: dispatchDeps.workspaceRoot || undefined,
        extraRoots: dispatchDeps.extraRoots || undefined,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/graph/assets') {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'upsert').trim();
    try {
      if (act === 'link') {
        sendJson(res, 200, { edge: linkAssets(db, { fromAssetId: parsed.from_asset_id, toAssetId: parsed.to_asset_id, relation: parsed.relation || 'contains' }) });
      } else {
        sendJson(res, 200, {
          asset: upsertAsset(db, {
            project: parsed.project || '*',
            kind: parsed.kind,
            name: parsed.name,
            refPath: parsed.ref_path || '',
            parentAssetId: parsed.parent_asset_id || null,
            scopeStatus: parsed.scope_status || 'in_scope',
          }),
        });
      }
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/graph/nodes') {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'upsert').trim();
    try {
      if (act === 'link') {
        sendJson(res, 200, {
          edge: linkExplorationNodes(db, {
            missionId: parsed.mission_id || null,
            fromNodeId: parsed.from_node_id,
            toNodeId: parsed.to_node_id,
            relation: parsed.relation || 'spawns',
          }),
        });
      } else if (act === 'anchor') {
        sendJson(res, 200, {
          anchor: anchorNodeToAsset(db, {
            missionId: parsed.mission_id || null,
            nodeId: parsed.node_id,
            assetId: parsed.asset_id,
            anchorRole: parsed.anchor_role || 'targets',
          }),
        });
      } else if (act === 'claim_intent') {
        sendJson(res, 200, {
          intent: claimIntent(db, {
            nodeId: parsed.node_id,
            ownerAgent: parsed.owner_agent,
            ttlMinutes: parsed.ttl_minutes ?? 30,
          }),
        });
      } else if (act === 'complete_intent') {
        if (parsed.force !== undefined && typeof parsed.force !== 'boolean') {
          sendJson(res, 400, { error: 'force must be a strict boolean' });
          return true;
        }
        sendJson(res, 200, completeIntent(db, {
          nodeId: parsed.node_id,
          ownerAgent: parsed.owner_agent || null,
          status: parsed.status || 'completed',
          outcomeSummary: parsed.outcome_summary || '',
          yieldedNodes: parsed.yielded_nodes || [],
          receipt: parsed.receipt || null,
          force: parsed.force === true,
        }));
      } else {
        sendJson(res, 200, {
          node: upsertExplorationNode(db, {
            nodeId: parsed.node_id || null,
            missionId: parsed.mission_id,
            project: parsed.project || '*',
            kind: parsed.kind,
            title: parsed.title,
            detail: parsed.detail || '',
            status: parsed.status || null,
            priority: parsed.priority ?? 50,
            severity: parsed.severity || 'info',
            ownerAgent: parsed.owner_agent || null,
            linkedTaskId: parsed.linked_task_id || null,
            verifiedReceiptId: parsed.verified_receipt_id || null,
            dedupeKey: parsed.dedupe_key || null,
          }),
        });
      }
    } catch (err) { sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/evidence') {
    const missionId = url.searchParams.get('mission_id') || null;
    const project = url.searchParams.get('project') || null;
    const nodeId = url.searchParams.get('node_id') || null;
    const assetId = url.searchParams.get('asset_id') || null;
    const taskId = url.searchParams.get('task_id') || null;
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJson(res, 200, { receipts: listEvidenceReceipts(db, { missionId, project, nodeId, assetId, taskId, limit }) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/evidence') {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'record').trim();
    try {
      if (act === 'verify_finding') {
        sendJson(res, 200, verifyFindingWithReceipt(db, {
          findingNodeId: parsed.finding_node_id,
          receiptId: parsed.receipt_id,
          actor: parsed.actor || 'collab-hub',
          note: parsed.note || '',
        }));
      } else {
        sendJson(res, 200, {
          receipt: recordEvidenceReceipt(db, {
            missionId: parsed.mission_id || null,
            project: parsed.project || '*',
            taskId: parsed.task_id || null,
            nodeId: parsed.node_id || null,
            assetId: parsed.asset_id || null,
            kind: parsed.kind || 'command_output',
            actor: parsed.actor || 'collab-hub',
            summary: parsed.summary,
            commandOrRef: parsed.command_or_ref || '',
            exitCode: parsed.exit_code ?? null,
            payloadText: parsed.payload_text || '',
          }),
        });
      }
    } catch (err) { sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/approvals') {
    const status = url.searchParams.get('status') || null;
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJson(res, 200, {
      ...listApprovalRequests(db, { status, limit }),
      brakes: listExecutionBrakes(db, { enabledOnly: false }),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/approvals/brakes') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        brake: saveExecutionBrake(db, {
          brakeId: parsed.brake_id || null,
          name: parsed.name,
          kind: parsed.kind,
          scopeProject: parsed.scope_project || '*',
          targetPattern: parsed.target_pattern || '*',
          actionTypes: parsed.action_types || ['*'],
          riskLevel: parsed.risk_level || 'high',
          threshold: parsed.threshold ?? null,
          effect: parsed.effect || null,
          reason: parsed.reason || '',
          enabled: parsed.enabled !== false,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/approvals/brakes/delete') {
    const parsed = await readBoundedJson(req);
    try { sendJson(res, 200, deleteExecutionBrake(db, parsed.brake_id || parsed.id)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/approvals/request') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        approval: createApprovalRequest(db, {
          actionType: parsed.action_type || 'task_dispatch',
          riskLevel: parsed.risk_level || 'high',
          actor: parsed.actor || 'collab-hub',
          member: parsed.member || null,
          projectDir: parsed.project_dir || '',
          batchId: parsed.batch_id || null,
          summary: parsed.summary,
          payloadSha256: parsed.payload_sha256 || '',
          payloadPreview: parsed.payload_preview || {},
          matchedBrakeId: parsed.matched_brake_id || null,
          ttlMinutes: parsed.ttl_minutes ?? 60,
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/approvals/decide') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        approval: decideApprovalRequest(db, {
          approvalId: parsed.approval_id,
          decision: parsed.decision,
          decidedBy: parsed.decided_by || 'operator',
          note: parsed.note || '',
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined }); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/approvals/resume') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, await approveAndResumeWithRuntime(db, {
        approvalId: parsed.approval_id,
        decidedBy: parsed.decided_by || 'operator',
        note: parsed.note || '',
        allowAlreadyApproved: Boolean(parsed.allow_already_approved),
      }, dispatchDeps));
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') {
        sendJson(res, 202, {
          ok: false,
          code: err.code,
          error: String(err.message || err),
          approval: err.approval || null,
          gate: err.gate || null,
        });
      } else {
        sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
      }
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/approvals/expire') {
    await readBoundedJson(req);
    sendJson(res, 200, expireStaleApprovals(db));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/worktrees/reconcile-merge') {
    const parsed = await readBoundedJson(req);
    if (parsed.cleanup !== undefined && typeof parsed.cleanup !== 'boolean') {
      sendJson(res, 400, { error: 'cleanup must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, reconcileWorktreeMerge(db, {
        taskId: parsed.task_id,
        approvalId: parsed.approval_id || null,
        cleanup: parsed.cleanup === true,
      }));
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/quality/audit') {
    const parsed = await readBoundedJson(req);
    if (parsed.strict !== undefined && typeof parsed.strict !== 'boolean') {
      sendJson(res, 400, { error: 'strict must be a strict boolean' });
      return true;
    }
    if (parsed.record_receipt !== undefined && typeof parsed.record_receipt !== 'boolean') {
      sendJson(res, 400, { error: 'record_receipt must be a strict boolean' });
      return true;
    }
    try {
      const report = auditDeliverableQuality(db, {
        projectDir: parsed.project_dir || dispatchDeps.workspaceRoot || null,
        files: parsed.files ?? null,
        project: parsed.project || null,
        maxFiles: parsed.max_files ?? parsed.limit ?? 160,
        strict: parsed.strict === true,
        recordReceipt: parsed.record_receipt === true,
        includeArchHealth: Boolean(parsed.include_arch_health),
        actor: parsed.actor || 'http',
        taskId: parsed.task_id || null,
        workspaceRoot: dispatchDeps?.workspaceRoot || undefined,
        extraRoots: dispatchDeps?.extraRoots || undefined,
      });
      sendToonOrJson(report);
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/quality/scaffold') {
    const parsed = await readBoundedJson(req);
    if (parsed.write !== undefined && typeof parsed.write !== 'boolean') {
      sendJson(res, 400, { error: 'write must be a strict boolean' });
      return true;
    }
    if (parsed.overwrite !== undefined && typeof parsed.overwrite !== 'boolean') {
      sendJson(res, 400, { error: 'overwrite must be a strict boolean' });
      return true;
    }
    try {
      const kind = String(parsed.kind || 'design_md').trim().toLowerCase();
      let result;
      if (kind === 'design_md') {
        result = scaffoldDesignSystemMd({
          projectDir: parsed.project_dir || null,
          projectName: parsed.project_name || null,
          preset: parsed.preset || 'precision-obsidian',
          write: parsed.write === true,
          overwrite: parsed.overwrite === true,
          outputPath: parsed.output_path || 'DESIGN.md',
        });
      } else if (kind === 'vibe_spec') {
        result = scaffoldVibeSpecMd({
          projectDir: parsed.project_dir || null,
          projectName: parsed.project_name || null,
          goal: parsed.goal || '',
          write: parsed.write === true,
          overwrite: parsed.overwrite === true,
          outputPath: parsed.output_path || 'SPEC.md',
        });
      } else {
        throw new Error(`Unsupported scaffold kind "${parsed.kind}". Use: design_md | vibe_spec`);
      }
      sendJson(res, 200, { ok: true, presets: Object.keys(DESIGN_PRESETS), ...result });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/graph/arch-health') {
    const parsed = await readBoundedJson(req);
    try {
      const report = analyzeArchitectureHealth(db, {
        projectDir: parsed.project_dir || null,
        project: parsed.project || null,
        maxFiles: parsed.max_files ?? 200,
        workspaceRoot: dispatchDeps?.workspaceRoot || undefined,
        extraRoots: dispatchDeps?.extraRoots || undefined,
      });
      sendToonOrJson(report);
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/context/compress') {
    const parsed = await readBoundedJson(req);
    try {
      const target = parsed.payload !== undefined ? parsed.payload : (parsed.text ?? '');
      const result = compressContextPayload(target, {
        mode: parsed.mode || 'auto',
        maxChars: parsed.max_chars ?? 12000,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }

  return false;
}
