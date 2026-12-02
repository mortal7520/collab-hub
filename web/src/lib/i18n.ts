export type Lang = 'en' | 'zh';

export type ViewId = 'today' | 'tasks' | 'code' | 'govern' | 'studio';

export const VIEW_ORDER: ViewId[] = ['today', 'tasks', 'code', 'govern', 'studio'];

export const VIEW_META: Record<ViewId, { en: string; zh: string; shortcut: string }> = {
  today: { en: 'Workbench', zh: '工程工作台', shortcut: '1' },
  tasks: { en: 'Tasks', zh: '任务与流程', shortcut: '2' },
  code: { en: 'Code', zh: '代码与分支', shortcut: '3' },
  govern: { en: 'AI Govern', zh: 'AI 管理学', shortcut: '4' },
  studio: { en: 'Studio', zh: '用量与设置', shortcut: '5' },
};

export function tr(lang: Lang, en: string, zh: string): string {
  return lang === 'zh' ? zh : en;
}

export function formatStateLabel(lang: Lang, state: string): string {
  const s = String(state || '').toLowerCase();
  const zhMap: Record<string, string> = {
    running: '正在处理',
    dispatched: '已派发',
    dispatching: '派发中',
    working: '正在处理',
    created: '排队中',
    completed: '已完成',
    done: '已完成',
    failed: '执行失败',
    needs_input: '等你确认',
    needs_you: '等你确认',
    approval: '待你批准',
    stalled: '已停滞',
    uncertain: '状态待核',
    blocked: '受阻',
    idle: '空闲待命',
    dormant: '休眠待命',
    offline: '离线',
    cancelled: '已终止',
    rerouted: '已改派',
    pending: '待处理',
    acknowledged: '已读收到',
    applied: '已生效',
    valid: '校验通过',
    rejected: '未通过',
    passed: '已通过',
    pass: '已通过',
    unknown: '未知',
    unconfigured: '未配置',
    healthy: '健康',
    online: '在线',
    open: '待处理',
    resolved: '已解决',
    active: '活跃',
    paused: '已暂停',
    ready: '就绪',
    sent: '已发送',
    verified: '已验真',
    locked: '已锁定',
    closed: '强制拦截',
    error: '异常',
    clean: '干净',
    conflict: '冲突',
  };
  const enMap: Record<string, string> = {
    running: 'Working',
    dispatched: 'Queued',
    dispatching: 'Starting',
    working: 'Working',
    created: 'Queued',
    completed: 'Done',
    done: 'Done',
    failed: 'Failed',
    needs_input: 'Needs You',
    needs_you: 'Needs You',
    approval: 'Approval',
    stalled: 'Stalled',
    uncertain: 'Uncertain',
    blocked: 'Blocked',
    idle: 'Idle',
    dormant: 'Dormant',
    offline: 'Offline',
    cancelled: 'Cancelled',
    rerouted: 'Rerouted',
    pending: 'Pending',
    acknowledged: 'Seen',
    applied: 'Applied',
    valid: 'Valid',
    rejected: 'Rejected',
    passed: 'Passed',
    pass: 'Passed',
    unknown: 'Unknown',
    unconfigured: 'Not Configured',
    healthy: 'Healthy',
    online: 'Online',
    open: 'Open',
    resolved: 'Resolved',
    active: 'Active',
    paused: 'Paused',
    ready: 'Ready',
    sent: 'Sent',
    verified: 'Verified',
    locked: 'Locked',
    closed: 'Enforced',
    error: 'Error',
    clean: 'Clean',
    conflict: 'Conflict',
  };
  return (lang === 'zh' ? zhMap[s] : enMap[s]) || state;
}

export function formatKindLabel(lang: Lang, kind: string): string {
  const k = String(kind || '').toLowerCase();
  const zhMap: Record<string, string> = {
    approval: '合并或高风险操作审批',
    needs_input: '需要人工登录或确认',
    rejected_handoff: '交接结果未通过检查',
    budget_paused: '费用或步数触达上限已暂停',
    worktree_collision: '多个助手改到关联模块',
    cooldown_ready: '额度冷却已结束，可重试',
    failed_task: '任务执行异常',
    stalled_task: '任务长时间无响应',
    completed_task: '近期完成',
  };
  const enMap: Record<string, string> = {
    approval: 'Approval needed',
    needs_input: 'Manual action needed',
    rejected_handoff: 'Handoff check failed',
    budget_paused: 'Paused at cost cap',
    worktree_collision: 'Related file conflict',
    cooldown_ready: 'Cooldown reset ready',
    failed_task: 'Run failed',
    stalled_task: 'Run stalled',
    completed_task: 'Completed recently',
  };
  return (lang === 'zh' ? zhMap[k] : enMap[k]) || kind;
}

export function formatRelativeTime(lang: Lang, isoOrMs: string | number): string {
  const ms = typeof isoOrMs === 'number'
    ? isoOrMs
    : Math.max(0, Date.now() - (Date.parse(String(isoOrMs || '')) || Date.now()));
  const min = Math.round(ms / 60000);
  if (min < 1) return tr(lang, 'just now', '刚刚');
  if (min < 60) return tr(lang, `${min}m ago`, `${min} 分钟前`);
  const hr = Math.round(min / 60);
  if (hr < 24) return tr(lang, `${hr}h ago`, `${hr} 小时前`);
  const d = Math.round(hr / 24);
  return tr(lang, `${d}d ago`, `${d} 天前`);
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
