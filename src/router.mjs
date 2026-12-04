/**
 * CollabHub v3.0 — Capability & Model-Strength Intelligent Task Router (Zero Dependencies)
 *
 * Adapts proven open-source LLM routing concepts:
 * - lm-sys/RouteLLM: complexity & preference-aware stratification (avoid overpaying or
 *   under-powering flagship vs fast/local tasks).
 * - BerriAI/litellm Router: capability profiles merged with live cooldown, error-rate,
 *   latency, and budget guardrails.
 *
 * Strictly deterministic & explainable — always emits transparent `routing_reasons[]`.
 */

import { createHash } from 'node:crypto';

export const TASK_CATEGORIES = Object.freeze([
  'coding',
  'security_audit',
  'architecture',
  'frontend_ui',
  'copywriting',
  'long_context',
  'linux_ops',
  'debugging',
  'research',
  'fast_cheap',
]);

export const ROUTING_STRATEGIES = new Set(['balanced', 'quality', 'cost', 'speed']);

export const SPECIALTY_LANES = Object.freeze({
  backend_core: Object.freeze({
    preferred_members: Object.freeze(['codex']),
    categories: Object.freeze(['coding', 'security_audit', 'debugging', 'architecture']),
    sub_lanes: Object.freeze({
      concurrency_tx: Object.freeze({ owner: 'codex', summary: 'Concurrency control, SQLite WAL/transactions, locks, and race-free state transitions.' }),
      security_invariants: Object.freeze({ owner: 'codex', summary: 'Security boundaries, SSRF/CSRF/XSS, authz, secret containment, and protocol invariants.' }),
      core_api_db: Object.freeze({ owner: 'codex', summary: 'Backend APIs, database schema/queries, deep debugging, and architecture rigor.' }),
    }),
    summary: 'Backend kernel, concurrency, transactions, database correctness, and security invariants.',
  }),
  aesthetics_ui: Object.freeze({
    preferred_members: Object.freeze(['claude']),
    categories: Object.freeze(['frontend_ui']),
    sub_lanes: Object.freeze({
      visual_design: Object.freeze({ owner: 'claude', summary: 'Visual aesthetics, typography, color contrast, CSS craft, and layout hierarchy.' }),
      interaction_motion: Object.freeze({ owner: 'claude', summary: 'Interactive UX flows, micro-interactions, canvas/motion polish, and accessibility.' }),
    }),
    summary: 'Visual aesthetics, UI typography, dark/light contrast, motion, and UX craft.',
  }),
  copywriting_docs: Object.freeze({
    preferred_members: Object.freeze(['agy']),
    categories: Object.freeze(['copywriting', 'long_context']),
    sub_lanes: Object.freeze({
      bilingual_copy: Object.freeze({ owner: 'agy', summary: 'Bilingual EN/ZH copywriting, UI microcopy, and product messaging clarity.' }),
      docs_narrative: Object.freeze({ owner: 'agy', summary: 'README, changelogs, release notes, and architectural narrative.' }),
      prompt_polish: Object.freeze({ owner: 'agy', summary: 'Prompt wording, skill specs, and structured agent instructions.' }),
    }),
    summary: 'Bilingual EN/ZH copywriting, product narrative, README/docs, and prompt wording polish.',
  }),
  grunt_ops: Object.freeze({
    preferred_members: Object.freeze(['dsh', 'agy-hy']),
    categories: Object.freeze(['linux_ops', 'fast_cheap']),
    sub_lanes: Object.freeze({
      cli_test_runner: Object.freeze({ owner: 'dsh', summary: 'WSL/Linux ops, regression suites, CLI/CI checks, and git/worktree build chores.' }),
      light_code_chores: Object.freeze({ owner: 'agy-hy', summary: 'Repetitive mechanical edits, boilerplate scaffolding, symbol scans, and log triage.' }),
    }),
    summary: 'Engineering grunt work: WSL/CLI ops & test suites (DSH), plus rapid light code/log chores (AGY-hy).',
  }),
  research_critique: Object.freeze({
    preferred_members: Object.freeze(['muse', 'agy-hy']),
    categories: Object.freeze(['research']),
    sub_lanes: Object.freeze({
      external_survey: Object.freeze({ owner: 'muse', summary: 'External project benchmarking, OSS comparisons, and structured protocol critiques.' }),
      synthesis_triage: Object.freeze({ owner: 'muse', summary: 'Information inventory, thread/issue digestion, and cross-doc reconciliation.' }),
    }),
    summary: 'Independent external research, OSS comparison, structured triage, and protocol critique.',
  }),
});

export const TASK_SUB_LANES = Object.freeze(
  Object.fromEntries(
    Object.entries(SPECIALTY_LANES).flatMap(([lane, spec]) =>
      Object.entries(spec.sub_lanes).map(([subLane, info]) => [
        subLane,
        Object.freeze({ lane, owner: info.owner, summary: info.summary }),
      ]),
    ),
  ),
);

const ROLE_TO_CATEGORY = Object.freeze({
  implementer: 'coding',
  reviewer: 'security_audit',
  planner: 'architecture',
  tester: 'debugging',
  researcher: 'research',
  synthesizer: 'copywriting',
  coordinator: 'architecture',
});

const CATEGORY_SIGNALS = [
  { category: 'security_audit', re: /\b(security|audit|ssrf|csrf|xss|sqli|authz?|oauth|hmac|cve|vulnerab|penetration|threat|secret|red[- ]?team)\b|安全|审计|漏洞|权限|越权|红队/i },
  { category: 'copywriting', re: /\b(readme|copywriting|launch|announcement|marketing|positioning|blog|tweet|post|docs|release[- ]?notes|showcase)\b|文案|推广|宣发|文档|双语|简介|卖点|博客/i },
  { category: 'frontend_ui', re: /\b(ui|ux|css|html|svg|canvas|dashboard|cockpit|layout|responsive|accessibility|a11y|dark[- ]?mode|animation|webview|aesthetics|visual|polish|component)\b|界面|前端|交互|样式|视图|排版|常驻|动效|审美|视觉|配色|组件/i },
  { category: 'linux_ops', re: /\b(linux|wsl|ubuntu|debian|docker|systemd|bash|posix|nginx|container|ci|github[- ]?actions|makefile)\b|部署|容器|脚本/i },
  { category: 'fast_cheap', re: /\b(grunt|boilerplate|bulk|scaffold|chores)\b|杂活|累活|批量|搬砖|脚手架|清理/i },
  { category: 'coding', re: /\b(backend|concurrency|transaction|kernel|database)\b|后端|并发|事务|接口内核/i },
  { category: 'architecture', re: /\b(architecture|design|rfc|schema|migration|protocol|refactor|roadmap|plan|system[- ]?design|tradeoff)\b|架构|规划|方案|协议|重构|迁移/i },
  { category: 'long_context', re: /\b(whole[- ]?repo|monorepo|entire[- ]?codebase|multi[- ]?file|100k|200k|1m|book|full[- ]?transcript)\b|全库|全局|长上下文|跨文件|全文/i },
  { category: 'debugging', re: /\b(bug|fix|crash|trace|stack|flaky|regression|failing[- ]?test|unit[- ]?test|diagnose|debug)\b|修复|报错|调试|排障|单测|回归|异常/i },
  { category: 'coding', re: /\b(implement|build|feature|endpoint|api|module|class|function|cli|sdk|typescript|javascript|python|rust)\b|开发|实现|编写|接口|功能|代码/i },
  { category: 'fast_cheap', re: /\b(quick|simple|typo|format|lint|rename|short|trivial|summarize[- ]?log|local[- ]?model)\b|简单|快速|错别字|格式化|摘要|本地模型/i },
  { category: 'research', re: /\b(research|compare|survey|explore|benchmark|find|lookup|inventory|summarize)\b|调研|对比|检索|整理|汇总|探索/i },
];

const MODEL_FAMILY_PRESETS = [
  {
    match: /haiku/i,
    family: 'claude-fast',
    tier: 'fast',
    cost_tier: 'low',
    strengths: { coding: 78, security_audit: 70, architecture: 72, frontend_ui: 78, copywriting: 82, long_context: 74, linux_ops: 74, debugging: 76, research: 84, fast_cheap: 96 },
  },
  {
    match: /\bhy\b|agy[-_ ]?hy|subagent|flash|mini|nano|instant/i,
    family: 'agy-hy-fast-worker',
    tier: 'fast',
    cost_tier: 'low',
    strengths: { coding: 83, security_audit: 65, architecture: 68, frontend_ui: 75, copywriting: 76, long_context: 80, linux_ops: 86, debugging: 84, research: 84, fast_cheap: 98 },
  },
  {
    match: /ollama|lmstudio|vllm|qwen|llama|mistral|gemma|local/i,
    family: 'local-open-weights',
    tier: 'local',
    cost_tier: 'free',
    strengths: { coding: 76, security_audit: 68, architecture: 70, frontend_ui: 72, copywriting: 68, long_context: 64, linux_ops: 74, debugging: 74, research: 78, fast_cheap: 99 },
  },
  {
    match: /deepseek.*r1|reasoner/i,
    family: 'deepseek-reasoner',
    tier: 'balanced',
    cost_tier: 'low',
    strengths: { coding: 89, security_audit: 88, architecture: 91, frontend_ui: 78, copywriting: 74, long_context: 82, linux_ops: 84, debugging: 91, research: 86, fast_cheap: 90 },
  },
  {
    match: /opus|claude[-_ ]?4|sonnet/i,
    family: 'claude-flagship',
    tier: 'flagship',
    cost_tier: 'high',
    strengths: { coding: 93, security_audit: 90, architecture: 94, frontend_ui: 99, copywriting: 88, long_context: 92, linux_ops: 85, debugging: 90, research: 90, fast_cheap: 58 },
  },
  {
    match: /codex|gpt-?5|o3\b|o4\b/i,
    family: 'openai-codex-flagship',
    tier: 'flagship',
    cost_tier: 'high',
    strengths: { coding: 99, security_audit: 99, architecture: 95, frontend_ui: 82, copywriting: 76, long_context: 88, linux_ops: 90, debugging: 98, research: 88, fast_cheap: 55 },
  },
  {
    match: /gemini.*(pro|3|2\.5)|antigravity|\bagy\b/i,
    family: 'gemini-agy-flagship',
    tier: 'flagship',
    cost_tier: 'medium',
    strengths: { coding: 91, security_audit: 88, architecture: 94, frontend_ui: 86, copywriting: 99, long_context: 98, linux_ops: 86, debugging: 89, research: 93, fast_cheap: 72 },
  },
];

const BUILTIN_DEFAULTS = {
  codex: MODEL_FAMILY_PRESETS.find(({ family }) => family === 'openai-codex-flagship'),
  claude: MODEL_FAMILY_PRESETS.find(({ family }) => family === 'claude-flagship'),
  agy: MODEL_FAMILY_PRESETS.find(({ family }) => family === 'gemini-agy-flagship'),
  dsh: { family: 'wsl-dsh-runtime', tier: 'balanced', cost_tier: 'medium', strengths: { coding: 91, security_audit: 87, architecture: 84, frontend_ui: 74, copywriting: 70, long_context: 84, linux_ops: 99, debugging: 93, research: 84, fast_cheap: 90 } },
  muse: { family: 'cloud-muse-research', tier: 'fast', cost_tier: 'low', strengths: { coding: 45, security_audit: 72, architecture: 74, frontend_ui: 50, copywriting: 60, long_context: 86, linux_ops: 40, debugging: 50, research: 96, fast_cheap: 84 } },
};

export function classifyTaskIntent(rawInput = {}) {
  const {
    prompt = '',
    title = '',
    role = 'researcher',
    taskCategory = null,
    complexity = null,
  } = typeof rawInput === 'string' ? { prompt: rawInput } : (rawInput || {});
  const combined = `${title || ''} ${prompt || ''}`.trim();
  const signals = [];
  const weightMap = new Map();

  let category = TASK_CATEGORIES.includes(taskCategory) ? taskCategory : null;
  if (!category && combined) {
    CATEGORY_SIGNALS.forEach((rule, idx) => {
      const globalRe = new RegExp(rule.re.source, 'gi');
      const uniqMatches = new Set(Array.from(combined.matchAll(globalRe), (m) => m[0].toLowerCase()));
      if (uniqMatches.size > 0) {
        const prev = weightMap.get(rule.category) || { score: 0, firstIdx: idx };
        weightMap.set(rule.category, {
          score: prev.score + uniqMatches.size,
          firstIdx: Math.min(prev.firstIdx, idx),
        });
      }
    });
    const ranked = [...weightMap.entries()]
      .sort((a, b) => b[1].score - a[1].score || a[1].firstIdx - b[1].firstIdx);
    if (ranked.length > 0) {
      category = ranked[0][0];
      signals.push(`matched:${category}`);
    }
  }
  if (!category) {
    category = ROLE_TO_CATEGORY[role] || 'research';
    signals.push(`role_default:${role}->${category}`);
  }
  const secondaryCategories = [...weightMap.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[1].firstIdx - b[1].firstIdx)
    .map(([cat]) => cat)
    .filter((cat) => cat !== category);
  if (secondaryCategories.length > 0) {
    signals.push(`secondary:${secondaryCategories.join(',')}`);
  }

  let level = ['low', 'medium', 'high'].includes(complexity) ? complexity : null;
  if (!level) {
    if (
      combined.length > 600
      || /architecture|security|audit|refactor|migrate|multi-agent|orchestrate|release|v3|旗舰|架构|审计|全面/i.test(combined)
      || ['security_audit', 'architecture', 'long_context'].includes(category)
    ) {
      level = 'high';
    } else if (
      (combined.length > 0 && combined.length < 110 && /quick|simple|typo|lint|status|summarize|ping|简单|快速/i.test(combined))
      || category === 'fast_cheap'
    ) {
      level = 'low';
    } else {
      level = 'medium';
    }
  }

  const intentObj = { category, complexity: level, signals };
  Object.defineProperty(intentObj, 'secondary_categories', {
    value: secondaryCategories,
    enumerable: secondaryCategories.length > 0,
    configurable: true,
  });
  return intentObj;
}

const CATEGORY_TO_LANE = Object.freeze({
  coding: 'backend_core',
  security_audit: 'backend_core',
  debugging: 'backend_core',
  architecture: 'backend_core',
  frontend_ui: 'aesthetics_ui',
  copywriting: 'copywriting_docs',
  long_context: 'copywriting_docs',
  linux_ops: 'grunt_ops',
  fast_cheap: 'grunt_ops',
  research: 'research_critique',
});

const SUB_LANE_RULES = [
  { lane: 'backend_core', subLane: 'concurrency_tx', re: /\b(concurren|lock|mutex|transaction|sqlite|wal|deadlock|race|toctou|atomicity)\b|并发|锁|事务|竞态|原子性/i },
  { lane: 'backend_core', subLane: 'security_invariants', re: /\b(security|audit|ssrf|csrf|xss|sqli|authz?|hmac|secret|path|boundary|sandbox|invariant)\b|安全|审计|越权|脱敏|沙箱|不变量/i },
  { lane: 'aesthetics_ui', subLane: 'interaction_motion', re: /\b(animation|motion|transition|canvas|a11y|accessibility|keyboard|hover|focus|interaction|drawer)\b|交互|动效|动画|无障碍|体验/i },
  { lane: 'aesthetics_ui', subLane: 'visual_design', re: /\b(ui|css|color|contrast|theme|palette|typography|layout|visual|aesthetic|polish|chip|badge)\b|审美|视觉|配色|排版|样式|界面|美观/i },
  { lane: 'copywriting_docs', subLane: 'prompt_polish', re: /\b(prompt|system[- ]?prompt|skill|rubric|brief|instruction)\b|提示词|指令|话术/i },
  { lane: 'copywriting_docs', subLane: 'docs_narrative', re: /\b(readme|changelog|release[- ]?notes|docs|documentation|guide|overview)\b|文档|说明|变更|发布说明/i },
  { lane: 'copywriting_docs', subLane: 'bilingual_copy', re: /\b(copywriting|bilingual|i18n|translation|microcopy|slogan|showcase)\b|文案|双语|翻译|宣传|润色|产品表达/i },
  { lane: 'grunt_ops', subLane: 'light_code_chores', re: /\b(boilerplate|scaffold|typo|lint|format|rename|bulk|scan|grep|triage|log[- ]?clean|hydrogen|flash)\b|样板|脚手架|批量|扫描|错别字|清洗|杂活|hydrogen/i },
  { lane: 'grunt_ops', subLane: 'cli_test_runner', re: /\b(linux|wsl|ubuntu|bash|docker|ci|test[- ]?suite|regression|node --test|worktree|build|cli)\b|回归|测试|终端|部署|构建|运维/i },
  { lane: 'research_critique', subLane: 'external_survey', re: /\b(benchmark|compare|github|upstream|alternative|survey|competitor)\b|对比|调研|开源|竞品|外部/i },
  { lane: 'research_critique', subLane: 'synthesis_triage', re: /\b(inventory|digest|summarize|reconcile|curate|triage|minutes)\b|整理|汇总|复盘|清单|归档/i },
];

export function resolveTaskLane({
  prompt = '',
  title = '',
  role = 'researcher',
  taskCategory = null,
  complexity = null,
} = {}) {
  const classification = classifyTaskIntent({ prompt, title, role, taskCategory, complexity });
  const lane = CATEGORY_TO_LANE[classification.category] || 'research_critique';
  const spec = SPECIALTY_LANES[lane];
  const combined = `${title || ''} ${prompt || ''}`.trim();

  let subLane = Object.keys(spec.sub_lanes)[0];
  if (combined) {
    const hit = SUB_LANE_RULES.find((r) => r.lane === lane && r.re.test(combined));
    if (hit) subLane = hit.subLane;
  } else if (classification.category === 'security_audit') {
    subLane = 'security_invariants';
  } else if (classification.category === 'fast_cheap') {
    subLane = 'light_code_chores';
  } else if (classification.category === 'long_context') {
    subLane = 'docs_narrative';
  }
  const subMeta = spec.sub_lanes[subLane];
  return {
    lane,
    sub_lane: subLane,
    preferred_members: spec.preferred_members,
    sub_lane_owner: subMeta?.owner || spec.preferred_members[0],
    summary: subMeta?.summary || spec.summary,
    classification,
  };
}

export function getAgentCapabilityProfile(member, { modelHint = null } = {}) {
  const m = member || {};
  const id = String(m.member || m.agent_id || m.id || '').toLowerCase();
  const cfg = (m.config && typeof m.config === 'object') ? m.config : {};
  const modelText = [modelHint, cfg.model, m.name, id].filter(Boolean).join(' ');

  let base = {
    family: 'custom-agent',
    tier: 'balanced',
    cost_tier: 'medium',
    strengths: { coding: 78, security_audit: 72, architecture: 74, frontend_ui: 74, copywriting: 72, long_context: 72, linux_ops: 74, debugging: 76, research: 78, fast_cheap: 76 },
  };

  if (Object.hasOwn(BUILTIN_DEFAULTS, id)) {
    base = BUILTIN_DEFAULTS[id];
  } else {
    const preset = MODEL_FAMILY_PRESETS.find((p) => p.match.test(modelText));
    if (preset) base = preset;
    else if (/cursor|windsurf|cline|roo|opencode|vscode|kiro/i.test(id)) {
      base = {
        family: 'ide-coding-agent',
        tier: 'balanced',
        cost_tier: 'medium',
        strengths: { coding: 91, security_audit: 82, architecture: 84, frontend_ui: 89, copywriting: 76, long_context: 82, linux_ops: 80, debugging: 88, research: 82, fast_cheap: 70 },
      };
    }
  }

  const mergedStrengths = { ...base.strengths };
  if (cfg.strengths && typeof cfg.strengths === 'object') {
    for (const k of TASK_CATEGORIES) {
      const v = Number(cfg.strengths[k]);
      if (Number.isFinite(v)) mergedStrengths[k] = Math.max(0, Math.min(100, Math.round(v)));
    }
  }

  const tier = ['flagship', 'balanced', 'fast', 'local'].includes(cfg.tier) ? cfg.tier : base.tier;
  const costTier = ['free', 'low', 'medium', 'high'].includes(cfg.cost_tier) ? cfg.cost_tier : base.cost_tier;

  const topStrengths = Object.entries(mergedStrengths)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, v]) => ({ category: k, score: v }));

  return {
    model_family: base.family,
    tier,
    cost_tier: costTier,
    strengths: mergedStrengths,
    top_strengths: topStrengths,
  };
}

export function scoreAgentForTask(member, {
  category = 'research',
  complexity = 'medium',
  strategy = 'balanced',
  modelHint = null,
  calibrationDelta = 0,
} = {}) {
  const safeStrat = ROUTING_STRATEGIES.has(strategy) ? strategy : 'balanced';
  const profile = getAgentCapabilityProfile(member, { modelHint });
  const catScore = profile.strengths[category] ?? 70;
  const reasons = [`${category}=${catScore}/100 (${profile.model_family}, ${profile.tier})`];

  // Baseline capability contribution centered around 75 -> [-18..+22]
  let delta = Math.round((catScore - 75) * 0.85);

  if (complexity === 'high') {
    if (profile.tier === 'flagship') {
      delta += 8;
      reasons.push('flagship_boost_for_high_complexity(+8)');
    } else if (profile.tier === 'local' || profile.tier === 'fast') {
      delta -= 10;
      reasons.push(`${profile.tier}_downgraded_for_high_complexity(-10)`);
    }
  } else if (complexity === 'low') {
    if (profile.tier === 'local' || profile.tier === 'fast') {
      delta += 10;
      reasons.push(`${profile.tier}_efficiency_boost_for_low_complexity(+10)`);
    }
  }

  if (safeStrat === 'quality') {
    delta += Math.round((catScore - 70) * 0.45);
    if (profile.tier === 'flagship') delta += 6;
    reasons.push('strategy=quality');
  } else if (safeStrat === 'cost') {
    const costBonus = { free: 24, low: 14, medium: 0, high: -12 }[profile.cost_tier] ?? 0;
    delta += costBonus;
    reasons.push(`strategy=cost(${profile.cost_tier}:${costBonus >= 0 ? '+' : ''}${costBonus})`);
  } else if (safeStrat === 'speed') {
    const speedBonus = { fast: 16, local: 12, balanced: 4, flagship: -4 }[profile.tier] ?? 0;
    delta += speedBonus;
    reasons.push(`strategy=speed(${profile.tier}:${speedBonus >= 0 ? '+' : ''}${speedBonus})`);
  }

  const calDelta = Math.max(-12, Math.min(12, Math.round(Number(calibrationDelta) || 0)));
  if (calDelta !== 0) {
    delta += calDelta;
    reasons.push(`empirical_calibration(${calDelta > 0 ? '+' : ''}${calDelta})`);
  }

  delta = Math.max(-30, Math.min(60, delta));
  return {
    delta,
    capability_score: catScore,
    tier: profile.tier,
    cost_tier: profile.cost_tier,
    model_family: profile.model_family,
    top_strengths: profile.top_strengths,
    reasons,
  };
}

export function buildFirstPrinciplesBrief({
  goal = '', role = 'implementer', category = 'coding', adversarialAgainst = null,
} = {}) {
  const scope = String(role).slice(0, 30) + '/' + String(category).slice(0, 30);
  const subject = adversarialAgainst ? ` (${String(adversarialAgainst).slice(0, 48)})` : '';
  const review = role === 'reviewer' || adversarialAgainst
    ? ` Falsify the author's assumptions${subject} about TOCTOU, partial failure, path and secret containment, and state drift. Use defensive code review and stubbed checks.`
    : '';
  const contract = `First-Principles & Adversarial Execution Contract [${scope}]. Reduce assumptions to essential data and state invariants. State what evidence would disprove each invariant and how to check it.${review}`;
  const objective = String(goal).replace(/\s+/g, ' ').trim();
  const available = 499 - contract.length - ' Goal: '.length;
  return objective && available > 0 ? `${contract} Goal: ${objective.slice(0, available)}` : contract;
}

export function selectAdversarialReviewer(candidates = [], { authorMember, authorFamily = null } = {}) {
  let reviewer = null;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    if (!candidate?.member || candidate.member === authorMember) continue;
    const bonus = authorFamily && candidate.model_family !== authorFamily ? 12 : 0;
    const score = (Number(candidate.score) || 0) + bonus;
    if (!reviewer || score > bestScore) {
      reviewer = candidate;
      bestScore = score;
    }
  }
  return reviewer;
}

export function decomposeFirstPrinciplesSquad(members = [], { goal = '', calibrationMap = null } = {}) {
  const eligible = members
    .filter((m) => m && ['online', 'idle'].includes(m.state) && m.enabled !== false && !m.in_cooldown)
    .map((m) => ({ ...m, member: m.member || m.agent_id || m.id }))
    .filter((m) => m.member);
  const intent = classifyTaskIntent({ prompt: goal, role: 'implementer' });

  return Object.entries(SPECIALTY_LANES).map(([lane, { preferred_members, categories, summary }]) => {
    const category = categories.includes(intent.category) ? intent.category : categories[0];
    const candidates = eligible.map((member) => {
      const key = `${member.member}::${category}`;
      const calibration = calibrationMap instanceof Map ? calibrationMap.get(key) : calibrationMap?.[key];
      const { delta, model_family } = scoreAgentForTask(member, {
        category,
        complexity: category === intent.category ? intent.complexity : 'medium',
        calibrationDelta: calibration?.delta ?? calibration,
      });
      const preference = preferred_members.includes(member.member) ? 16 : 0;
      const availability = member.state === 'online' ? 5 : 0;
      return { member: member.member, model_family, score: delta + preference + availability };
    }).sort((a, b) => b.score - a.score || a.member.localeCompare(b.member));
    const primary = candidates[0];
    const reviewer = selectAdversarialReviewer(candidates, {
      authorMember: primary?.member,
      authorFamily: primary?.model_family,
    });
    const role = category === 'security_audit' ? 'reviewer'
      : lane === 'grunt_ops' ? 'tester'
        : lane === 'copywriting_docs' ? 'synthesizer'
          : lane === 'research_critique' ? 'researcher' : 'implementer';
    const subagentHint = lane === 'grunt_ops'
      ? 'agy-hy (flash subagent) + dsh'
      : (lane === 'research_critique' ? 'muse + agy-hy (flash subagent)' : null);
    return {
      lane,
      category,
      summary,
      sub_lanes: Object.keys(SPECIALTY_LANES[lane].sub_lanes),
      primary_member: primary?.member ?? null,
      adversarial_reviewer: reviewer?.member ?? null,
      subagent_worker_hint: subagentHint,
      first_principles_brief: buildFirstPrinciplesBrief({ goal, role, category }),
    };
  });
}

export function buildCapabilityMatrix(members = [], liveUsage = null) {
  const usageMap = new Map((liveUsage?.agents || []).map((a) => [String(a.agent_id).toLowerCase(), a]));
  return members.map((m) => {
    const id = String(m.member || m.agent_id || m.id || '').toLowerCase();
    const u = usageMap.get(id) || null;
    const prof = getAgentCapabilityProfile(m, { modelHint: u?.last_model || null });
    return {
      member: m.member || m.agent_id,
      name: m.name || m.member,
      state: m.state || 'unknown',
      driver: m.driver,
      model_hint: u?.last_model || m.config?.model || prof.model_family,
      ...prof,
    };
  });
}

const LANE_ROLE_DEFAULT = Object.freeze({
  backend_core: 'implementer',
  aesthetics_ui: 'implementer',
  copywriting_docs: 'synthesizer',
  grunt_ops: 'tester',
  research_critique: 'researcher',
});

const SUB_LANE_ROLE_OVERRIDE = Object.freeze({
  security_invariants: 'reviewer',
});

const LANE_FILE_SCOPE_HINTS = Object.freeze({
  backend_core: Object.freeze(['src/**', 'test/**']),
  aesthetics_ui: Object.freeze(['public/*.css', 'public/*.html', 'public/*.js']),
  copywriting_docs: Object.freeze(['README*.md', 'docs/**', 'public/i18n.js', 'public/llms.txt']),
  grunt_ops: Object.freeze(['test/**', 'bin/**']),
  research_critique: Object.freeze(['inbox/<agent>/<scope>/**']),
});

const CORE_BACKEND_SIGNAL_RE = /\b(api|backend|db|database|sqlite|endpoint|route|schema|migration|server)\b|后端|接口|数据库|路由|重构/i;

/**
 * Generate a selective multi-agent work-order blueprint from live members and task signals.
 * Avoids spinning up unneeded lanes on focused single-domain tasks while keeping worktree isolation
 * and cross-family adversarial review explicit for every activated lane.
 */
export function planWorkOrder(members = [], {
  goal = '',
  projectDir = null,
  strategy = 'balanced',
  calibrationMap = null,
  sharedCachePrefixSha = null,
} = {}) {
  const safeStrategy = ROUTING_STRATEGIES.has(strategy) ? strategy : 'balanced';
  const eligible = members
    .filter((m) => m && ['online', 'idle'].includes(m.state) && m.enabled !== false && !m.in_cooldown)
    .map((m) => ({ ...m, member: m.member || m.agent_id || m.id }))
    .filter((m) => m.member);

  const primaryLaneInfo = resolveTaskLane({ prompt: goal, role: 'implementer' });
  const chosenSlots = [];
  const seenSubLanes = new Set();

  const pushSlot = (lane, subLane, category, reason) => {
    if (!SPECIALTY_LANES[lane] || seenSubLanes.has(subLane)) return;
    seenSubLanes.add(subLane);
    chosenSlots.push({ lane, sub_lane: subLane, category, reason });
  };

  pushSlot(primaryLaneInfo.lane, primaryLaneInfo.sub_lane, primaryLaneInfo.classification.category, 'primary_intent');

  const trimmedGoal = String(goal || '').trim();
  if (trimmedGoal) {
    for (const rule of SUB_LANE_RULES) {
      if (rule.re.test(trimmedGoal) && !seenSubLanes.has(rule.subLane)) {
        const laneSpec = SPECIALTY_LANES[rule.lane];
        pushSlot(rule.lane, rule.subLane, laneSpec.categories[0], `matched_signal:${rule.subLane}`);
      }
    }
    if (!chosenSlots.some((s) => s.lane === 'backend_core') && CORE_BACKEND_SIGNAL_RE.test(trimmedGoal)) {
      pushSlot('backend_core', 'core_api_db', 'coding', 'matched_signal:core_api_db');
    }
  }

  const activatedLanes = new Set();
  const workItems = chosenSlots.map((slot, idx) => {
    activatedLanes.add(slot.lane);
    const spec = SPECIALTY_LANES[slot.lane];
    const subMeta = spec.sub_lanes[slot.sub_lane] || {};
    const scored = eligible.map((member) => {
      const key = `${member.member}::${slot.category}`;
      const cal = calibrationMap instanceof Map ? calibrationMap.get(key) : calibrationMap?.[key];
      const { delta, model_family } = scoreAgentForTask(member, {
        category: slot.category,
        complexity: idx === 0 ? primaryLaneInfo.classification.complexity : 'medium',
        strategy: safeStrategy,
        calibrationDelta: cal?.delta ?? cal,
      });
      const lanePref = spec.preferred_members.includes(member.member) ? 16 : 0;
      const subOwner = subMeta.owner === member.member ? 8 : 0;
      const avail = member.state === 'online' ? 5 : 0;
      return { member: member.member, model_family, score: delta + lanePref + subOwner + avail };
    }).sort((a, b) => b.score - a.score || a.member.localeCompare(b.member));

    const primary = scored[0] || null;
    const backup = scored[1] || null;
    const reviewer = selectAdversarialReviewer(scored, {
      authorMember: primary?.member,
      authorFamily: primary?.model_family,
    });
    const role = SUB_LANE_ROLE_OVERRIDE[slot.sub_lane] || LANE_ROLE_DEFAULT[slot.lane] || 'implementer';
    const isolationMode = ['backend_core', 'aesthetics_ui', 'grunt_ops'].includes(slot.lane) ? 'worktree' : 'room_lease';
    const worktreeTaskId = isolationMode === 'worktree' && primary?.member
      ? `wt_${slot.sub_lane}_${primary.member}`
      : null;

    return {
      id: `wo_${idx + 1}_${slot.sub_lane}`,
      lane: slot.lane,
      sub_lane: slot.sub_lane,
      role,
      priority: idx === 0 ? 'p0_critical' : ((slot.lane === 'backend_core' || slot.lane === 'aesthetics_ui') ? 'p1_core' : 'p2_support'),
      rationale: slot.reason,
      primary_member: primary?.member ?? null,
      backup_member: backup?.member ?? null,
      adversarial_reviewer: reviewer?.member ?? null,
      isolation_mode: isolationMode,
      worktree_task_id: worktreeTaskId,
      file_scope_hints: [...(LANE_FILE_SCOPE_HINTS[slot.lane] || [])],
      first_principles_brief: buildFirstPrinciplesBrief({ goal: trimmedGoal, role, category: slot.category }),
    };
  });

  const sharedCacheSha = (typeof sharedCachePrefixSha === 'string' && sharedCachePrefixSha.trim())
    ? sharedCachePrefixSha.trim()
    : createHash('sha256').update(`${trimmedGoal.slice(0, 240)}|${projectDir || ''}|${safeStrategy}`, 'utf8').digest('hex');

  const skippedLanes = Object.keys(SPECIALTY_LANES)
    .filter((lane) => !activatedLanes.has(lane))
    .map((lane) => ({ lane, reason: 'no_goal_signal_detected' }));

  const specContract = {
    schema: 'spec-kit/v1',
    invariants: [
      'Non-overlapping file ownership or isolated git worktree per parallel editing lane',
      'Cross-family adversarial review before merge (no same-family self-review)',
      'Secret-redacted SHA-256 evidence receipts required for verified findings',
    ],
    execution_waves: [
      {
        wave: 1,
        mode: 'parallel',
        phase: 'implement_and_explore',
        item_ids: workItems.map((w) => w.id),
      },
      {
        wave: 2,
        mode: 'parallel',
        phase: 'adversarial_review_and_receipts',
        reviewers: [...new Set(workItems.map((w) => w.adversarial_reviewer).filter(Boolean))],
      },
      {
        wave: 3,
        mode: 'serial',
        phase: 'speculative_merge_queue',
        worktree_ids: workItems.map((w) => w.worktree_task_id).filter(Boolean),
      },
    ],
    acceptance_checklist: workItems.map((w) => ({
      item_id: w.id,
      lane: w.lane,
      owner: w.primary_member,
      reviewer: w.adversarial_reviewer,
      gate: w.isolation_mode === 'worktree'
        ? 'verifyWorktree + test_run receipt + speculative merge check'
        : 'artifact/room promotion + peer sign-off',
    })),
  };

  return {
    goal: trimmedGoal,
    strategy: safeStrategy,
    project_dir: projectDir || null,
    shared_cache_prefix_sha256: sharedCacheSha,
    primary_lane: primaryLaneInfo.lane,
    primary_sub_lane: primaryLaneInfo.sub_lane,
    work_items: workItems,
    skipped_lanes: skippedLanes,
    spec_contract: specContract,
    summary: {
      activated_items: workItems.length,
      activated_lanes: activatedLanes.size,
      total_lanes: Object.keys(SPECIALTY_LANES).length,
      saved_unneeded_lanes: Object.keys(SPECIALTY_LANES).length - activatedLanes.size,
      worktree_isolated_count: workItems.filter((w) => w.isolation_mode === 'worktree').length,
    },
  };
}
