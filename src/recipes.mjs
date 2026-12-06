import { emitAuditEvent } from './event-bus.mjs';
import { nowIso } from './kernel/util.mjs';

const BUILTIN_RECIPES = [
  ['security-redteam', '安全红队对抗审计', 'reviewer', 'security, redteam, audit', '从第一性原理做对抗式安全审计：逐一检查路径穿越、命令/参数注入、SSRF/CSRF/DNS重绑定、并发竞态、密钥泄漏与权限边界绕过。按 Critical / High / Medium 输出具体文件行号、复现路径与最小修复补丁。'],
  ['pr-diff-review', '精准代码变更审查 (PR Review)', 'reviewer', 'review, quality, regression', '审查当前仓库/分支的最新代码改动：重点关注边界条件、错误处理遗漏、资源泄漏、向后兼容性及测试缺口。给出按严重度排序的问题清单与可直接落地的修复建议。'],
  ['perf-bottleneck', '性能瓶颈与并发诊断', 'researcher', 'performance, latency, profiling', '分析当前项目的热路径、同步阻塞 I/O、锁竞争、SQLite/查询索引与内存占用风险。输出可量化验证的 Top 5 优化点（包含预期收益与实施复杂度）。'],
  ['test-coverage-gap', '核心路径测试覆盖补全', 'tester', 'testing, regression, edge-cases', '识别当前项目最关键但缺乏自动化测试覆盖的失败分支与并发边界，设计并补充高信噪比单元测试与对抗回归用例，验证全部测试通过。'],
  ['arch-refactor-plan', '架构演进与极简重构提案', 'planner', 'architecture, design, first-principles', '运用第一性原理评估当前架构：找出重复模块、隐式耦合与脆弱状态机，提出一套增量可回退的演进方案，附带明确的分阶段里程碑与验收标准。'],
  ['cn-tech-doc', '中文实战文档与排障手册生成', 'synthesizer', 'docs, runbook, chinese', '基于当前项目源码与实测配置，整理一份清晰简洁的中文工程文档：包含架构图、核心接口、日常命令速查、常见故障定位与回退步骤（全部内容须以真实代码为依据）。'],
  ['sp-brainstorm-spec', 'Superpowers Spec-First Brainstorming', 'planner', 'superpowers, spec, planning', 'Apply Socratic spec-first design before editing code: isolate the user core pain point, list non-negotiable data/security invariants, inspect blast radius via collab_graph, compare 2-3 minimal architectures, and lock clear acceptance criteria.'],
  ['sp-tdd-slice', 'Superpowers Red-Green-Refactor TDD Slice', 'implementer', 'superpowers, tdd, testing', 'Follow strict Red-Green-Refactor TDD: write the smallest failing deterministic test for the target invariant first, verify the failure reason explicitly, write only minimal clean implementation to turn it green, then refactor zero-duplication helpers.'],
  ['sp-root-cause-debug', 'Superpowers Systematic Root-Cause Debugging', 'researcher', 'superpowers, debugging, root-cause', 'Never patch symptoms blindly. Reproduce reliably first, trace backward from the error site to the exact faulty state transition, inspect recent git diffs and telemetry logs, form one falsifiable hypothesis, and check caller blast radius before fixing.'],
  ['sp-verify-before-claim', 'Superpowers Fresh Verification Before Claim', 'tester', 'superpowers, verification, evidence', 'Enforce proof-before-claim: run the full syntax check, test suite, and endpoint/CLI probes AFTER the final edit, capture concrete exit codes, counts, and SHA-256 evidence receipts, and never cite unverified assumptions as passing.'],
  ['gstack-ceo-review', 'Gstack CEO Product & Scope Challenge', 'planner', 'gstack, product, scope', 'Adopt an incisive founder/CEO lens: challenge whether this solves a real daily pain point vs engineering vanity, identify why users skip or abandon the flow today, cut unnecessary ceremonies, and define the highest-leverage 10x product change.'],
  ['gstack-eng-manager', 'Gstack Eng Manager Architecture & Blast-Radius Review', 'reviewer', 'gstack, architecture, review', 'Adopt a battle-tested Engineering Manager review lens: check lock ordering, transaction atomicity, fail-open vs fail-closed boundaries, cross-process races, cleanup guarantees, and multi-hop blast radius across dependent modules and tests.'],
  ['gstack-design-polish', 'Gstack Visual Aesthetics & Motion Polish', 'implementer', 'gstack, ui, aesthetics, css', 'Inspect typography hierarchy, spacing rhythm, WCAG AA dark/light color contrast, keyboard focus states, compact density, zero layout jitter, and smooth responsive state transitions; polish visual craft cleanly without adding runtime dependencies.'],
  ['gstack-release-ship', 'Gstack Pre-Release Privacy, Hygiene & CI Ship Gate', 'tester', 'gstack, release, security, ci', 'Execute pre-release ship checklist: verify clean working tree, grep staged diff for local usernames, private IPs, tokens or credentials, verify version/manifest/docs alignment across README and changelog, run syntax/test gates, and validate CI & Pages deployment.'],
  ['gsd-wave-plan', 'GSD Selective Wave Plan & Work-Order', 'planner', 'gsd, work-order, parallel', 'Decompose the objective into minimal selective execution waves via collab_plan(work_order=true): activate only needed specialty lanes, bind non-overlapping file scopes or isolated worktrees, pin shared_cache_prefix_sha256, and schedule cross-family adversarial verification.'],
  ['daily-session-handoff', 'Cross-Session Compact TOON/Markdown Handoff', 'synthesizer', 'handoff, memory, continuity', 'Persist the durable architectural decisions, verified pitfalls, and next actionable commands via collab_memory_write and generate a token-efficient handoff pack (format="toon") so the next fresh session resumes in seconds.'],
  ['impeccable-ui-craft', 'Impeccable Anti-Slop UI Craft & DESIGN.md Gate', 'implementer', 'ui, design, anti-slop, impeccable', 'Verify or scaffold DESIGN.md via collab-hub design-md first. Eliminate generic purple-pink gradients, eyebrow pill spam, fake href="#" buttons, missing alt/focus-visible states, and verify rendered layout in a live browser plus collab_evidence(action="quality_audit").'],
  ['vibe-coding-openspec', 'OpenSpec Vibe-Coding Engineering Contract & Blast Radius', 'planner', 'vibe-coding, openspec, spec-driven', 'Write SPEC.md via collab-hub vibe-spec before coding. Inspect collab_graph(action="blast_radius"), keep changes small and verifiable with strict error handling, then pass collab_evidence(action="quality_audit", strict=true).'],
  ['humanizer-copy-polish', 'Humanizer Anti-AI-Writing Prose & Copy Polish', 'synthesizer', 'copywriting, humanizer, anti-slop', 'Strip AI prose clichés, hype filler, decorative emoji bursts, and hollow slogans from docs and UI microcopy. Replace vague superlatives with concrete commands, measured numbers, and direct user actions.'],
  ['goldfish-fresh-review', 'Goldfish Zero-Bias Fresh-Context Deliverable Review', 'reviewer', 'review, goldfish, adversarial, quality', 'Review only the written SPEC.md/DESIGN.md, git diff, quality_audit brief, and SHA-256 test receipts with fresh eyes (zero author conversation bias). Reject stubbed catches, dead UI triggers, or unverified claims.'],
];

export function ensureRecipesTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS recipes (
    recipe_id TEXT PRIMARY KEY, title TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'researcher',
    tags TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL, builtin INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );`);
  const now = nowIso();
  const ins = db.prepare('INSERT OR IGNORE INTO recipes (recipe_id, title, role, tags, prompt, builtin, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)');
  for (const [id, title, role, tags, prompt] of BUILTIN_RECIPES) ins.run(id, title, role, tags, prompt, now);
}

export function listRecipes(db) {
  ensureRecipesTable(db);
  return db.prepare('SELECT * FROM recipes ORDER BY builtin DESC, updated_at DESC').all().map((r) => ({ ...r, builtin: Boolean(r.builtin) }));
}

export function saveRecipe(db, { recipeId, title, role = 'researcher', tags = '', prompt }) {
  ensureRecipesTable(db);
  const safeId = String(recipeId || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (!safeId) throw new Error('recipe_id is required (lowercase letters, digits, - or _)');
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required');
  const existing = db.prepare('SELECT builtin FROM recipes WHERE recipe_id = ?').get(safeId);
  const tagStr = Array.isArray(tags) ? tags.join(', ') : String(tags || '');
  db.prepare(`
    INSERT INTO recipes (recipe_id, title, role, tags, prompt, builtin, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(recipe_id) DO UPDATE SET title=excluded.title, role=excluded.role, tags=excluded.tags, prompt=excluded.prompt, updated_at=excluded.updated_at
  `).run(safeId, String(title).trim(), role, tagStr, String(prompt).trim(), existing?.builtin ?? 0, nowIso());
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
