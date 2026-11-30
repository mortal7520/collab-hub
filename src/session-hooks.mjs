/**
 * CollabHub v3.2 — Zero-Dependency Lifecycle Session Hooks & Brief Builder (`src/session-hooks.mjs`)
 *
 * Inspired by `thedotmack/claude-mem` (Apache-2.0, a9db4e011bed) and `affaan-m/ECC` (MIT, 4adeee6732a1):
 * Automatically injects a bounded, metadata-only project & fleet brief on every fresh conversation
 * (`SessionStart`), records repeating CLI/command friction on tool failures (`PostToolUse`),
 * and marks clean session closure (`Stop`) without ever blocking host agents (`fail-open`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { listApprovalRequests } from './approval-gates.mjs';
import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses, logEvent, touchPassiveDesktopHeartbeat } from './db.mjs';
import { computeAssetCoverage, rankAssetsPageRank } from './dual-graph.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { listMemoryNotes } from './memory.mjs';
import { listImprovementItems, recordImprovementItem } from './self-evolution.mjs';
import { listIncidentLessons } from './self-improve.mjs';
import { detectProjectContracts } from './quality-gate.mjs';
import { findRoomForProjectDir, getRoomStatus } from './workspace-room.mjs';

function clampText(text, maxChars) {
  const s = String(text || '');
  if (maxChars <= 0) return '';
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 3))}...`;
}

function resolveBriefProjectDir(projectDir, workspaceRoot) {
  const root = String(workspaceRoot || WORKSPACE_ROOT);
  const raw = projectDir ? String(projectDir).trim() : '';
  if (!raw) return root;
  const resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) return resolved;
  } catch { /* fall back */ }
  return root;
}

/**
 * Build a concise, fast (<40ms), strictly metadata-only brief for fresh sessions.
 * Uses cached SQLite tables and skips slow local JSONL filesystem scans (`includeLocalScan: false`).
 */
export function buildSessionBrief(db, {
  projectDir = null,
  workspaceRoot = WORKSPACE_ROOT,
  client = 'antigravity',
  maxChars = 1100,
} = {}) {
  const effectiveDir = resolveBriefProjectDir(projectDir, workspaceRoot);
  const projectName = path.basename(effectiveDir) || 'workspace';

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
    try {
      coverage = computeAssetCoverage(db, { project: projectName });
      if (coverage.total_assets > 0) {
        topRanked = rankAssetsPageRank(db, { project: projectName, limit: 3 }).assets || [];
      }
    } catch { /* best-effort */ }

    try {
      memories = listMemoryNotes(db, { project: projectName, limit: 3 }) || [];
    } catch { memories = []; }

    try {
      const allLessons = listIncidentLessons(db, { activeOnly: true, limit: 20 }) || [];
      lessons = allLessons
        .filter((l) => !l.project || l.project === '*' || String(l.project).toLowerCase() === projectName.toLowerCase())
        .slice(0, 3);
    } catch { lessons = []; }

    try {
      const normDir = effectiveDir.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
      const pending = listApprovalRequests(db, { status: 'pending', limit: 20 }).approvals || [];
      pendingApprovalsCount = pending.filter((a) => {
        if (!a.project_dir) return true;
        const ap = String(a.project_dir).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
        return ap === normDir || ap === projectName.toLowerCase();
      }).length;
    } catch { pendingApprovalsCount = 0; }

    try {
      const roomMeta = findRoomForProjectDir(db, effectiveDir);
      if (roomMeta?.room_id) {
        const room = getRoomStatus(db, roomMeta.room_id);
        activeClaimsCount = Array.isArray(room?.active_claims) ? room.active_claims.length : 0;
      }
    } catch { activeClaimsCount = 0; }

    try {
      openImprovementsCount = (listImprovementItems(db, { status: 'open', limit: 50 }) || []).length;
    } catch { openImprovementsCount = 0; }

    try {
      statuses = getMemberStatuses(db) || [];
    } catch { statuses = []; }

    try {
      const live = getLiveAgentUsage(db, { includeLocalScan: false });
      usageTotals = live?.totals || usageTotals;
    } catch { /* best-effort */ }
  }

  const onlineMembers = statuses
    .filter((m) => m && ['online', 'idle'].includes(m.state))
    .map((m) => `${m.member}(${m.state})`);

  const lines = [`[CollabHub Session Brief | project=${projectName} | client=${client}]`];

  if (topRanked.length > 0) {
    const coreFiles = topRanked.map((a) => a.ref_path || a.name).filter(Boolean).join(', ');
    lines.push(`Core Files (PageRank top of ${coverage.total_assets} assets, explored ${coverage.coverage_pct}%): ${coreFiles}`);
  } else {
    lines.push(`Core Files: not yet indexed for ${projectName} (run collab_graph(action="scan_assets") or collab-hub bootstrap)`);
  }

  if (memories.length > 0) {
    const memSummary = memories
      .slice(0, 2)
      .map((m) => {
        const tierBadge = m.trust_tier === 'verified' ? '[verified] ' : '';
        const title = String(m.title || '').replace(/\s+/g, ' ').trim().slice(0, 34);
        const preview = String(m.preview ?? m.content ?? m.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        return preview ? `${tierBadge}${title}: ${preview}` : `${tierBadge}${title}`;
      })
      .join(' ; ');
    lines.push(clampText(`Project Memory: ${memSummary}`, 195));
  }

  if (lessons.length > 0) {
    const lessonSummary = lessons
      .slice(0, 2)
      .map((l) => `[${l.member}] ${String(l.guardrail || '').replace(/\s+/g, ' ').trim().slice(0, 72)}`)
      .join(' ; ');
    lines.push(clampText(`Active Gotchas/Instincts: ${lessonSummary}`, 210));
  }

  const contracts = detectProjectContracts(effectiveDir);

  lines.push(`Pending Work: approvals=${pendingApprovalsCount}, claims=${activeClaimsCount}, open_improvements=${openImprovementsCount}, today_tok=${usageTotals.today_tokens || 0}, mcp_calls=${usageTotals.mcp_calls_total || 0}`);
  lines.push(`5-Lane Fleet (${onlineMembers.length ? onlineMembers.join(', ') : 'none'}): codex=backend/sec, claude=UI/CSS, agy=copy/docs, dsh/agy-hy=ops/tests, muse=research`);
  lines.push(`Contracts: SPEC=${contracts.has_spec_md ? 'yes' : 'no'}, DESIGN=${contracts.has_design_md ? 'yes' : 'no'}, AGENTS=${contracts.has_agents_md ? 'yes' : 'no'} | Gate: run collab_evidence(action="quality_audit") + fresh-eyes review before delivery`);
  lines.push('Tip: call collab_plan(work_order=true) or collab_graph(action="blast_radius") before edits; save decisions via collab_memory_write.');

  const brief = clampText(lines.join('\n'), Math.max(200, Number(maxChars) || 1100));
  const chars = brief.length;
  return {
    project: projectName,
    project_dir: effectiveDir,
    chars,
    estimated_tokens: Math.ceil(chars / 4),
    brief,
    metrics: {
      assets: coverage.total_assets || 0,
      coverage_pct: coverage.coverage_pct || 0,
      memories: memories.length,
      lessons: lessons.length,
      pending_approvals: pendingApprovalsCount,
      active_claims: activeClaimsCount,
      open_improvements: openImprovementsCount,
      online_members: onlineMembers.length,
      contracts,
    },
  };
}

function normalizeHostMember(client) {
  const c = String(client || '').toLowerCase();
  if (c.includes('antigravity') || c.includes('agy') || c.includes('gemini')) return 'agy';
  if (c.includes('claude')) return 'claude';
  if (c.includes('codex')) return 'codex';
  return null;
}

/**
 * Execute a fail-open lifecycle hook (`session-start` | `post-tool` | `stop`) for Antigravity or Claude Code.
 */
export function runLifecycleHook(db, {
  event = 'session-start',
  client = 'antigravity',
  payload = {},
  workspaceRoot = WORKSPACE_ROOT,
} = {}) {
  try {
    const safeEvent = String(event || 'session-start').trim().toLowerCase();
    const safeClient = String(client || 'antigravity').trim().toLowerCase();
    const p = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const cwd = p.cwd || (Array.isArray(p.workspacePaths) && p.workspacePaths[0]) || workspaceRoot;
    const hostMember = normalizeHostMember(safeClient);
    const projectName = path.basename(resolveBriefProjectDir(cwd, workspaceRoot)) || 'workspace';

    if (safeEvent === 'session-start') {
      if (hostMember && db) {
        try { touchPassiveDesktopHeartbeat(db, hostMember, `${safeClient}-hook`); } catch {}
      }
      if (db) {
        try {
          logEvent(db, {
            eventType: 'session.started',
            actor: hostMember || safeClient,
            payload: {
              client: safeClient,
              project: projectName,
              conversation_id: String(p.conversationId || p.session_id || '').slice(0, 64),
            },
          });
        } catch {}
      }
      const res = buildSessionBrief(db, { projectDir: cwd, workspaceRoot, client: safeClient });
      if (safeClient === 'claude') {
        return {
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: res.brief,
          },
        };
      }
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: res.brief,
            },
          },
        ],
      };
    }

    if (safeEvent === 'post-tool') {
      const toolName = p.toolCall?.name || p.tool_name || '';
      const errMsg = p.error || p.tool_response?.error || '';
      if (errMsg && db) {
        try {
          recordImprovementItem(db, {
            source: 'hook_tool_error',
            category: 'tool_ux',
            severity: 'low',
            project: projectName,
            component: String(toolName || 'tool').slice(0, 64),
            title: `Hook captured ${toolName || 'tool'} failure`,
            evidenceSummary: String(errMsg).slice(0, 220),
            proposedFix: 'Review recurring command/tool friction in collab_evolve.',
          });
        } catch {}
      }
      return {};
    }

    if (safeEvent === 'stop') {
      if (db) {
        try {
          logEvent(db, {
            eventType: 'session.ended',
            actor: hostMember || safeClient,
            payload: {
              client: safeClient,
              project: projectName,
              reason: String(p.terminationReason || (p.stop_hook_active ? 'active' : 'completed')).slice(0, 64),
            },
          });
        } catch {}
      }
      return safeClient === 'claude' ? {} : { decision: 'allow' };
    }

    return {};
  } catch {
    return {};
  }
}
