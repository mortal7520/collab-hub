import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses, parseTaskRow } from './db.mjs';
import { listWorkspaceProjects } from './doctor.mjs';
import { buildMcpHubSnapshot } from './mcp-hub.mjs';
import { listMergeQueue } from './merge-queue.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { buildSkillsRulesSnapshot } from './skills-hub.mjs';
import { listWorktrees } from './worktree.mjs';

export function readCockpitFleet(db, projectDir) {
  const members = getMemberStatuses(db);
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 60').all().map(parseTaskRow);
  const worktrees = listWorktrees(db);
  const merge_queue = listMergeQueue(db);
  const mcp_hub = buildMcpHubSnapshot(db);
  const skills_hub = buildSkillsRulesSnapshot({ projectDir: projectDir || WORKSPACE_ROOT });
  const self_improve = getSelfImproveSummary(db);
  const workspaces = listWorkspaceProjects(WORKSPACE_ROOT).slice(0, 30);
  return { members, tasks, worktrees, merge_queue, mcp_hub, skills_hub, self_improve, workspaces };
}
