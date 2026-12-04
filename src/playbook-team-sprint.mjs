import { createHash } from 'node:crypto';
import path from 'node:path';
import { WORKSPACE_ROOT, resolveProjectDir } from './config.mjs';
import { createConsensusRound } from './consensus.mjs';
import { getMemberStatuses } from './db.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { SPECIALTY_LANES, decomposeFirstPrinciplesSquad, getAgentCapabilityProfile } from './router.mjs';
import { createCollabRoom, findRoomForProjectDir } from './workspace-room.mjs';

const BACKGROUND_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'generic-cli', 'openai-http']);
const DESKTOP_SPRINT_MEMBERS = new Set(['codex', 'claude', 'agy']);
const SPRINT_ROLES = {
  backend_core: ['implementer', 'reviewer'],
  aesthetics_ui: ['implementer', 'planner'],
  copywriting_docs: ['synthesizer', 'planner', 'implementer'],
  grunt_ops: ['tester', 'implementer'],
  research_critique: ['researcher', 'reviewer'],
};

export async function runTeamSprint(db, { batchId, projectDir, goal, members, initRoom, openConsensus }, deps) {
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
