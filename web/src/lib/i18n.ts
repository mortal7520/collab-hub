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

export const tr = (lang: Lang, en: string, zh: string): string => (lang === 'zh' ? zh : en);

const STATE_LABELS: Record<string, [string, string]> = {
  running: ['Working', '正在处理'], working: ['Working', '正在处理'], dispatched: ['Queued', '已派发'],
  dispatching: ['Starting', '派发中'], created: ['Queued', '排队中'], completed: ['Done', '已完成'],
  done: ['Done', '已完成'], failed: ['Failed', '执行失败'], needs_input: ['Needs You', '等你确认'],
  needs_you: ['Needs You', '等你确认'], approval: ['Approval', '待你批准'], stalled: ['Stalled', '已停滞'],
  uncertain: ['Uncertain', '状态待核'], blocked: ['Blocked', '受阻'], idle: ['Idle', '空闲待命'],
  dormant: ['Dormant', '休眠待命'], offline: ['Offline', '离线'], cancelled: ['Cancelled', '已终止'],
  rerouted: ['Rerouted', '已改派'], pending: ['Pending', '待处理'], acknowledged: ['Seen', '已读收到'],
  applied: ['Applied', '已生效'], valid: ['Valid', '校验通过'], rejected: ['Rejected', '未通过'],
  passed: ['Passed', '已通过'], pass: ['Passed', '已通过'], unknown: ['Unknown', '未知'],
  unconfigured: ['Not Configured', '未配置'], healthy: ['Healthy', '健康'], online: ['Online', '在线'],
  open: ['Open', '待处理'], resolved: ['Resolved', '已解决'], active: ['Active', '活跃'],
  paused: ['Paused', '已暂停'], ready: ['Ready', '就绪'], sent: ['Sent', '已发送'],
  verified: ['Verified', '已验真'], locked: ['Locked', '已锁定'], closed: ['Enforced', '强制拦截'],
  error: ['Error', '异常'], clean: ['Clean', '干净'], conflict: ['Conflict', '冲突'],
};

const KIND_LABELS: Record<string, [string, string]> = {
  approval: ['Approval needed', '合并或高风险操作审批'],
  needs_input: ['Manual action needed', '需要人工登录或确认'],
  rejected_handoff: ['Handoff check failed', '交接结果未通过检查'],
  budget_paused: ['Paused at cost cap', '费用或步数触达上限已暂停'],
  worktree_collision: ['Related file conflict', '多个助手改到关联模块'],
  cooldown_ready: ['Cooldown reset ready', '额度冷却已结束，可重试'],
  failed_task: ['Run failed', '任务执行异常'],
  stalled_task: ['Run stalled', '任务长时间无响应'],
  completed_task: ['Completed recently', '近期完成'],
};

const pickPair = (map: Record<string, [string, string]>, lang: Lang, key: string) => {
  const pair = map[String(key || '').toLowerCase()];
  return pair ? (lang === 'zh' ? pair[1] : pair[0]) : key;
};

export const formatStateLabel = (lang: Lang, state: string): string => pickPair(STATE_LABELS, lang, state);
export const formatKindLabel = (lang: Lang, kind: string): string => pickPair(KIND_LABELS, lang, kind);

export function formatRelativeTime(lang: Lang, isoOrMs: string | number): string {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Math.max(0, Date.now() - (Date.parse(String(isoOrMs || '')) || Date.now()));
  const min = Math.round(ms / 60000);
  if (min < 1) return tr(lang, 'just now', '刚刚');
  if (min < 60) return tr(lang, `${min}m ago`, `${min} 分钟前`);
  const hr = Math.round(min / 60);
  if (hr < 24) return tr(lang, `${hr}h ago`, `${hr} 小时前`);
  return tr(lang, `${Math.round(hr / 24)}d ago`, `${Math.round(hr / 24)} 天前`);
}

export const escapeMarkmapText = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/[\r\n]+/g, ' ')
    .trim();
