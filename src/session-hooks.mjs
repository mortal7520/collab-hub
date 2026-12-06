/**
 * CollabHub v9.0 — Zero-Dependency Lifecycle Session Hooks & Brief Builder (`src/session-hooks.mjs`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses, logEvent, touchPassiveDesktopHeartbeat } from './db.mjs';
import { computeAssetCoverage, rankAssetsPageRank } from './dual-graph.mjs';
import { listImprovementItems, recordImprovementItem } from './evolution-api.mjs';
import { isPlainObject, nowIso } from './kernel/util.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { listMemoryNotes } from './memory.mjs';
import { detectProjectContracts } from './quality-gate.mjs';
import { listIncidentLessons } from './self-improve.mjs';
import { DEFAULT_GUIDES_PATH, loadLocalSkillGuides } from './skills-hub.mjs';
import { findRoomForProjectDir } from './workspace-room.mjs';

const clampText = (text, maxChars) => {
  const s = String(text || '');
  return maxChars <= 0 ? '' : (s.length <= maxChars ? s : `${s.slice(0, Math.max(0, maxChars - 3))}...`);
};

const tryOr = (fn, fallback) => {
  try { return fn(); } catch { return fallback; }
};

function resolveBriefProjectDir(projectDir, workspaceRoot) {
  const root = String(workspaceRoot || WORKSPACE_ROOT);
  const raw = projectDir ? String(projectDir).trim() : '';
  if (!raw) return root;
  const resolved = path.resolve(raw);
  return tryOr(() => (fs.existsSync(resolved) ? resolved : root), root);
}

export function buildSessionBrief(db, {
  projectDir = null, workspaceRoot = WORKSPACE_ROOT, client = 'antigravity',
  maxChars = 1100, mode = process.env.COLLAB_HUB_BRIEF_MODE || 'standard', guidesPath = DEFAULT_GUIDES_PATH,
} = {}) {
  const effectiveDir = resolveBriefProjectDir(projectDir, workspaceRoot);
  const projectName = path.basename(effectiveDir) || 'workspace';
  const safeMode = String(mode || 'standard').trim().toLowerCase() === 'glance' ? 'glance' : 'standard';

  let coverage = { total_assets: 0, coverage_pct: 0 };
  let topRanked = [];
  let memories = [];
  let lessons = [];
  let pendingApprovalsCount = 0;
  let activeClaimsCount = 0;
  let openImprovementsCount = 0;
  let statuses = [];
  let usageTotals = { today_tokens: 0, mcp_calls_total: 0 };

  if (db) {
    const now = nowIso();
    tryOr(() => {
      coverage = computeAssetCoverage(db, { project: projectName });
      if (coverage.total_assets > 0) topRanked = rankAssetsPageRank(db, { project: projectName, limit: 3 }).assets || [];
    }, null);
    memories = tryOr(() => listMemoryNotes(db, { project: projectName, limit: 3 }) || [], []);
    lessons = tryOr(() => (listIncidentLessons(db, { activeOnly: true, limit: 20 }) || [])
      .filter((l) => !l.project || l.project === '*' || String(l.project).toLowerCase() === projectName.toLowerCase())
      .slice(0, 3), []);
    pendingApprovalsCount = tryOr(() => {
      const normDir = effectiveDir.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
      return db.prepare("SELECT project_dir FROM approval_requests WHERE status = 'pending' AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?) ORDER BY created_at DESC LIMIT 50")
        .all(now).filter((a) => {
          if (!a.project_dir) return true;
          const ap = String(a.project_dir).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
          return ap === normDir || ap === projectName.toLowerCase();
        }).length;
    }, 0);
    activeClaimsCount = tryOr(() => {
      const roomMeta = findRoomForProjectDir(db, effectiveDir);
      if (!roomMeta?.room_id) return 0;
      return Number(db.prepare("SELECT COUNT(*) AS c FROM room_claims WHERE room_id = ? AND status = 'active' AND (lease_expires_at IS NULL OR lease_expires_at = '' OR lease_expires_at > ?)")
        .get(roomMeta.room_id, now)?.c || 0);
    }, 0);
    openImprovementsCount = tryOr(() => (listImprovementItems(db, { status: 'open', limit: 50 }) || []).length, 0);
    statuses = tryOr(() => getMemberStatuses(db) || [], []);
    usageTotals = tryOr(() => getLiveAgentUsage(db, { includeLocalScan: false })?.totals || usageTotals, usageTotals);
  }

  const onlineMembers = statuses.filter((m) => m && ['online', 'idle'].includes(m.state)).map((m) => `${m.member}(${m.state})`);
  const guidesTopicLine = tryOr(() => {
    const localGuides = loadLocalSkillGuides({ guidesPath });
    const topics = localGuides.exists ? [...new Set(localGuides.guides.map((g) => g.topic).filter(Boolean))].slice(0, 6) : [];
    return topics.length > 0 ? `Guides: ${topics.join(' | ')} (call collab_skills_hub action=guide)` : '';
  }, '');

  const lines = [`[CollabHub Session Brief | project=${projectName} | client=${client}]`];
  const contracts = detectProjectContracts(effectiveDir);

  const finishBrief = (budget) => {
    const brief = clampText(lines.join('\n').replaceAll('\u00b7', ' | '), budget);
    return {
      project: projectName, project_dir: effectiveDir, mode: safeMode,
      chars: brief.length, estimated_tokens: Math.ceil(brief.length / 4), brief,
      metrics: {
        assets: coverage.total_assets || 0, coverage_pct: coverage.coverage_pct || 0,
        memories: memories.length, lessons: lessons.length, pending_approvals: pendingApprovalsCount,
        active_claims: activeClaimsCount, open_improvements: openImprovementsCount,
        online_members: onlineMembers.length, contracts,
      },
    };
  };

  if (safeMode === 'glance') {
    const coreShort = topRanked.length > 0 ? topRanked.slice(0, 3).map((a) => a.ref_path || a.name).filter(Boolean).join(', ') : 'unindexed (run collab-hub bootstrap)';
    const budget = Math.max(200, Math.min(540, Number(maxChars) || 540));
    lines.push(
      `State: online=${onlineMembers.length}${onlineMembers.length ? ` (${onlineMembers.slice(0, 4).join(', ')})` : ''} | approvals=${pendingApprovalsCount} | claims=${activeClaimsCount} | issues=${openImprovementsCount}`,
      `Core: ${coreShort}`,
      `Checks: SPEC=${contracts.has_spec_md ? 'yes' : 'no'} | DESIGN=${contracts.has_design_md ? 'yes' : 'no'} | glance: collab-hub glance`,
    );
    if (guidesTopicLine && lines.join('\n').length + 1 + guidesTopicLine.length <= budget) lines.push(guidesTopicLine);
    return finishBrief(budget);
  }

  lines.push(topRanked.length > 0
    ? `Core Files (PageRank top of ${coverage.total_assets} assets, explored ${coverage.coverage_pct}%): ${topRanked.map((a) => a.ref_path || a.name).filter(Boolean).join(', ')}`
    : `Core Files: not yet indexed for ${projectName} (run collab_graph(action="scan_assets") or collab-hub bootstrap)`);

  if (memories.length > 0) {
    const memSummary = memories.slice(0, 2).map((m) => {
      const badge = m.trust_tier === 'verified' ? '[verified] ' : '';
      const title = String(m.title || '').replace(/\s+/g, ' ').trim().slice(0, 34);
      const preview = String(m.preview ?? m.content ?? m.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return preview ? `${badge}${title}: ${preview}` : `${badge}${title}`;
    }).join(' ; ');
    lines.push(clampText(`Project Memory: ${memSummary}`, 195));
  }
  if (lessons.length > 0) {
    const lessonSummary = lessons.slice(0, 2).map((l) => `[${l.member}] ${String(l.guardrail || '').replace(/\s+/g, ' ').trim().slice(0, 72)}`).join(' ; ');
    lines.push(clampText(`Active Gotchas/Instincts: ${lessonSummary}`, 210));
  }

  const budget = Math.max(200, Number(maxChars) || 1100);
  lines.push(
    `Pending Work: approvals=${pendingApprovalsCount}, claims=${activeClaimsCount}, open_improvements=${openImprovementsCount}, today_tok=${usageTotals.today_tokens || 0}, mcp_calls=${usageTotals.mcp_calls_total || 0}`,
    `5-Lane Fleet (${onlineMembers.length ? onlineMembers.join(', ') : 'none'}): codex=backend/sec, claude=UI/CSS, agy=copy/docs, dsh/agy-hy=ops/tests, muse=research`,
    `Contracts: SPEC=${contracts.has_spec_md ? 'yes' : 'no'}, DESIGN=${contracts.has_design_md ? 'yes' : 'no'}, AGENTS=${contracts.has_agents_md ? 'yes' : 'no'} | Gate: run collab_evidence(action="quality_audit") + fresh-eyes review before delivery`,
    'Use collab_dispatch(session_action="handoff") for independent CLI-first turns, with an exact member, project and stable request_id. Use session_action="routes" to see member routes.',
    'Keep work orders with dependencies or leases on task dispatch. Resume an existing Desktop, CLI, DSH or Muse request on its original surface.',
    'Tip: call collab_plan(work_order=true) or collab_graph(action="blast_radius") before edits; save decisions via collab_memory_write.',
  );
  if (guidesTopicLine && lines.join('\n').length + 1 + guidesTopicLine.length <= budget) lines.push(guidesTopicLine);
  return finishBrief(budget);
}

function normalizeHostMember(client) {
  const c = String(client || '').toLowerCase();
  if (c.includes('antigravity') || c.includes('agy') || c.includes('gemini')) return 'agy';
  if (c.includes('claude')) return 'claude';
  if (c.includes('codex')) return 'codex';
  return null;
}

export function runLifecycleHook(db, {
  event = 'session-start', client = 'antigravity', payload = {}, workspaceRoot = WORKSPACE_ROOT, mode = undefined,
} = {}) {
  return tryOr(() => {
    const safeEvent = String(event || 'session-start').trim().toLowerCase();
    const safeClient = String(client || 'antigravity').trim().toLowerCase();
    const p = isPlainObject(payload) ? payload : {};
    const cwd = p.cwd || (Array.isArray(p.workspacePaths) && p.workspacePaths[0]) || workspaceRoot;
    const hostMember = normalizeHostMember(safeClient);
    const projectName = path.basename(resolveBriefProjectDir(cwd, workspaceRoot)) || 'workspace';
    const briefMode = mode || p.mode || process.env.COLLAB_HUB_BRIEF_MODE || 'standard';

    if (safeEvent === 'session-start') {
      if (hostMember && db) tryOr(() => touchPassiveDesktopHeartbeat(db, hostMember, `${safeClient}-hook`), null);
      if (db) tryOr(() => logEvent(db, {
        eventType: 'session.started', actor: hostMember || safeClient,
        payload: { client: safeClient, project: projectName, conversation_id: String(p.conversationId || p.session_id || '').slice(0, 64) },
      }), null);
      const res = buildSessionBrief(db, { projectDir: cwd, workspaceRoot, client: safeClient, mode: briefMode });
      return safeClient === 'claude'
        ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: res.brief } }
        : { injectSteps: [{ systemMessage: { systemMessage: res.brief } }] };
    }
    if (safeEvent === 'post-tool') {
      const toolName = p.toolCall?.name || p.tool_name || '';
      const errMsg = p.error || p.tool_response?.error || '';
      if (errMsg && db) tryOr(() => recordImprovementItem(db, {
        source: 'hook_tool_error', category: 'tool_ux', severity: 'low', project: projectName,
        component: String(toolName || 'tool').slice(0, 64), title: `Hook captured ${toolName || 'tool'} failure`,
        evidenceSummary: String(errMsg).slice(0, 220), proposedFix: 'Review recurring command/tool friction in collab_evolve.',
      }), null);
      return {};
    }
    if (safeEvent === 'stop') {
      if (db) tryOr(() => logEvent(db, {
        eventType: 'session.ended', actor: hostMember || safeClient,
        payload: { client: safeClient, project: projectName, reason: String(p.terminationReason || (p.stop_hook_active ? 'active' : 'completed')).slice(0, 64) },
      }), null);
      return safeClient === 'claude' ? {} : { decision: 'allow' };
    }
    return {};
  }, {});
}
