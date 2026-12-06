// CollabHub — Core Bilingual (EN / ZH) i18n Dictionary (zero dependencies)
'use strict';
import { DEMO_FLEET_MESSAGES } from './demo-fleet.js';

/* I18N-TABLE-BEGIN — every CJK literal in this file lives inside this block. */
export const I18N = { en: {}, zh: {} };

// A shared label needs only its English value (for example a product name).
for (const [key, en, zh = en] of [
  ['app.title', 'CollabHub | Host-Native Multi-Agent Mission Control', 'CollabHub | 全端原生常驻多 Agent 指挥舱'],
  ['app.titleDemo', 'CollabHub | Interactive Demo Preview', 'CollabHub | 交互式演示预览'],
  ['app.titleStatic', 'CollabHub | Interactive Demo | GitHub Pages', 'CollabHub | 静态交互式演示 | GitHub Pages'],

  ['lang.glyphZh', '中'],
  ['lang.switch', 'Switch language / 切换语言', '切换语言 / Switch language'],
  ['lang.current', 'Current language: English', '当前语言：简体中文'],
  ['lang.switched', 'Language switched to English.'],
  ['lang.switchedZh', '已切换为简体中文'],

  ['common.cancel', 'Cancel', '取消'],
  ['common.close', 'Close', '关闭'],
  ['common.none', '—'],
  ['common.copy', 'Copy', '复制'],
  ['common.copied', 'Copied', '已复制'],
  ['common.copyFail', 'Copy failed: the browser denied clipboard access.', '复制失败：浏览器未授予剪贴板权限。'],
  ['common.dismiss', 'Dismiss', '关闭提示'],

  ['brand.foot', 'CollabHub'],
  ['brand.deps', '0 npm deps', '0 个 npm 依赖'],
  ['brand.upgrade', 'Local IDE + CLI hub | 57 MCP tools', 'IDE + 终端本地协作 | 57 个工具'],

  ['nav.workspace', 'Workspace', '工作区'],
  ['nav.system', 'System', '系统'],
  ['nav.overview', 'Overview', '总览'],
  ['nav.overviewAlt', '总览', 'Overview'],
  ['nav.tasks', 'Tasks & Kanban', '任务与看板'],
  ['nav.tasksAlt', '任务与看板', 'Tasks & Kanban'],
  ['nav.dag', 'DAG & Playbooks', '编排与流水线'],
  ['nav.dagAlt', '编排与流水线', 'DAG & Playbooks'],
  ['nav.worktrees', 'Worktrees', '分支隔离'],
  ['nav.worktreesAlt', '分支隔离', 'Worktrees'],
  ['nav.toolkit', 'Toolkit & Memory', '工具箱与记忆'],
  ['nav.toolkitAlt', '工具箱与记忆', 'Toolkit & Memory'],
  ['nav.ops', 'System & Doctor', '系统与体检'],
  ['nav.opsAlt', '系统与体检', 'System & Doctor'],

  ['state.online', 'Online', '在线'],
  ['state.idle', 'Idle', '就绪'],
  ['state.dormant', 'Dormant', '休眠'],
  ['state.stale', 'Snapshot stale', '快照过期'],
  ['state.cooldown', '429 cooldown', '429 冷却'],
  ['state.offline', 'Offline', '离线'],
  ['state.unknown', 'Unprobed', '待探测'],
  ['state.created', 'Registered', '已登记'],
  ['state.dispatching', 'Dispatching', '派发中'],
  ['state.dispatched', 'Dispatched', '已派发'],
  ['state.running', 'Running', '执行中'],
  ['state.stalled', 'Stalled', '疑似卡住'],
  ['state.needs_input', 'Needs input', '待确认'],
  ['state.uncertain', 'Uncertain', '待核验'],
  ['state.completed', 'Completed', '已完成'],
  ['state.failed', 'Failed', '失败'],
  ['state.cancelled', 'Cancelled', '已中止'],
  ['state.rerouted', 'Rerouted', '已重路由'],
  ['state.pass', 'Pass', '通过'],
  ['state.warn', 'Warning', '警告'],
  ['state.fail', 'Failing', '异常'],

  ['role.researcher', 'researcher (research)', 'researcher（调研）'],
  ['role.reviewer', 'reviewer (review)', 'reviewer（审查）'],
  ['role.implementer', 'implementer (implementation)', 'implementer（实现）'],
  ['role.tester', 'tester (testing)', 'tester（测试）'],
  ['role.planner', 'planner (planning)', 'planner（规划）'],
  ['role.synthesizer', 'synthesizer (synthesis)', 'synthesizer（汇总）'],

  ['time.justNow', 'just now', '刚刚'],
  ['time.m', '{n}m ago', '{n} 分钟前'],
  ['time.h', '{n}h ago', '{n} 小时前'],
  ['time.d', '{n}d ago', '{n} 天前'],

  ...DEMO_FLEET_MESSAGES,
  ['demo.note1.title', 'v1.2 release checklist', 'v1.2 发版检查清单'],
  ['demo.note1.preview', '- Verify the asset allowlist | Confirm CSP has no unsafe-inline scripts', '- 核对静态资源白名单 | 确认 CSP 无 unsafe-inline 脚本'],
  ['demo.note2.title', 'DAG authoring conventions', 'DAG 编写约定'],
  ['demo.note2.preview', 'Keep steps idempotent; declare depends_on explicitly.', '步骤保持幂等；显式声明 depends_on。'],
  ['demo.recipe.review', 'Independent code review', '独立代码审查'],
  ['demo.recipe.research', 'Research & summarize', '调研并总结'],
  ['demo.recipe.reviewPrompt', 'Review the staged diff independently. List concrete defects with file/line references and severity. Do not restate the diff.', '独立审查暂存区 diff，列出具体缺陷（文件/行号/严重度），不要复述 diff。'],
  ['demo.recipe.researchPrompt', 'Research the requested topic. Return a concise brief with sources, trade-offs, and a recommended next action.', '调研指定主题，输出带来源、权衡与下一步建议的简明结论。'],
  ['demo.commit1', 'feat: add worktree verify gate', 'feat: 增加 worktree 验收闸门'],
  ['demo.commit2', 'test: cover asset allowlist traversal', 'test: 覆盖静态资源白名单穿越'],
  ['demo.commit3', 'docs: annotate the demo fixture', 'docs: 为演示样本补充注释'],
  ['demo.worktreeMissing', 'Worktree not found.', 'Worktree 不存在。'],
]) {
  I18N.en[key] = en;
  I18N.zh[key] = zh;
}
/* I18N-TABLE-END */

if (typeof window !== 'undefined') window.COLLAB_I18N = I18N;
