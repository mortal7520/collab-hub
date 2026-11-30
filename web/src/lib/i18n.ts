export type Lang = 'en' | 'zh';

export type NavGroupId = 'core' | 'intel' | 'infra';

export type ViewId =
  | 'overview'
  | 'tasks'
  | 'dag'
  | 'rooms'
  | 'graph'
  | 'analytics'
  | 'mcphub'
  | 'skills'
  | 'worktrees'
  | 'system';

export const NAV_GROUPS: Array<{ id: NavGroupId; labelEn: string; labelZh: string; items: ViewId[] }> = [
  { id: 'core', labelEn: 'Collaboration', labelZh: '协同核心', items: ['overview', 'tasks', 'dag', 'rooms'] },
  { id: 'intel', labelEn: 'Graph & Cost', labelZh: '图谱与洞察', items: ['graph', 'analytics'] },
  { id: 'infra', labelEn: 'Infra & Safety', labelZh: '设施与治理', items: ['mcphub', 'skills', 'worktrees', 'system'] },
];

export const VIEW_META: Record<ViewId, { en: string; zh: string; shortcut: string; subEn: string; subZh: string }> = {
  overview: {
    en: 'Inbox & Pulse',
    zh: '总览与收件箱',
    shortcut: '1',
    subEn: 'What needs your sign-off right now and how the team is moving.',
    subZh: '一眼看清哪件事卡住等你拍板、哪个 Agent 在干什么。',
  },
  tasks: {
    en: 'Tasks & Steer',
    zh: '任务与纠偏',
    shortcut: '2',
    subEn: 'Inspect runs, inject mid-flight steering notes, check handoffs, and replay traces.',
    subZh: '查看执行列表、随时中途递纸条纠偏、校验交接契约与回放链路。',
  },
  dag: {
    en: 'DAG Canvas',
    zh: 'DAG 拖拽编排',
    shortcut: '3',
    subEn: 'Interactive workflow graph with typed handoff badges and parallelism checks.',
    subZh: '像 Dify/n8n 一样拖拽缩放流水线，连线实时显示交接契约与耦合诊断。',
  },
  rooms: {
    en: 'Rooms & Board',
    zh: '协作室与白板',
    shortcut: '4',
    subEn: 'Active file ownership claims, inbox promotion, and offline Excalidraw whiteboard.',
    subZh: '多 Agent 文件租约、成果归档与内置离线 Excalidraw 架构白板。',
  },
  graph: {
    en: 'Star Graph & Gates',
    zh: '星图与审批闸门',
    shortcut: '5',
    subEn: 'AntV G6 code topology, Blast Radius ripple, and runtime approval brakes.',
    subZh: 'Obsidian 风格代码依赖星图、影响面扩散高亮与执行刹车闸门。',
  },
  analytics: {
    en: 'Cost & Flow',
    zh: '用量与成本图谱',
    shortcut: '6',
    subEn: 'Token Sankey flow, 30-day activity heatmap, batch budgets, and router calibration.',
    subZh: 'Token 桑基流向、30 天活跃热力图、单批成本熔断与路由胜率分析。',
  },
  mcphub: {
    en: 'MCP Hub',
    zh: 'MCP 治理中心',
    shortcut: '7',
    subEn: 'Schema token cost per server, 30-tool paralysis guard, drift matrix, and JIT lookup.',
    subZh: '看清每个 MCP 吃多少上下文、30 工具红线预警与一键按需同步。',
  },
  skills: {
    en: 'Skills & Rules',
    zh: '技能与规范对齐',
    shortcut: '8',
    subEn: 'Cross-project reusable pointers, rule parity check, and interactive Markmap mindmap.',
    subZh: '跨项目复用经验指引、多客户端规范冲突扫描与可折叠脑图。',
  },
  worktrees: {
    en: 'Worktrees & Merge',
    zh: '分支隔离与合并',
    shortcut: '9',
    subEn: 'Cross-branch semantic collision warnings, isolated test ports, and diff comments.',
    subZh: '提前预警跨分支同核冲突、查看隔离端口占槽、直接抽屉内改 Diff 批注。',
  },
  system: {
    en: 'Toolkit & Ops',
    zh: '记忆、工具与自检',
    shortcut: '0',
    subEn: 'Memory freshness guard, jailed code tools, dogfood health, and SSE audit feed.',
    subZh: '长期记忆防过期巡检、目录受限工程工具、自检探针与实时审计流。',
  },
};

export function tr(lang: Lang, en: string, zh: string): string {
  return lang === 'zh' ? zh : en;
}

export function escapeMarkmapText(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}
