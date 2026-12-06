import { clampInt, isPlainObject, sha256Hex } from './kernel/util.mjs';

export const TASK_CATEGORIES = Object.freeze([
  'coding', 'security_audit', 'architecture', 'frontend_ui', 'copywriting',
  'long_context', 'linux_ops', 'debugging', 'research', 'fast_cheap',
]);
export const ROUTING_STRATEGIES = new Set(['balanced', 'quality', 'cost', 'speed']);

const freezeLane = (preferred, categories, summary, subDefs) => Object.freeze({
  preferred_members: Object.freeze(preferred), categories: Object.freeze(categories),
  sub_lanes: Object.freeze(Object.fromEntries(subDefs.map(([k, owner, s]) => [k, Object.freeze({ owner, summary: s })]))),
  summary,
});

export const SPECIALTY_LANES = Object.freeze({
  backend_core: freezeLane(['codex'], ['coding', 'security_audit', 'debugging', 'architecture'],
    'Backend kernel, concurrency, transactions, database correctness, and security invariants.', [
      ['concurrency_tx', 'codex', 'Concurrency control, SQLite WAL/transactions, locks, and race-free state transitions.'],
      ['security_invariants', 'codex', 'Security boundaries, SSRF/CSRF/XSS, authz, secret containment, and protocol invariants.'],
      ['core_api_db', 'codex', 'Backend APIs, database schema/queries, deep debugging, and architecture rigor.'],
    ]),
  aesthetics_ui: freezeLane(['claude'], ['frontend_ui'],
    'Visual aesthetics, UI typography, dark/light contrast, motion, and UX craft.', [
      ['visual_design', 'claude', 'Visual aesthetics, typography, color contrast, CSS craft, and layout hierarchy.'],
      ['interaction_motion', 'claude', 'Interactive UX flows, micro-interactions, canvas/motion polish, and accessibility.'],
    ]),
  copywriting_docs: freezeLane(['agy'], ['copywriting', 'long_context'],
    'Bilingual EN/ZH copywriting, product narrative, README/docs, and prompt wording polish.', [
      ['bilingual_copy', 'agy', 'Bilingual EN/ZH copywriting, UI microcopy, and product messaging clarity.'],
      ['docs_narrative', 'agy', 'README, changelogs, release notes, and architectural narrative.'],
      ['prompt_polish', 'agy', 'Prompt wording, skill specs, and structured agent instructions.'],
    ]),
  grunt_ops: freezeLane(['dsh', 'agy-hy'], ['linux_ops', 'fast_cheap'],
    'Engineering grunt work: WSL/CLI ops & test suites (DSH), plus rapid light code/log chores (AGY-hy).', [
      ['cli_test_runner', 'dsh', 'WSL/Linux ops, regression suites, CLI/CI checks, and git/worktree build chores.'],
      ['light_code_chores', 'agy-hy', 'Repetitive mechanical edits, boilerplate scaffolding, symbol scans, and log triage.'],
    ]),
  research_critique: freezeLane(['muse', 'agy-hy'], ['research'],
    'Independent external research, OSS comparison, structured triage, and protocol critique.', [
      ['external_survey', 'muse', 'External project benchmarking, OSS comparisons, and structured protocol critiques.'],
      ['synthesis_triage', 'muse', 'Information inventory, thread/issue digestion, and cross-doc reconciliation.'],
    ]),
});

export const TASK_SUB_LANES = Object.freeze(Object.fromEntries(
  Object.entries(SPECIALTY_LANES).flatMap(([lane, spec]) =>
    Object.entries(spec.sub_lanes).map(([subLane, info]) => [subLane, Object.freeze({ lane, owner: info.owner, summary: info.summary })]),
  ),
));

const ROLE_TO_CATEGORY = Object.freeze({ implementer: 'coding', reviewer: 'security_audit', planner: 'architecture', tester: 'debugging', researcher: 'research', synthesizer: 'copywriting', coordinator: 'architecture' });
const CATEGORY_TO_LANE = Object.freeze({
  coding: 'backend_core', security_audit: 'backend_core', debugging: 'backend_core', architecture: 'backend_core',
  frontend_ui: 'aesthetics_ui', copywriting: 'copywriting_docs', long_context: 'copywriting_docs',
  linux_ops: 'grunt_ops', fast_cheap: 'grunt_ops', research: 'research_critique',
});
const LANE_ROLE_DEFAULT = Object.freeze({ backend_core: 'implementer', aesthetics_ui: 'implementer', copywriting_docs: 'synthesizer', grunt_ops: 'tester', research_critique: 'researcher' });
const LANE_FILE_SCOPE_HINTS = Object.freeze({
  backend_core: Object.freeze(['src/**', 'test/**']), aesthetics_ui: Object.freeze(['public/*.css', 'public/*.html', 'public/*.js']),
  copywriting_docs: Object.freeze(['README*.md', 'docs/**', 'public/i18n.js', 'public/llms.txt']),
  grunt_ops: Object.freeze(['test/**', 'bin/**']), research_critique: Object.freeze(['inbox/<agent>/<scope>/**']),
});
const EMPTY_SUB_LANE_DEFAULTS = { security_audit: 'security_invariants', fast_cheap: 'light_code_chores', long_context: 'docs_narrative' };
const CORE_BACKEND_SIGNAL_RE = /\b(api|backend|db|database|sqlite|endpoint|route|schema|migration|server)\b|后端|接口|数据库|路由|重构/i;

const CATEGORY_SIGNALS = [
  ['security_audit', /\b(security|audit|ssrf|csrf|xss|sqli|authz?|oauth|hmac|cve|vulnerab|penetration|threat|secret|red[- ]?team)\b|安全|审计|漏洞|权限|越权|红队/i],
  ['copywriting', /\b(readme|copywriting|launch|announcement|marketing|positioning|blog|tweet|post|docs|release[- ]?notes|showcase)\b|文案|推广|宣发|文档|双语|简介|卖点|博客/i],
  ['frontend_ui', /\b(ui|ux|css|html|svg|canvas|dashboard|cockpit|layout|responsive|accessibility|a11y|dark[- ]?mode|animation|webview|aesthetics|visual|polish|component)\b|界面|前端|交互|样式|视图|排版|常驻|动效|审美|视觉|配色|组件/i],
  ['linux_ops', /\b(linux|wsl|ubuntu|debian|docker|systemd|bash|posix|nginx|container|ci|github[- ]?actions|makefile)\b|部署|容器|脚本/i],
  ['fast_cheap', /\b(grunt|boilerplate|bulk|scaffold|chores)\b|杂活|累活|批量|搬砖|脚手架|清理/i],
  ['coding', /\b(backend|concurrency|transaction|kernel|database)\b|后端|并发|事务|接口内核/i],
  ['architecture', /\b(architecture|design|rfc|schema|migration|protocol|refactor|roadmap|plan|system[- ]?design|tradeoff)\b|架构|规划|方案|协议|重构|迁移/i],
  ['long_context', /\b(whole[- ]?repo|monorepo|entire[- ]?codebase|multi[- ]?file|100k|200k|1m|book|full[- ]?transcript)\b|全库|全局|长上下文|跨文件|全文/i],
  ['debugging', /\b(bug|fix|crash|trace|stack|flaky|regression|failing[- ]?test|unit[- ]?test|diagnose|debug)\b|修复|报错|调试|排障|单测|回归|异常/i],
  ['coding', /\b(implement|build|feature|endpoint|api|module|class|function|cli|sdk|typescript|javascript|python|rust)\b|开发|实现|编写|接口|功能|代码/i],
  ['fast_cheap', /\b(quick|simple|typo|format|lint|rename|short|trivial|summarize[- ]?log|local[- ]?model)\b|简单|快速|错别字|格式化|摘要|本地模型/i],
  ['research', /\b(research|compare|survey|explore|benchmark|find|lookup|inventory|summarize)\b|调研|对比|检索|整理|汇总|探索/i],
];

const SUB_LANE_RULES = [
  ['backend_core', 'concurrency_tx', /\b(concurren|lock|mutex|transaction|sqlite|wal|deadlock|race|toctou|atomicity)\b|并发|锁|事务|竞态|原子性/i],
  ['backend_core', 'security_invariants', /\b(security|audit|ssrf|csrf|xss|sqli|authz?|hmac|secret|path|boundary|sandbox|invariant)\b|安全|审计|越权|脱敏|沙箱|不变量/i],
  ['aesthetics_ui', 'interaction_motion', /\b(animation|motion|transition|canvas|a11y|accessibility|keyboard|hover|focus|interaction|drawer)\b|交互|动效|动画|无障碍|体验/i],
  ['aesthetics_ui', 'visual_design', /\b(ui|css|color|contrast|theme|palette|typography|layout|visual|aesthetic|polish|chip|badge)\b|审美|视觉|配色|排版|样式|界面|美观/i],
  ['copywriting_docs', 'prompt_polish', /\b(prompt|system[- ]?prompt|skill|rubric|brief|instruction)\b|提示词|指令|话术/i],
  ['copywriting_docs', 'docs_narrative', /\b(readme|changelog|release[- ]?notes|docs|documentation|guide|overview)\b|文档|说明|变更|发布说明/i],
  ['copywriting_docs', 'bilingual_copy', /\b(copywriting|bilingual|i18n|translation|microcopy|slogan|showcase)\b|文案|双语|翻译|宣传|润色|产品表达/i],
  ['grunt_ops', 'light_code_chores', /\b(boilerplate|scaffold|typo|lint|format|rename|bulk|scan|grep|triage|log[- ]?clean|hydrogen|flash)\b|样板|脚手架|批量|扫描|错别字|清洗|杂活|hydrogen/i],
  ['grunt_ops', 'cli_test_runner', /\b(linux|wsl|ubuntu|bash|docker|ci|test[- ]?suite|regression|node --test|worktree|build|cli)\b|回归|测试|终端|部署|构建|运维/i],
  ['research_critique', 'external_survey', /\b(benchmark|compare|github|upstream|alternative|survey|competitor)\b|对比|调研|开源|竞品|外部/i],
  ['research_critique', 'synthesis_triage', /\b(inventory|digest|summarize|reconcile|curate|triage|minutes)\b|整理|汇总|复盘|清单|归档/i],
];

const mkProfile = (family, tier, cost_tier, vals, match = null) =>
  ({ match, family, tier, cost_tier, strengths: Object.fromEntries(TASK_CATEGORIES.map((c, i) => [c, vals[i]])) });

const MODEL_FAMILY_PRESETS = [
  mkProfile('claude-fast', 'fast', 'low', [78, 70, 72, 78, 82, 74, 74, 76, 84, 96], /haiku/i),
  mkProfile('agy-hy-fast-worker', 'fast', 'low', [83, 65, 68, 75, 76, 80, 86, 84, 84, 98], /\bhy\b|agy[-_ ]?hy|subagent|flash|mini|nano|instant/i),
  mkProfile('local-open-weights', 'local', 'free', [76, 68, 70, 72, 68, 64, 74, 74, 78, 99], /ollama|lmstudio|vllm|qwen|llama|mistral|gemma|local/i),
  mkProfile('deepseek-reasoner', 'balanced', 'low', [89, 88, 91, 78, 74, 82, 84, 91, 86, 90], /deepseek.*r1|reasoner/i),
  mkProfile('claude-flagship', 'flagship', 'high', [93, 90, 94, 99, 88, 92, 85, 90, 90, 58], /opus|claude[-_ ]?4|sonnet/i),
  mkProfile('openai-codex-flagship', 'flagship', 'high', [99, 99, 95, 82, 76, 88, 90, 98, 88, 55], /codex|gpt-?5|o3\b|o4\b/i),
  mkProfile('gemini-agy-flagship', 'flagship', 'medium', [91, 88, 94, 86, 99, 98, 86, 89, 93, 72], /gemini.*(pro|3|2\.5)|antigravity|\bagy\b/i),
];
const CUSTOM_DEFAULT = mkProfile('custom-agent', 'balanced', 'medium', [78, 72, 74, 74, 72, 72, 74, 76, 78, 76]);
const IDE_DEFAULT = mkProfile('ide-coding-agent', 'balanced', 'medium', [91, 82, 84, 89, 76, 82, 80, 88, 82, 70]);
const BUILTIN_DEFAULTS = {
  codex: MODEL_FAMILY_PRESETS[5], claude: MODEL_FAMILY_PRESETS[4], agy: MODEL_FAMILY_PRESETS[6],
  dsh: mkProfile('wsl-dsh-runtime', 'balanced', 'medium', [91, 87, 84, 74, 70, 84, 99, 93, 84, 90]),
  muse: mkProfile('cloud-muse-research', 'fast', 'low', [45, 72, 74, 50, 60, 86, 40, 50, 96, 84]),
};

export function classifyTaskIntent(rawInput = {}) {
  const { prompt = '', title = '', role = 'researcher', taskCategory = null, complexity = null } = typeof rawInput === 'string' ? { prompt: rawInput } : (rawInput || {});
  const combined = `${title || ''} ${prompt || ''}`.trim();
  const signals = [], weightMap = new Map();

  let category = TASK_CATEGORIES.includes(taskCategory) ? taskCategory : null;
  if (!category && combined) {
    CATEGORY_SIGNALS.forEach(([cat, re], idx) => {
      const uniq = new Set(Array.from(combined.matchAll(new RegExp(re.source, 'gi')), (m) => m[0].toLowerCase()));
      if (uniq.size > 0) {
        const prev = weightMap.get(cat) || { score: 0, firstIdx: idx };
        weightMap.set(cat, { score: prev.score + uniq.size, firstIdx: Math.min(prev.firstIdx, idx) });
      }
    });
    const ranked = [...weightMap.entries()].sort((a, b) => b[1].score - a[1].score || a[1].firstIdx - b[1].firstIdx);
    if (ranked.length) { category = ranked[0][0]; signals.push(`matched:${category}`); }
  }
  if (!category) { category = ROLE_TO_CATEGORY[role] || 'research'; signals.push(`role_default:${role}->${category}`); }
  const secondary = [...weightMap.entries()].sort((a, b) => b[1].score - a[1].score || a[1].firstIdx - b[1].firstIdx).map(([c]) => c).filter((c) => c !== category);
  if (secondary.length) signals.push(`secondary:${secondary.join(',')}`);

  const level = ['low', 'medium', 'high'].includes(complexity) ? complexity
    : (combined.length > 600 || /architecture|security|audit|refactor|migrate|multi-agent|orchestrate|release|v3|旗舰|架构|审计|全面/i.test(combined) || ['security_audit', 'architecture', 'long_context'].includes(category))
      ? 'high'
      : ((combined.length > 0 && combined.length < 110 && /quick|simple|typo|lint|status|summarize|ping|简单|快速/i.test(combined)) || category === 'fast_cheap' ? 'low' : 'medium');

  const intentObj = { category, complexity: level, signals };
  Object.defineProperty(intentObj, 'secondary_categories', { value: secondary, enumerable: secondary.length > 0, configurable: true });
  return intentObj;
}

export function resolveTaskLane({ prompt = '', title = '', role = 'researcher', taskCategory = null, complexity = null } = {}) {
  const classification = classifyTaskIntent({ prompt, title, role, taskCategory, complexity });
  const lane = CATEGORY_TO_LANE[classification.category] || 'research_critique';
  const spec = SPECIALTY_LANES[lane];
  const combined = `${title || ''} ${prompt || ''}`.trim();
  const subLane = combined
    ? (SUB_LANE_RULES.find(([l, , re]) => l === lane && re.test(combined))?.[1] || Object.keys(spec.sub_lanes)[0])
    : (EMPTY_SUB_LANE_DEFAULTS[classification.category] || Object.keys(spec.sub_lanes)[0]);
  const subMeta = spec.sub_lanes[subLane];
  return { lane, sub_lane: subLane, preferred_members: spec.preferred_members, sub_lane_owner: subMeta?.owner || spec.preferred_members[0], summary: subMeta?.summary || spec.summary, classification };
}

export function getAgentCapabilityProfile(member, { modelHint = null } = {}) {
  const m = member || {}, id = String(m.member || m.agent_id || m.id || '').toLowerCase(), cfg = isPlainObject(m.config) ? m.config : {};
  const modelText = [modelHint, cfg.model, m.name, id].filter(Boolean).join(' ');
  const base = Object.hasOwn(BUILTIN_DEFAULTS, id) ? BUILTIN_DEFAULTS[id]
    : (MODEL_FAMILY_PRESETS.find((p) => p.match.test(modelText)) || (/cursor|windsurf|cline|roo|opencode|vscode|kiro/i.test(id) ? IDE_DEFAULT : CUSTOM_DEFAULT));
  const strengths = { ...base.strengths };
  if (cfg.strengths && typeof cfg.strengths === 'object') {
    for (const k of TASK_CATEGORIES) { const v = Number(cfg.strengths[k]); if (Number.isFinite(v)) strengths[k] = clampInt(Math.round(v), 0, 100, strengths[k]); }
  }
  const tier = ['flagship', 'balanced', 'fast', 'local'].includes(cfg.tier) ? cfg.tier : base.tier;
  const cost_tier = ['free', 'low', 'medium', 'high'].includes(cfg.cost_tier) ? cfg.cost_tier : base.cost_tier;
  const top_strengths = Object.entries(strengths).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([category, score]) => ({ category, score }));
  return { model_family: base.family, tier, cost_tier, strengths, top_strengths };
}

export function scoreAgentForTask(member, { category = 'research', complexity = 'medium', strategy = 'balanced', modelHint = null, calibrationDelta = 0 } = {}) {
  const safeStrat = ROUTING_STRATEGIES.has(strategy) ? strategy : 'balanced';
  const profile = getAgentCapabilityProfile(member, { modelHint });
  const catScore = profile.strengths[category] ?? 70;
  const reasons = [`${category}=${catScore}/100 (${profile.model_family}, ${profile.tier})`];
  let delta = Math.round((catScore - 75) * 0.85);

  if (complexity === 'high') {
    if (profile.tier === 'flagship') { delta += 8; reasons.push('flagship_boost_for_high_complexity(+8)'); }
    else if (profile.tier === 'local' || profile.tier === 'fast') { delta -= 10; reasons.push(`${profile.tier}_downgraded_for_high_complexity(-10)`); }
  } else if (complexity === 'low' && (profile.tier === 'local' || profile.tier === 'fast')) {
    delta += 10; reasons.push(`${profile.tier}_efficiency_boost_for_low_complexity(+10)`);
  }
  if (safeStrat === 'quality') { delta += Math.round((catScore - 70) * 0.45) + (profile.tier === 'flagship' ? 6 : 0); reasons.push('strategy=quality'); }
  else if (safeStrat === 'cost') { const b = { free: 24, low: 14, medium: 0, high: -12 }[profile.cost_tier] ?? 0; delta += b; reasons.push(`strategy=cost(${profile.cost_tier}:${b >= 0 ? '+' : ''}${b})`); }
  else if (safeStrat === 'speed') { const b = { fast: 16, local: 12, balanced: 4, flagship: -4 }[profile.tier] ?? 0; delta += b; reasons.push(`strategy=speed(${profile.tier}:${b >= 0 ? '+' : ''}${b})`); }

  const calDelta = clampInt(Math.round(Number(calibrationDelta) || 0), -12, 12, 0);
  if (calDelta !== 0) { delta += calDelta; reasons.push(`empirical_calibration(${calDelta > 0 ? '+' : ''}${calDelta})`); }
  return { delta: clampInt(delta, -30, 60, 0), capability_score: catScore, tier: profile.tier, cost_tier: profile.cost_tier, model_family: profile.model_family, top_strengths: profile.top_strengths, reasons };
}

export function buildFirstPrinciplesBrief({ goal = '', role = 'implementer', category = 'coding', adversarialAgainst = null } = {}) {
  const scope = `${String(role).slice(0, 30)}/${String(category).slice(0, 30)}`;
  const subject = adversarialAgainst ? ` (${String(adversarialAgainst).slice(0, 48)})` : '';
  const review = (role === 'reviewer' || adversarialAgainst) ? ` Falsify the author's assumptions${subject} about TOCTOU, partial failure, path and secret containment, and state drift. Use defensive code review and stubbed checks.` : '';
  const contract = `First-Principles & Adversarial Execution Contract [${scope}]. Reduce assumptions to essential data and state invariants. State what evidence would disprove each invariant and how to check it.${review}`;
  const objective = String(goal).replace(/\s+/g, ' ').trim();
  const avail = 499 - contract.length - 7;
  return objective && avail > 0 ? `${contract} Goal: ${objective.slice(0, avail)}` : contract;
}

export function selectAdversarialReviewer(candidates = [], { authorMember, authorFamily = null } = {}) {
  let reviewer = null, bestScore = -Infinity;
  for (const c of candidates) {
    if (!c?.member || c.member === authorMember) continue;
    const score = (Number(c.score) || 0) + (authorFamily && c.model_family !== authorFamily ? 12 : 0);
    if (!reviewer || score > bestScore) { reviewer = c; bestScore = score; }
  }
  return reviewer;
}

const filterEligible = (members) => members.filter((m) => m && ['online', 'idle'].includes(m.state) && m.enabled !== false && !m.in_cooldown).map((m) => ({ ...m, member: m.member || m.agent_id || m.id })).filter((m) => m.member);

function scoreLaneCandidates(eligible, { category, complexity, strategy = 'balanced', preferredMembers, subOwner = null, calibrationMap = null }) {
  return eligible.map((member) => {
    const key = `${member.member}::${category}`;
    const cal = calibrationMap instanceof Map ? calibrationMap.get(key) : calibrationMap?.[key];
    const { delta, model_family } = scoreAgentForTask(member, { category, complexity, strategy, calibrationDelta: cal?.delta ?? cal });
    return { member: member.member, model_family, score: delta + (preferredMembers.includes(member.member) ? 16 : 0) + (subOwner === member.member ? 8 : 0) + (member.state === 'online' ? 5 : 0) };
  }).sort((a, b) => b.score - a.score || a.member.localeCompare(b.member));
}

export function decomposeFirstPrinciplesSquad(members = [], { goal = '', calibrationMap = null } = {}) {
  const eligible = filterEligible(members), intent = classifyTaskIntent({ prompt: goal, role: 'implementer' });
  return Object.entries(SPECIALTY_LANES).map(([lane, spec]) => {
    const category = spec.categories.includes(intent.category) ? intent.category : spec.categories[0];
    const candidates = scoreLaneCandidates(eligible, { category, complexity: category === intent.category ? intent.complexity : 'medium', preferredMembers: spec.preferred_members, calibrationMap });
    const primary = candidates[0], reviewer = selectAdversarialReviewer(candidates, { authorMember: primary?.member, authorFamily: primary?.model_family });
    const role = category === 'security_audit' ? 'reviewer' : (LANE_ROLE_DEFAULT[lane] || 'implementer');
    return {
      lane, category, summary: spec.summary, sub_lanes: Object.keys(spec.sub_lanes), primary_member: primary?.member ?? null, adversarial_reviewer: reviewer?.member ?? null,
      subagent_worker_hint: lane === 'grunt_ops' ? 'agy-hy (flash subagent) + dsh' : (lane === 'research_critique' ? 'muse + agy-hy (flash subagent)' : null),
      first_principles_brief: buildFirstPrinciplesBrief({ goal, role, category }),
    };
  });
}

export function buildCapabilityMatrix(members = [], liveUsage = null) {
  const usageMap = new Map((liveUsage?.agents || []).map((a) => [String(a.agent_id).toLowerCase(), a]));
  return members.map((m) => {
    const u = usageMap.get(String(m.member || m.agent_id || m.id || '').toLowerCase()) || null;
    const prof = getAgentCapabilityProfile(m, { modelHint: u?.last_model || null });
    return { member: m.member || m.agent_id, name: m.name || m.member, state: m.state || 'unknown', driver: m.driver, model_hint: u?.last_model || m.config?.model || prof.model_family, ...prof };
  });
}

export function planWorkOrder(members = [], { goal = '', projectDir = null, strategy = 'balanced', calibrationMap = null, sharedCachePrefixSha = null } = {}) {
  const safeStrategy = ROUTING_STRATEGIES.has(strategy) ? strategy : 'balanced';
  const eligible = filterEligible(members), primaryLaneInfo = resolveTaskLane({ prompt: goal, role: 'implementer' });
  const chosenSlots = [], seenSubLanes = new Set();
  const pushSlot = (lane, subLane, category, reason) => { if (SPECIALTY_LANES[lane] && !seenSubLanes.has(subLane)) { seenSubLanes.add(subLane); chosenSlots.push({ lane, sub_lane: subLane, category, reason }); } };

  pushSlot(primaryLaneInfo.lane, primaryLaneInfo.sub_lane, primaryLaneInfo.classification.category, 'primary_intent');
  const trimmedGoal = String(goal || '').trim();
  if (trimmedGoal) {
    for (const [lane, subLane, re] of SUB_LANE_RULES) if (re.test(trimmedGoal) && !seenSubLanes.has(subLane)) pushSlot(lane, subLane, SPECIALTY_LANES[lane].categories[0], `matched_signal:${subLane}`);
    if (!chosenSlots.some((s) => s.lane === 'backend_core') && CORE_BACKEND_SIGNAL_RE.test(trimmedGoal)) pushSlot('backend_core', 'core_api_db', 'coding', 'matched_signal:core_api_db');
  }

  const activatedLanes = new Set();
  const workItems = chosenSlots.map((slot, idx) => {
    activatedLanes.add(slot.lane);
    const spec = SPECIALTY_LANES[slot.lane];
    const scored = scoreLaneCandidates(eligible, {
      category: slot.category, complexity: idx === 0 ? primaryLaneInfo.classification.complexity : 'medium',
      strategy: safeStrategy, preferredMembers: spec.preferred_members, subOwner: spec.sub_lanes[slot.sub_lane]?.owner || null, calibrationMap,
    });
    const primary = scored[0] || null, reviewer = selectAdversarialReviewer(scored, { authorMember: primary?.member, authorFamily: primary?.model_family });
    const role = slot.sub_lane === 'security_invariants' ? 'reviewer' : (LANE_ROLE_DEFAULT[slot.lane] || 'implementer');
    const isolationMode = ['backend_core', 'aesthetics_ui', 'grunt_ops'].includes(slot.lane) ? 'worktree' : 'room_lease';
    return {
      id: `wo_${idx + 1}_${slot.sub_lane}`, lane: slot.lane, sub_lane: slot.sub_lane, role,
      priority: idx === 0 ? 'p0_critical' : ((slot.lane === 'backend_core' || slot.lane === 'aesthetics_ui') ? 'p1_core' : 'p2_support'),
      rationale: slot.reason, primary_member: primary?.member ?? null, backup_member: scored[1]?.member ?? null,
      adversarial_reviewer: reviewer?.member ?? null, isolation_mode: isolationMode,
      worktree_task_id: isolationMode === 'worktree' && primary?.member ? `wt_${slot.sub_lane}_${primary.member}` : null,
      file_scope_hints: [...(LANE_FILE_SCOPE_HINTS[slot.lane] || [])],
      first_principles_brief: buildFirstPrinciplesBrief({ goal: trimmedGoal, role, category: slot.category }),
    };
  });

  const sharedCacheSha = (typeof sharedCachePrefixSha === 'string' && sharedCachePrefixSha.trim()) ? sharedCachePrefixSha.trim() : sha256Hex(`${trimmedGoal.slice(0, 240)}|${projectDir || ''}|${safeStrategy}`);
  const totalLanes = Object.keys(SPECIALTY_LANES).length;
  return {
    goal: trimmedGoal, strategy: safeStrategy, project_dir: projectDir || null, shared_cache_prefix_sha256: sharedCacheSha,
    primary_lane: primaryLaneInfo.lane, primary_sub_lane: primaryLaneInfo.sub_lane, work_items: workItems,
    skipped_lanes: Object.keys(SPECIALTY_LANES).filter((l) => !activatedLanes.has(l)).map((lane) => ({ lane, reason: 'no_goal_signal_detected' })),
    spec_contract: {
      schema: 'spec-kit/v1',
      invariants: [
        'Non-overlapping file ownership or isolated git worktree per parallel editing lane',
        'Cross-family adversarial review before merge (no same-family self-review)',
        'Secret-redacted SHA-256 evidence receipts required for verified findings',
      ],
      execution_waves: [
        { wave: 1, mode: 'parallel', phase: 'implement_and_explore', item_ids: workItems.map((w) => w.id) },
        { wave: 2, mode: 'parallel', phase: 'adversarial_review_and_receipts', reviewers: [...new Set(workItems.map((w) => w.adversarial_reviewer).filter(Boolean))] },
        { wave: 3, mode: 'serial', phase: 'speculative_merge_queue', worktree_ids: workItems.map((w) => w.worktree_task_id).filter(Boolean) },
      ],
      acceptance_checklist: workItems.map((w) => ({
        item_id: w.id, lane: w.lane, owner: w.primary_member, reviewer: w.adversarial_reviewer,
        gate: w.isolation_mode === 'worktree' ? 'verifyWorktree + test_run receipt + speculative merge check' : 'artifact/room promotion + peer sign-off',
      })),
    },
    summary: {
      activated_items: workItems.length, activated_lanes: activatedLanes.size, total_lanes: totalLanes,
      saved_unneeded_lanes: totalLanes - activatedLanes.size, worktree_isolated_count: workItems.filter((w) => w.isolation_mode === 'worktree').length,
    },
  };
}
