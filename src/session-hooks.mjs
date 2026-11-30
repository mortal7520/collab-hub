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
import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses, logEvent, touchPassiveDesktopHeartbeat } from './db.mjs';
import { computeAssetCoverage, rankAssetsPageRank } from './dual-graph.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { listMemoryNotes } from './memory.mjs';
import { listImprovementItems, recordImprovementItem } from './self-evolution.mjs';
import { listIncidentLessons } from './self-improve.mjs';
import { detectProjectContracts } from './quality-gate.mjs';
import { DEFAULT_GUIDES_PATH, loadLocalSkillGuides } from './skills-hub.mjs';
import { findRoomForProjectDir } from './workspace-room.mjs';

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
  mode = process.env.COLLAB_HUB_BRIEF_MODE || 'standard',
  guidesPath = DEFAULT_GUIDES_PATH,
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
      const nowIso = new Date().toISOString();
      const pending = db.prepare(`
        SELECT project_dir
        FROM approval_requests
        WHERE status = 'pending' AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?)
        ORDER BY created_at DESC
        LIMIT 50
      `).all(nowIso);
      pendingApprovalsCount = pending.filter((a) => {
        if (!a.project_dir) return true;
        const ap = String(a.project_dir).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
        return ap === normDir || ap === projectName.toLowerCase();
      }).length;
    } catch { pendingApprovalsCount = 0; }

    try {
      const roomMeta = findRoomForProjectDir(db, effectiveDir);
      if (roomMeta?.room_id) {
        const nowIso = new Date().toISOString();
        activeClaimsCount = Number(db.prepare(`
          SELECT COUNT(*) AS c
          FROM room_claims
          WHERE room_id = ?
            AND status = 'active'
            AND (lease_expires_at IS NULL OR lease_expires_at = '' OR lease_expires_at > ?)
        `).get(roomMeta.room_id, nowIso)?.c || 0);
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

  let guidesTopicLine = '';
  try {
    const localGuides = loadLocalSkillGuides({ guidesPath });
    if (localGuides.exists && localGuides.guides.length > 0) {
      const topics = [...new Set(localGuides.guides.map((g) => g.topic).filter(Boolean))].slice(0, 6);
      if (topics.length > 0) {
        guidesTopicLine = `Guides: ${topics.join(' | ')} (call collab_skills_hub action=guide)`;
      }
    }
  } catch { /* ignore unreadable local guides */ }

  const lines = [`[CollabHub Session Brief | project=${projectName} | client=${client}]`];

  if (safeMode === 'glance') {
    const coreShort = topRanked.length > 0
      ? topRanked.slice(0, 3).map((a) => a.ref_path || a.name).filter(Boolean).join(', ')
      : 'unindexed (run collab-hub bootstrap)';
    const contracts = detectProjectContracts(effectiveDir);
    const budget = Math.max(200, Math.min(540, Number(maxChars) || 540));
    lines.push(`State: online=${onlineMembers.length}${onlineMembers.length ? ` (${onlineMembers.slice(0, 4).join(', ')})` : ''} | approvals=${pendingApprovalsCount} | claims=${activeClaimsCount} | issues=${openImprovementsCount}`);
    lines.push(`Core: ${coreShort}`);
    lines.push(`Checks: SPEC=${contracts.has_spec_md ? 'yes' : 'no'} | DESIGN=${contracts.has_design_md ? 'yes' : 'no'} | glance: collab-hub glance`);
    if (guidesTopicLine && lines.join('\n').length + 1 + guidesTopicLine.length <= budget) {
      lines.push(guidesTopicLine);
    }
    const brief = clampText(lines.join('\n').replaceAll('\u00b7', ' | '), budget);
    const chars = brief.length;
    return {
      project: projectName,
      project_dir: effectiveDir,
      mode: safeMode,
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
  if (guidesTopicLine) {
    const currentLen = lines.join('\n').length;
    const budget = Math.max(200, Number(maxChars) || 1100);
    if (currentLen + 1 + guidesTopicLine.length <= budget) {
      lines.push(guidesTopicLine);
    }
  }

  const brief = clampText(lines.join('\n').replaceAll('\u00b7', ' | '), Math.max(200, Number(maxChars) || 1100));
  const chars = brief.length;
  return {
    project: projectName,
    project_dir: effectiveDir,
    mode: safeMode,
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
  mode = undefined,
} = {}) {
  try {
    const safeEvent = String(event || 'session-start').trim().toLowerCase();
    const safeClient = String(client || 'antigravity').trim().toLowerCase();
    const p = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const cwd = p.cwd || (Array.isArray(p.workspacePaths) && p.workspacePaths[0]) || workspaceRoot;
    const hostMember = normalizeHostMember(safeClient);
    const projectName = path.basename(resolveBriefProjectDir(cwd, workspaceRoot)) || 'workspace';
    const briefMode = mode || p.mode || process.env.COLLAB_HUB_BRIEF_MODE || 'standard';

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
      const res = buildSessionBrief(db, { projectDir: cwd, workspaceRoot, client: safeClient, mode: briefMode });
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
