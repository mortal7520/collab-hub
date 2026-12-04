import { createOverviewStudio } from './studio-overview.js';
import { createMcpStudio } from './studio-mcp.js';
import { createSkillsStudio } from './studio-skills.js';
import { createMergeQueueStudio } from './studio-merge-queue.js';
import { createWorktreeCommentsStudio } from './studio-comments.js';

export { registerStudioI18n } from './studio-copy.js';

function buildDemoComments() {
  return [
    {
      id: 101, task_id: 'demo-wt-01', file_path: 'src/example.mjs', line_no: 15, side: 'new',
      author: 'reviewer', body: 'Guard against empty strings after trim() and add a unit test for whitespace-only input.',
      status: 'open', rework_task_id: null, created_at: new Date(Date.now() - 420_000).toISOString(),
    },
    {
      id: 102, task_id: 'demo-wt-01', file_path: 'src/example.mjs', line_no: 11, side: 'new',
      author: 'reviewer', body: 'Nice template literal cleanup — matches repo style.',
      status: 'resolved', rework_task_id: null, created_at: new Date(Date.now() - 900_000).toISOString(),
    },
  ];
}

export function createStudiosController(ctx) {
  const { $ } = ctx;
  const sState = {
    mcp: null,
    mcpSyncPlan: null,
    mcpTools: [],
    mcpActiveTool: null,
    skills: null,
    skillsSyncPending: null,
    mergeQueue: [],
    commentsByTask: new Map(),
    demoComments: buildDemoComments(),
    activeDiffTaskId: null,
    activeDiffPin: null,
  };
  const overview = createOverviewStudio(ctx, sState);
  const mcp = createMcpStudio(ctx, sState);
  const skills = createSkillsStudio(ctx, sState);
  const queue = createMergeQueueStudio(ctx, sState);
  const comments = createWorktreeCommentsStudio(ctx, sState);

  function bindEvents() {
    overview.bindEvents();
    mcp.bindEvents();
    skills.bindEvents();
    queue.bindEvents();
    document.addEventListener('click', async ({ target }) => {
      if (!(target instanceof Element)) return;
      return mcp.handleClick(target) || skills.handleClick(target) || queue.handleClick(target) || comments.handleClick(target);
    });
  }

  function onViewEnter(viewId) {
    if (viewId === 'overview') overview.startOverviewConstellation();
    if (viewId === 'mcphub') mcp.loadMcpHub({ quiet: true });
    if (viewId === 'skills') skills.loadSkillsHub({ quiet: true });
    if (viewId === 'worktrees') queue.loadMergeQueue({ quiet: true });
  }

  function onLanguageChanged() {
    if (sState.mcp) mcp.renderMcpHub();
    if (sState.skills) skills.renderSkillsHub();
    queue.renderMergeQueue();
    if (sState.activeDiffTaskId && $('#wtCommentsSection')) comments.renderCommentsPanel(sState.activeDiffTaskId);
  }

  return {
    bindEvents, onViewEnter, onLanguageChanged,
    renderOverviewBento: overview.renderOverviewBento,
    renderMergeQueue: queue.renderMergeQueue,
    enhanceWorktreeDiffDrawer: comments.enhanceWorktreeDiffDrawer,
  };
}
