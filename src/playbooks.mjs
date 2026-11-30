import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { listApprovalRequests } from './approval-gates.mjs';
import { WORKSPACE_ROOT, resolveProjectDir } from './config.mjs';
import { createConsensusRound } from './consensus.mjs';
import { getMemberStatuses } from './db.mjs';
import {
  anchorNodeToAsset, computeAssetCoverage, linkExplorationNodes, listAssets, scanProjectAssets, upsertExplorationNode,
} from './dual-graph.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { reserveMailPaths } from './mail-sync.mjs';
import { writeMemoryNote } from './memory.mjs';
import { planDispatch } from './prober.mjs';
import {
  SPECIALTY_LANES, buildFirstPrinciplesBrief, decomposeFirstPrinciplesSquad, getAgentCapabilityProfile, selectAdversarialReviewer,
} from './router.mjs';
import { convertDocToMd, packRepoRepomix, searchAstGrep, searchSessionsCass } from './toolkit.mjs';
import { runDagWorkflow } from './workflows.mjs';
import { createCollabRoom, findRoomForProjectDir } from './workspace-room.mjs';
import { createWorktree } from './worktree.mjs';

const BACKGROUND_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'generic-cli', 'openai-http']);
const DESKTOP_SPRINT_MEMBERS = new Set(['codex', 'claude', 'agy']);
const SPRINT_ROLES = {
  backend_core: ['implementer', 'reviewer'],
  aesthetics_ui: ['implementer', 'planner'],
  copywriting_docs: ['synthesizer', 'planner', 'implementer'],
  grunt_ops: ['tester', 'implementer'],
  research_critique: ['researcher', 'reviewer'],
};

async function runTeamSprint(db, { batchId, projectDir, goal, members, initRoom, openConsensus }, deps) {
  const workspaceRoot = deps.workspaceRoot || WORKSPACE_ROOT;
  const project = resolveProjectDir(projectDir, { workspaceRoot, extraRoots: deps.extraRoots }).windows;
  const projectName = path.basename(project);
  const topic = String(goal || '').trim() || `Coordinate a team sprint for ${projectName || 'the workspace'}.`;
  const statuses = getMemberStatuses(db);
  const available = statuses.filter((m) => ['online', 'idle'].includes(m.state) && !m.in_cooldown);
  const background = available.filter((m) => BACKGROUND_DRIVERS.has(m.driver)
    || (m.member === 'claude' && m.channel === 'claude-cli' && !m.cli_in_cooldown));
  const desktop = available.filter((m) => DESKTOP_SPRINT_MEMBERS.has(m.member) && m.channel === 'desktop-native');
  const squad = decomposeFirstPrinciplesSquad(statuses, { goal });
  const backgroundSquad = decomposeFirstPrinciplesSquad(background, { goal });
  const defaults = [...backgroundSquad.map((lane) => lane.primary_member).filter(Boolean), ...desktop.map((m) => m.member)];
  const requested = [...new Set(Array.isArray(members) ? members : defaults)];
  const participants = new Map([...background, ...desktop].map((member) => [member.member, member]));
  const squadMembers = requested.filter((member) => participants.has(member));
  if (openConsensus !== false && squadMembers.length > 12) {
    throw new Error('A team sprint with consensus supports up to 12 participants.');
  }

  let room = null;
  if (initRoom !== false) {
    const existing = findRoomForProjectDir(db, project);
    if (existing) {
      room = { room_id: existing.room_id, room_dir: existing.room_dir, room_name: existing.name };
    } else {
      const slug = projectName.replace(/[^a-z0-9._-]+/gi, '-').replace(/^[^a-z0-9]+/i, '').slice(0, 49);
      const baseSlug = slug.length >= 2 ? slug : `project-${slug || 'sprint'}`;
      const collision = db.prepare('SELECT 1 FROM collab_rooms WHERE room_id = ?').get(`room_${baseSlug.toLowerCase()}`);
      const needsSuffix = collision || slug !== projectName || path.relative(workspaceRoot, path.dirname(project)) !== '';
      const projSlug = needsSuffix
        ? `${baseSlug.slice(0, 36)}-${createHash('sha256').update(project).digest('hex').slice(0, 12)}`
        : baseSlug;
      // A valid extra-root project can run a sprint without creating a room outside the workspace.
      try {
        room = await (deps.createCollabRoom || createCollabRoom)(db, {
          name: projSlug, projectDir: project, goal, writeAgentPointers: false,
          createGitRepo: false, confirmed: true, workspaceRoot,
        });
      } catch (err) {
        if (!/must remain inside allowed roots|must stay inside allowed workspace root/.test(err.message)) throw err;
      }
    }
  }
  const roomId = room?.room_id || null;
  const handoff = (deps.buildHandoffPack || buildHandoffPack)(db, {
    projectDir: project, roomId, saveArtifact: true, workspaceRoot, extraRoots: deps.extraRoots,
  });
  const consensusRound = openConsensus !== false && squadMembers.length
    ? await (deps.createConsensusRound || createConsensusRound)(db, {
      roundId: batchId, roomId, topic, members: squadMembers, projectDir: project, autoDispatch: false,
    })
    : null;

  const desktopIds = new Set(desktop.map((m) => m.member));
  const desktopHandoffPackets = [];
  const dispatches = [];
  for (const member of squadMembers) {
    const peer = participants.get(member);
    const strongest = getAgentCapabilityProfile(peer).top_strengths[0]?.category;
    const lane = squad.find((entry) => entry.primary_member === member)
      || backgroundSquad.find((entry) => entry.primary_member === member)
      || squad.find((entry) => SPECIALTY_LANES[entry.lane].preferred_members.includes(member))
      || squad.find((entry) => SPECIALTY_LANES[entry.lane].categories.includes(strongest))
      || squad.find((entry) => SPRINT_ROLES[entry.lane].some((role) => peer.roles.includes(role)))
      || squad[0];
    const roles = peer.roles;
    const preferred = lane.category === 'security_audit' ? ['reviewer', ...SPRINT_ROLES[lane.lane]] : SPRINT_ROLES[lane.lane];
    const role = preferred.find((candidate) => roles.includes(candidate)) || roles[0];
    const title = `[Team Sprint] ${member} / ${lane.lane}`;
    const prompt = [
      lane.first_principles_brief,
      `Sprint ${batchId}. Goal: ${topic}`,
      lane.summary,
      ...(handoff.artifact ? [`Handoff artifact: ${handoff.artifact.artifact_id}`] : []),
      'Report concrete findings and checks. Make edits only within an explicitly assigned file scope or isolated worktree.',
      ...(consensusRound ? ['End with a JSON vote containing stance (approve, modify, reject, or abstain), confidence (0–1), rationale, and blockers.'] : []),
    ].join('\n');
    if (desktopIds.has(member)) {
      desktopHandoffPackets.push({
        member, lane: lane.lane, channel: peer.channel, state: peer.state, sessions: peer.sessions,
        suggested_prompt: prompt,
        record_handoff_args: { batch_id: batchId, member, role, project_dir: project, title },
      });
    } else {
      dispatches.push({ batchId, member, role, projectDir: project, title, prompt, waitSec: 0, asyncRun: true });
    }
  }
  const dispatch = deps.dispatchBackgroundTask || dispatchBackgroundTask;
  const settled = await Promise.allSettled(dispatches.map(async (args) => dispatch(db, args, deps)));
  const dispatched = [];
  const errors = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      const { task_id, member, state, external_id } = result.value;
      dispatched.push({ task_id, member, state, external_id });
    } else {
      errors.push({ member: dispatches[index].member, error: String(result.reason?.message || result.reason) });
    }
  });
  const skipped = requested.filter((member) => !participants.has(member));
  return {
    playbook: 'team-sprint', batch_id: batchId, room, handoff_artifact: handoff.artifact, squad, dispatched,
    desktop_handoff_packets: desktopHandoffPackets, consensus_round: consensusRound,
    ...(errors.length ? { errors } : {}), ...(skipped.length ? { skipped } : {}),
  };
}

/**
 * Practical, high-leverage multi-agent playbooks that chain CollabHub's toolkit + dynamic agent roster.
 */
export async function runPlaybook(db, {
  playbook, batchId: customBatchId = null, projectDir, goal = '', members = null, include = null, astPattern = null, astLang = null, docPath = null, sessionQuery = null,
  initRoom = true, openConsensus = true,
}, deps = {}) {
  const safeCustom = customBatchId ? String(customBatchId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) : '';
  const batchId = safeCustom || `pb_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`;

  if (playbook === 'team-sprint') {
    return runTeamSprint(db, { batchId, projectDir, goal, members, initRoom, openConsensus }, deps);
  }

  if (playbook === 'code-review-squad') {
    // 1. Pack bounded repo context via repomix (so even remote/cloud or HTTP agents get exact source!)
    const pack = await (deps.packRepoRepomix || packRepoRepomix)({
      projectDir,
      include,
      compress: true,
      maxChars: 24000,
      workspaceRoot: deps.workspaceRoot,
      extraRoots: deps.extraRoots,
    });
    let astSummary = '';
    if (astPattern) {
      const astRes = await (deps.searchAstGrep || searchAstGrep)({
        projectDir, pattern: astPattern, lang: astLang, maxMatches: 25,
        workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots,
      });
      astSummary = `\n\n[AST Search "${astPattern}" (${astRes.total_matches} matches)]\n`
        + astRes.matches.map((m) => `- ${m.file}:${m.line}: ${m.text}`).join('\n');
    }

    // 2. Select available background-capable reviewers dynamically (never hardcoded to just 5!)
    let targetMembers = Array.isArray(members) && members.length ? members : null;
    let skipped = [];
    if (!targetMembers) {
      const plan = planDispatch(db, { role: 'reviewer', requireBackgroundAuto: true });
      targetMembers = plan.candidates.slice(0, 2).map((c) => c.member);
      skipped = plan.skipped;
    }

    const reviewGoal = goal || 'Find Critical/High security, concurrency, and architectural flaws.';
    const reviewPrompt = [
      buildFirstPrinciplesBrief({ goal: reviewGoal, role: 'reviewer', category: 'security_audit' }),
      `[CollabHub Adversarial Code Review Playbook | batch=${batchId}]`,
      `Goal: ${reviewGoal}`,
      astSummary,
      '\n[Compressed Repository Snapshot]\n' + pack.content,
    ].join('\n');

    // Dispatch all selected reviewers concurrently without aborting the squad on a single failure
    const settled = await Promise.allSettled(targetMembers.map((m) => dispatchBackgroundTask(db, {
      batchId,
      member: m,
      role: 'reviewer',
      projectDir,
      title: `[Review Squad] ${m} 独立代码审查`,
      prompt: reviewPrompt,
      waitSec: 0,
    }, deps)));

    const dispatched = [];
    const errors = [];
    settled.forEach((res, idx) => {
      const m = targetMembers[idx];
      if (res.status === 'fulfilled') {
        const t = res.value;
        dispatched.push({ task_id: t.task_id, member: t.member, state: t.state, external_id: t.external_id });
      } else {
        errors.push({ member: m, error: String(res.reason?.message || res.reason) });
      }
    });

    return {
      playbook,
      batch_id: batchId,
      packed_tokens: pack.approx_tokens,
      dispatched_count: dispatched.length,
      dispatched,
      errors,
      skipped,
      next_step: dispatched.length
        ? `Call collab_poll_batch(batch_id="${batchId}") to aggregate all independent reviews.`
        : 'No online background reviewers available right now; run collab_roster or register a generic-cli/openai-http reviewer.',
    };
  }

  if (playbook === 'research-and-pack') {
    const sections = [`# Research Pack (${batchId})`, `Goal: ${goal || 'Project research & evidence pack'}`];
    if (docPath) {
      const doc = await (deps.convertDocToMd || convertDocToMd)({
        filePath: docPath, maxChars: 12000, workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots,
      });
      sections.push(`## Converted Document (${doc.file_path})\n\n${doc.markdown}`);
    }
    if (sessionQuery) {
      const sess = await (deps.searchSessionsCass || searchSessionsCass)({ query: sessionQuery, limit: 8 });
      sections.push(`## Cross-Agent Session History ("${sessionQuery}")\n\n\`\`\`json\n${JSON.stringify(sess, null, 2).slice(0, 8000)}\n\`\`\``);
    }
    if (projectDir) {
      const pack = await (deps.packRepoRepomix || packRepoRepomix)({
        projectDir, include, compress: true, maxChars: 12000, workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots,
      });
      sections.push(`## Codebase Snapshot (~${pack.approx_tokens} tokens)\n\n${pack.content}`);
    }
    const projSlug = projectDir ? projectDir.split(/[\\/]/).filter(Boolean).pop() : 'workspace';
    const saved = writeMemoryNote(db, {
      project: projSlug,
      slug: `research-${batchId}`,
      title: `调研汇总：${(goal || projSlug).slice(0, 60)}`,
      tags: ['playbook', 'research-pack', batchId],
      author: 'collab-hub',
      content: sections.join('\n\n'),
      memoryDir: deps.memoryDir,
    });
    return { playbook, batch_id: batchId, memory_note: saved };
  }

  if (playbook === 'adversarial-debate') {
    const requested = Array.isArray(members) && members.length >= 2 ? [...new Set(members)] : null;
    let candidates;
    let skipped = [];
    if (requested) {
      const statuses = new Map(getMemberStatuses(db).map((m) => [m.member, m]));
      candidates = requested.slice(0, 2).map((member) => ({
        member, score: 0, model_family: getAgentCapabilityProfile(statuses.get(member) || { member }).model_family,
      }));
    } else {
      const plan = planDispatch(db, { role: 'reviewer', requireBackgroundAuto: true });
      candidates = plan.candidates;
      skipped = plan.skipped;
    }
    const advocate = candidates[0];
    const critic = selectAdversarialReviewer(candidates, { authorMember: advocate?.member, authorFamily: advocate?.model_family });
    if (!critic) {
      return {
        playbook,
        batch_id: batchId,
        dispatched_count: 0,
        skipped,
        next_step: 'adversarial-debate needs at least 2 online background agents (pass members=[...] or register local CLI/HTTP agents).',
      };
    }

    let snapshot = '';
    if (projectDir && include) {
      const pack = await (deps.packRepoRepomix || packRepoRepomix)({
        projectDir, include, compress: true, maxChars: 16000,
        workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots,
      });
      snapshot = `\n\n[Relevant Code Snapshot]\n${pack.content}`;
    }

    const topic = goal || 'Evaluate the current architecture and propose the highest-leverage improvements.';
    const steps = [
      {
        id: 'advocate',
        member: advocate.member,
        role: 'planner',
        title: `[Debate] ${advocate.member} 正方方案与落地路径`,
        prompt: `${buildFirstPrinciplesBrief({ goal: topic, role: 'planner', category: 'architecture' })}\nYou are the constructive architect/advocate.\nTopic: ${topic}\nPropose the clearest, most practical architecture & step-by-step plan with explicit trade-offs.${snapshot}`,
      },
      {
        id: 'redteam',
        member: critic.member,
        role: 'reviewer',
        title: `[Debate] ${critic.member} 反方红队对抗审查`,
        prompt: `${buildFirstPrinciplesBrief({ goal: topic, role: 'reviewer', category: 'security_audit', adversarialAgainst: advocate.member })}\nYou are an independent defensive reviewer.\nTopic: ${topic}\nIdentify hidden failure modes, security gaps, race conditions, maintenance traps, and simpler alternatives.${snapshot}`,
      },
    ];
    const synthMember = requested?.[2] || advocate.member;
    steps.push({
      id: 'verdict',
      member: synthMember,
      role: 'synthesizer',
      title: `[Debate] ${synthMember} 最终仲裁与行动清单`,
      depends_on: ['advocate', 'redteam'],
      auto_inject_context: true,
      prompt: `${buildFirstPrinciplesBrief({ goal: topic, role: 'synthesizer', category: 'architecture' })}\nSynthesize the advocate proposal and red-team critique above into: (1) Consensus decisions, (2) Disagreements resolved with reasoning, (3) Concrete prioritized action checklist for topic: ${topic}`,
    });

    const wfRes = await runDagWorkflow(db, {
      name: 'adversarial-debate',
      batchId,
      projectDir,
      steps,
      waitSec: 0,
      saveReportToMemory: true,
    }, deps);
    return { playbook, ...wfRes };
  }

  if (playbook === 'multi-agent-build') {
    let builder = Array.isArray(members) && members.length ? members[0] : null;
    let skipped = [];
    if (!builder) {
      const plan = planDispatch(db, { role: 'implementer', requireLocalFiles: true, requireBackgroundAuto: true });
      builder = plan.recommended?.member || null;
      skipped = plan.skipped;
    }
    if (!builder) {
      return {
        playbook,
        batch_id: batchId,
        dispatched_count: 0,
        skipped,
        next_step: 'multi-agent-build needs an online local-filesystem background implementer (e.g. dsh or a generic-cli agent).',
      };
    }

    const wtTaskId = `build_${batchId}`;
    const wt = createWorktree(db, {
      repoDir: projectDir,
      taskId: wtTaskId,
      member: builder,
      worktreeRoot: deps.worktreeRoot,
      workspaceRoot: deps.workspaceRoot,
    });
    const mail_lease = await (deps.reserveMailPaths || reserveMailPaths)({
      projectDir: wt.repo_dir,
      member: builder,
      paths: [`worktree:${wt.branch_name}`],
      reason: `Playbook multi-agent-build ${batchId}`,
    });
    const task = await dispatchBackgroundTask(db, {
      taskId: `${wtTaskId}_impl`,
      batchId,
      member: builder,
      role: 'implementer',
      projectDir: wt.repo_dir,
      worktreePath: wt.worktree_path,
      branchName: wt.branch_name,
      title: `[Build] ${builder} 隔离分支实现`,
      prompt: `Work strictly inside your isolated Git worktree (${wt.worktree_path}, branch ${wt.branch_name}).\nGoal: ${goal || 'Implement requested feature with unit tests.'}\nCommit clean changes to this branch and report exact test results.`,
      waitSec: 0,
    }, deps);

    return {
      playbook,
      batch_id: batchId,
      worktree: wt,
      mail_lease,
      task: { task_id: task.task_id, member: task.member, state: task.state, external_id: task.external_id },
      next_step: `Poll task "${task.task_id}", then run collab_worktree_review(task_id="${wtTaskId}") and collab_worktree_merge(task_id="${wtTaskId}", confirmed=true).`,
    };
  }

  if (playbook === 'dual-graph-mission') {
    const resolved = resolveProjectDir(projectDir, {
      workspaceRoot: deps.workspaceRoot || WORKSPACE_ROOT,
      extraRoots: deps.extraRoots,
    }).windows;
    const projectName = path.basename(resolved) || 'workspace';
    const missionGoal = String(goal || '').trim() || `Explore and verify engineering invariants across ${projectName}`;
    const scan = scanProjectAssets(db, {
      projectDir: resolved,
      project: projectName,
      workspaceRoot: deps.workspaceRoot || WORKSPACE_ROOT,
      extraRoots: deps.extraRoots,
    });
    const goalNode = upsertExplorationNode(db, {
      missionId: batchId,
      project: projectName,
      kind: 'goal',
      title: missionGoal.slice(0, 180),
      detail: `Root Dual-Graph mission for ${projectName} (${scan.scanned_files} files scanned).`,
      priority: 95,
      dedupeKey: 'root_goal',
    });
    if (scan.repo_asset?.asset_id) {
      anchorNodeToAsset(db, {
        missionId: batchId,
        nodeId: goalNode.node_id,
        assetId: scan.repo_asset.asset_id,
        anchorRole: 'targets',
      });
    }

    const squad = decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal: missionGoal });
    const { assets: discoveredAssets } = listAssets(db, { project: projectName, limit: 300 });
    const pickAssetsForLane = (lane) => {
      if (lane === 'backend_core') {
        return discoveredAssets.filter((a) => a.kind === 'table' || a.kind === 'endpoint' || (a.kind === 'module' && a.ref_path.startsWith('src/'))).slice(0, 4);
      }
      if (lane === 'aesthetics_ui') {
        return discoveredAssets.filter((a) => a.kind === 'module' && a.ref_path.startsWith('public/')).slice(0, 4);
      }
      if (lane === 'copywriting_docs') {
        return discoveredAssets.filter((a) => a.kind === 'doc' || /i18n|readme/i.test(a.ref_path || a.name)).slice(0, 4);
      }
      if (lane === 'grunt_ops') {
        return discoveredAssets.filter((a) => a.kind === 'test' || a.kind === 'config' || a.kind === 'workflow').slice(0, 4);
      }
      return discoveredAssets.filter((a) => a.kind === 'repo' || a.kind === 'doc').slice(0, 2);
    };

    const LANE_PRIORITY = { backend_core: 90, aesthetics_ui: 80, copywriting_docs: 75, grunt_ops: 70, research_critique: 65 };
    const intents = [];
    for (const laneSpec of squad) {
      const intentNode = upsertExplorationNode(db, {
        missionId: batchId,
        project: projectName,
        kind: 'intent',
        title: `[${laneSpec.lane}] ${laneSpec.summary}`,
        detail: laneSpec.first_principles_brief,
        priority: LANE_PRIORITY[laneSpec.lane] || 65,
        dedupeKey: `lane:${laneSpec.lane}`,
        meta: {
          lane: laneSpec.lane,
          suggested_member: laneSpec.primary_member,
          adversarial_reviewer: laneSpec.adversarial_reviewer,
        },
      });
      linkExplorationNodes(db, {
        missionId: batchId,
        fromNodeId: goalNode.node_id,
        toNodeId: intentNode.node_id,
        relation: 'spawns',
      });
      const matchedAssets = pickAssetsForLane(laneSpec.lane);
      for (const ast of matchedAssets) {
        anchorNodeToAsset(db, {
          missionId: batchId,
          nodeId: intentNode.node_id,
          assetId: ast.asset_id,
          anchorRole: 'targets',
        });
      }
      intents.push({
        ...intentNode,
        suggested_member: laneSpec.primary_member,
        adversarial_reviewer: laneSpec.adversarial_reviewer,
        anchored_assets: matchedAssets.map((a) => a.ref_path || a.name),
      });
    }

    const coverage = computeAssetCoverage(db, { project: projectName, missionId: batchId });
    const pendingApprovals = listApprovalRequests(db, { status: 'pending', limit: 10 });
    const handoff = buildHandoffPack(db, {
      projectDir: resolved,
      saveArtifact: true,
      workspaceRoot: deps.workspaceRoot || WORKSPACE_ROOT,
      extraRoots: deps.extraRoots,
    });

    return {
      playbook,
      batch_id: batchId,
      mission_id: batchId,
      project: projectName,
      scan,
      goal_node: goalNode,
      intents,
      coverage,
      pending_approvals: pendingApprovals.counts.pending,
      handoff_artifact: handoff.artifact,
      next_step: `Workers should claim intents with collab_graph(action="claim_intent", node_id="...", owner_agent="..."), attach proof via collab_evidence(action="record"), and finish via collab_graph(action="complete_intent").`,
    };
  }

  throw new Error(`Unknown playbook "${playbook}". Available: team-sprint, code-review-squad, research-and-pack, adversarial-debate, multi-agent-build, dual-graph-mission`);
}
