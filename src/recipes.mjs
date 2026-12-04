import { emitAuditEvent } from './event-bus.mjs';

const BUILTIN_RECIPES = [
  {
    recipe_id: 'security-redteam',
    title: '安全红队对抗审计',
    role: 'reviewer',
    tags: 'security, redteam, audit',
    prompt: '从第一性原理做对抗式安全审计：逐一检查路径穿越、命令/参数注入、SSRF/CSRF/DNS重绑定、并发竞态、密钥泄漏与权限边界绕过。按 Critical / High / Medium 输出具体文件行号、复现路径与最小修复补丁。',
  },
  {
    recipe_id: 'pr-diff-review',
    title: '精准代码变更审查 (PR Review)',
    role: 'reviewer',
    tags: 'review, quality, regression',
    prompt: '审查当前仓库/分支的最新代码改动：重点关注边界条件、错误处理遗漏、资源泄漏、向后兼容性及测试缺口。给出按严重度排序的问题清单与可直接落地的修复建议。',
  },
  {
    recipe_id: 'perf-bottleneck',
    title: '性能瓶颈与并发诊断',
    role: 'researcher',
    tags: 'performance, latency, profiling',
    prompt: '分析当前项目的热路径、同步阻塞 I/O、锁竞争、SQLite/查询索引与内存占用风险。输出可量化验证的 Top 5 优化点（包含预期收益与实施复杂度）。',
  },
  {
    recipe_id: 'test-coverage-gap',
    title: '核心路径测试覆盖补全',
    role: 'tester',
    tags: 'testing, regression, edge-cases',
    prompt: '识别当前项目最关键但缺乏自动化测试覆盖的失败分支与并发边界，设计并补充高信噪比单元测试与对抗回归用例，验证全部测试通过。',
  },
  {
    recipe_id: 'arch-refactor-plan',
    title: '架构演进与极简重构提案',
    role: 'planner',
    tags: 'architecture, design, first-principles',
    prompt: '运用第一性原理评估当前架构：找出重复模块、隐式耦合与脆弱状态机，提出一套增量可回退的演进方案，附带明确的分阶段里程碑与验收标准。',
  },
  {
    recipe_id: 'cn-tech-doc',
    title: '中文实战文档与排障手册生成',
    role: 'synthesizer',
    tags: 'docs, runbook, chinese',
    prompt: '基于当前项目源码与实测配置，整理一份清晰简洁的中文工程文档：包含架构图、核心接口、日常命令速查、常见故障定位与回退步骤（全部内容须以真实代码为依据）。',
  },
  {
    recipe_id: 'sp-brainstorm-spec',
    title: 'Superpowers Spec-First Brainstorming',
    role: 'planner',
    tags: 'superpowers, spec, planning',
    prompt: 'Apply Socratic spec-first design before editing code: isolate the user core pain point, list non-negotiable data/security invariants, inspect blast radius via collab_graph, compare 2-3 minimal architectures, and lock clear acceptance criteria.',
  },
  {
    recipe_id: 'sp-tdd-slice',
    title: 'Superpowers Red-Green-Refactor TDD Slice',
    role: 'implementer',
    tags: 'superpowers, tdd, testing',
    prompt: 'Follow strict Red-Green-Refactor TDD: write the smallest failing deterministic test for the target invariant first, verify the failure reason explicitly, write only minimal clean implementation to turn it green, then refactor zero-duplication helpers.',
  },
  {
    recipe_id: 'sp-root-cause-debug',
    title: 'Superpowers Systematic Root-Cause Debugging',
    role: 'researcher',
    tags: 'superpowers, debugging, root-cause',
    prompt: 'Never patch symptoms blindly. Reproduce reliably first, trace backward from the error site to the exact faulty state transition, inspect recent git diffs and telemetry logs, form one falsifiable hypothesis, and check caller blast radius before fixing.',
  },
  {
    recipe_id: 'sp-verify-before-claim',
    title: 'Superpowers Fresh Verification Before Claim',
    role: 'tester',
    tags: 'superpowers, verification, evidence',
    prompt: 'Enforce proof-before-claim: run the full syntax check, test suite, and endpoint/CLI probes AFTER the final edit, capture concrete exit codes, counts, and SHA-256 evidence receipts, and never cite unverified assumptions as passing.',
  },
  {
    recipe_id: 'gstack-ceo-review',
    title: 'Gstack CEO Product & Scope Challenge',
    role: 'planner',
    tags: 'gstack, product, scope',
    prompt: 'Adopt an incisive founder/CEO lens: challenge whether this solves a real daily pain point vs engineering vanity, identify why users skip or abandon the flow today, cut unnecessary ceremonies, and define the highest-leverage 10x product change.',
  },
  {
    recipe_id: 'gstack-eng-manager',
    title: 'Gstack Eng Manager Architecture & Blast-Radius Review',
    role: 'reviewer',
    tags: 'gstack, architecture, review',
    prompt: 'Adopt a battle-tested Engineering Manager review lens: check lock ordering, transaction atomicity, fail-open vs fail-closed boundaries, cross-process races, cleanup guarantees, and multi-hop blast radius across dependent modules and tests.',
  },
  {
    recipe_id: 'gstack-design-polish',
    title: 'Gstack Visual Aesthetics & Motion Polish',
    role: 'implementer',
    tags: 'gstack, ui, aesthetics, css',
    prompt: 'Inspect typography hierarchy, spacing rhythm, WCAG AA dark/light color contrast, keyboard focus states, compact density, zero layout jitter, and smooth responsive state transitions; polish visual craft cleanly without adding runtime dependencies.',
  },
  {
    recipe_id: 'gstack-release-ship',
    title: 'Gstack Pre-Release Privacy, Hygiene & CI Ship Gate',
    role: 'tester',
    tags: 'gstack, release, security, ci',
    prompt: 'Execute pre-release ship checklist: verify clean working tree, grep staged diff for local usernames, private IPs, tokens or credentials, verify version/manifest/docs alignment across README and changelog, run syntax/test gates, and validate CI & Pages deployment.',
  },
  {
    recipe_id: 'gsd-wave-plan',
    title: 'GSD Selective Wave Plan & Work-Order',
    role: 'planner',
    tags: 'gsd, work-order, parallel',
    prompt: 'Decompose the objective into minimal selective execution waves via collab_plan(work_order=true): activate only needed specialty lanes, bind non-overlapping file scopes or isolated worktrees, pin shared_cache_prefix_sha256, and schedule cross-family adversarial verification.',
  },
  {
    recipe_id: 'daily-session-handoff',
    title: 'Cross-Session Compact TOON/Markdown Handoff',
    role: 'synthesizer',
    tags: 'handoff, memory, continuity',
    prompt: 'Persist the durable architectural decisions, verified pitfalls, and next actionable commands via collab_memory_write and generate a token-efficient handoff pack (format="toon") so the next fresh session resumes in seconds.',
  },
  {
    recipe_id: 'impeccable-ui-craft',
    title: 'Impeccable Anti-Slop UI Craft & DESIGN.md Gate',
    role: 'implementer',
    tags: 'ui, design, anti-slop, impeccable',
    prompt: 'Verify or scaffold DESIGN.md via collab-hub design-md first. Eliminate generic purple-pink gradients, eyebrow pill spam, fake href="#" buttons, missing alt/focus-visible states, and verify rendered layout in a live browser plus collab_evidence(action="quality_audit").',
  },
  {
    recipe_id: 'vibe-coding-openspec',
    title: 'OpenSpec Vibe-Coding Engineering Contract & Blast Radius',
    role: 'planner',
    tags: 'vibe-coding, openspec, spec-driven',
    prompt: 'Write SPEC.md via collab-hub vibe-spec before coding. Inspect collab_graph(action="blast_radius"), keep changes small and verifiable with strict error handling, then pass collab_evidence(action="quality_audit", strict=true).',
  },
  {
    recipe_id: 'humanizer-copy-polish',
    title: 'Humanizer Anti-AI-Writing Prose & Copy Polish',
    role: 'synthesizer',
    tags: 'copywriting, humanizer, anti-slop',
    prompt: 'Strip AI prose clichés, hype filler, decorative emoji bursts, and hollow slogans from docs and UI microcopy. Replace vague superlatives with concrete commands, measured numbers, and direct user actions.',
  },
  {
    recipe_id: 'goldfish-fresh-review',
    title: 'Goldfish Zero-Bias Fresh-Context Deliverable Review',
    role: 'reviewer',
    tags: 'review, goldfish, adversarial, quality',
    prompt: 'Review only the written SPEC.md/DESIGN.md, git diff, quality_audit brief, and SHA-256 test receipts with fresh eyes (zero author conversation bias). Reject stubbed catches, dead UI triggers, or unverified claims.',
  },
];

export function ensureRecipesTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recipes (
      recipe_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'researcher',
      tags TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT OR IGNORE INTO recipes (recipe_id, title, role, tags, prompt, builtin, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `);
  for (const r of BUILTIN_RECIPES) {
    ins.run(r.recipe_id, r.title, r.role, r.tags, r.prompt, now);
  }
}

export function listRecipes(db) {
  ensureRecipesTable(db);
  return db.prepare('SELECT * FROM recipes ORDER BY builtin DESC, updated_at DESC').all().map((r) => ({
    ...r,
    builtin: Boolean(r.builtin),
  }));
}

export function saveRecipe(db, { recipeId, title, role = 'researcher', tags = '', prompt }) {
  ensureRecipesTable(db);
  const safeId = String(recipeId || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (!safeId) throw new Error('recipe_id is required (lowercase letters, digits, - or _)');
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required');
  const existing = db.prepare('SELECT builtin FROM recipes WHERE recipe_id = ?').get(safeId);
  const tagStr = Array.isArray(tags) ? tags.join(', ') : String(tags || '');
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO recipes (recipe_id, title, role, tags, prompt, builtin, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(recipe_id) DO UPDATE SET
      title = excluded.title,
      role = excluded.role,
      tags = excluded.tags,
      prompt = excluded.prompt,
      updated_at = excluded.updated_at
  `).run(safeId, String(title).trim(), role, tagStr, String(prompt).trim(), existing?.builtin ?? 0, now);
  emitAuditEvent(db, { eventType: 'recipe.saved', actor: 'coordinator', payload: { recipe_id: safeId, title } });
  const saved = db.prepare('SELECT * FROM recipes WHERE recipe_id = ?').get(safeId);
  return { ...saved, builtin: Boolean(saved.builtin) };
}

export function deleteRecipe(db, recipeId) {
  ensureRecipesTable(db);
  const row = db.prepare('SELECT * FROM recipes WHERE recipe_id = ?').get(recipeId);
  if (!row) throw new Error(`Recipe not found: ${recipeId}`);
  if (row.builtin) throw new Error(`Cannot delete built-in recipe "${recipeId}" (you may update its prompt instead).`);
  db.prepare('DELETE FROM recipes WHERE recipe_id = ?').run(recipeId);
  emitAuditEvent(db, { eventType: 'recipe.deleted', actor: 'coordinator', payload: { recipe_id: recipeId } });
  return { recipe_id: recipeId, deleted: true };
}
