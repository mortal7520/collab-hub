# CollabHub · 从愿景到交付

**目标是让一个人能带着一支会独立思考、能协作交付、会从成败中学习的 AI 团队，持续把任何领域的想法做成有人能用、效果可验证的成果。** 人掌握愿景、方向、审美和重大取舍。团队负责发现机会、制定计划、找人找工具、试作、质疑、纠错、交付和跟踪效果。

判断进步看同一道题。人少做了哪些协调，哪条不同意见具体改变了作品，收件人能否用起来，换到另一个领域后哪项经验还有效。任务完成数、模型票数和对话长度都不能回答这些问题。

## 一个目标怎样走完

```mermaid
flowchart TD
  G["人的意图和授权范围"] --> T["约定成果、使用者、约束和验收办法"]
  T --> P["找出还缺的证据或能力"]
  P --> R["匹配专业方法、成员和可用资源"]
  R --> W["制作与独立挑战"]
  W --> V["有来源的作品版本"]
  V --> C["核验事实、质量和实际可用性"]
  C -->|有缺口| P
  C -->|已验证且在范围内| D["交付并核对实际结果"]
  D --> F["观察使用效果"]
  F -->|新问题| P
  F -->|有复用证据| M["保留或淘汰方法"]
  M --> R
  W -.-> X["留存独立解法和意外发现"]
  X -.->|能解决原题| C
  X -.->|改变目标的建议| G
```

**作品及其来源是共同依据。** 一项委托可以有多个作品版本。每个版本指向实际使用的原件、贡献者和检查结果。问题只存在于相关委托里，指向具体缺口，解决后留下证据。新发现可以保留自己的版本，不必挤进主稿，也不自动取得新授权。主线能交付时无需等所有探索结束。

## 谁决定什么

| 环节 | 负责的决定与边界 | 实现落点及现状 |
|---|---|---|
| 方向和计划 | 人决定为什么做、给谁用、什么不能改变。Codex 负责把目标拆成可验证的成果，并对每次委托收尾 | CLI 和 MCP 已接收目标、草稿和检查方法。跨项目通用的成果约定仍由主控组织 |
| 未解问题 | 先查现有成果。缺证据才调查，缺替代方案才独立试作，已有稿件能过就不再生成 | 本分支的 `core/goal.mjs`、`core/goal-graph.mjs` 从本次回执推导下一步。当前支持开放题和可检查的稿件，尚不能任意拆分子目标 |
| 专业能力与调度 | 先找成熟工作流和工具。按权限、专业表现、资源、费用和可用性选择，保留明确指定的人和路径 | `drivers/`、`core/workflow.mjs` 已有能力筛选和资源限制。本分支允许未启动的自动角色重新选人。跨行业效果和成本的联合比较尚待验证 |
| 独立制作与分支 | 每份交付只有一个收尾责任人。其他成员可以拿另一件成品反驳。证据可以推翻主控，审美不按票数平均 | 本分支保留两份独立原稿、综合稿和依赖关系。原件失效只阻断相关结果。跨任务延续新发现仍需明确选用 |
| 验证与交付 | 可测条件用原件和专业工具核对。关键变更独立跨家族盲审。交付前核对权限和准确对象，交付后读回实际状态 | `core/delivery.mjs`、`adapters/review.mjs`、`core/gates.mjs` 各做一件事。候选、检查通过、确认交付分别记录。目标写作不会直接触发发布 |
| 反馈和传承 | 保存能复验的经验、适用条件及反例。下一次对照效果，失效就退出使用 | 目前生成稿可按项目和方法版本复用失败规则编号。跨领域迁移、用户效果回流和方法淘汰尚未形成通用闭环 |

**贯穿全程的约束**　原任务、版本与回执只有一份权威记录。重复请求只查原结果。送达不明先核原编号，权限不足保留原因，不静默换人重发。越出委托范围的发现只做建议。项目间通过获准使用的作品和方法协作，默认不共享原始私料、会话或权限。

## 用一个反例验整条路径

给一段老手艺人的口述，让新手学会辨料。一个人做示范稿，另一个独立做盲听练习。发现一段录音归错了人，引用它的作品要暂停，来自独立照片的对照表仍可用。用没见过的材料让新手实际辨认，才知道他学会没有。若盲听更有效，记录适用材料和失败条件，下次换一门手艺再试。若有人发现维修诊断更有价值，留一份样品供人决定新方向，照常完成原委托。

这是目标架构的验收场景。本分支已有的可复现行为见 [目标检查](goal-checks.md) 和 [目标测试](../test/goal.test.mjs)。尚未验证真实学员效果。

## Implementation boundaries

CollabHub uses Node.js with no runtime npm dependencies. The product flow above maps to the layers below. Multiple stages can share one process. New responsibilities do not require new services.

## 1. System-Wide Division of Labor (Zero Overlap)

| Layer | Responsibility | Authoritative Tools | Explicitly Out of Scope |
|---|---|---|---|
| **1. Isolated Bot & OS Sandbox Layer** | Persistent named bots, `@name` group chat, remote/mobile encrypted control, and OS-enforced filesystem/network isolation | `leepokai/Codync`, Windows `@anthropic-ai/sandbox-runtime` (`srt-win.exe` WFP+SID), WSL `bwrap`/`unshare` | No duplicate chatroom inside CollabHub; no fake env-var-only sandboxes |
| **2. Host Auto-Activation Layer** | Automatic hooks, safety guards, and read-only multi-vendor panels in every CLI/Desktop agent | `cc-safety-net`, `deliberation`, `openai/codex-plugin-cc`, unified `collab-hub` MCP + hooks | No duplicate MCP registrations or split dev/release versions per host |
| **3. CollabHub Control Plane** | Durable SQLite state machine, owner-PID-safe reconciler, real git worktree + mail-lease parallelism, bounded `<=2` CI loop, cross-family blind review, scoped local delivery | `core/`, `drivers/`, `adapters/`, `surface/`, `bin/` | No zero-sample Bandit black-box router; no proxy wrappers around native MCP tools |
| **4. Native Local Capability Organs** | GUI automation, logged-in browser, web search/crawl, writing/fact-lock, cloud notebooks | Direct host MCP/CLI: `CuaDriver`, `EgoLite`, `WebSearchCrawl`, `WriteHub`, `UltraToolkit`, plus bounded `muse-tools` | Never wrapped behind redundant CollabHub RPC proxies |

## 2. Repository Directory Map

```text
core/       Pure control-plane kernel (config, db, gates, proc, sandbox, tools, runtime, reconcile, workflow, import-v7)
drivers/    External engine transports (index dispatcher, cli, dsh, muse, cloud)
adapters/   Real OSS tool integrations (vcs, mail, diff, review)
surface/    Thin interfaces (mcp [6 tools], http, http-routes [10 routes], hooks, ui.html, ui.js)
bin/        CLI entrypoint (collab-hub.mjs, cli-commands.mjs, collab-hub-hud.cmd)
scripts/    Structural quality gate (check-budget.mjs) and single-source host manifest generator (sync-hosts.mjs)
```

## 3. Core Invariants (Six Hard Laws)

1. **Scoped local operators** bind exact delivery objects to the installed host and record each attempt once. See [SECURITY.md](../SECURITY.md).
2. **Single-Agent Default, Real Parallelism on Disjoint `file_sets`:** Parallel execution creates isolated git worktrees and acquires/releases `mcp-agent-mail` file leases in `try/finally`.
3. **Bounded CI (`MAX_CI_ROUNDS = 2`):** Round 3 always stops in `needs_human`.
4. **Cross-Family Blind Review:** Author is derived server-side (`task_id` / branch / git metadata) and pinned members never silently fail over across model families.
5. **Owner-PID-Safe Durable Execution:** Tasks/steps stamp `owner_pid + owner_pid_start_time` so `:5290` reconciler never kills live sibling MCP/CLI children; remote `dispatched` tasks re-attach by `external_id` without tripping crash circuit breakers.
6. **Zero Consumer OAuth Proxying:** Official local CLIs and API-key-only Magpie gateway only.

## 4. Route receipts, blind review preference, memory caps, and delegate status

Official Codex CLI turns pin `gpt-6.3-astra` via `CODEX_PINNED_MODEL` on all fresh
turns and add `model_reasoning_effort="xhigh"` only for fresh `review` turns when
the [Astra review opt-in](agy-neon.md) is enabled. Resume turns (`sessionId` set)
never force `--model` or reasoning effort (`requested: { model: null, effort: null }`).
Codex responses expose `model_route` (`requested`, `observed`, `verification`) on
`steps[].output` and executed Codex blind reviews. `observed` records only
structured `turn.completed` metadata (`model`, `reasoning_effort` or
`model_reasoning_effort`); missing metadata yields `verification: "unknown"` with
no text or thread-default inference. An explicit model mismatch yields
`verification: "mismatch"` and fails closed with `MODEL_MISMATCH` without retries
or cross-engine failover. Large Codex receipts retain route metadata and session ID
with `_truncated` and a text excerpt.

For new tasks, `constraints.engine_input_version = 2` hashes the driver, resolved
Codex request (matching actual fresh vs resume argv, plus resume session ID when
present), full prompt digest, intent, round, and member. Changing the resolved
route invalidates that step's cache. A persisted output session from the same completed step does not convert it into a new resume request. Existing v1 tasks retain their original hash
scheme so upgrades never replay completed turns against a different engine or
backfill missing observations. Bound remote jobs still reattach.

**Auto blind review preference:** When `reviewerMember` is `"auto"`, blind review
prefers an available, eligible `codex` reviewer for non-`openai` authors only,
preserving explicit reviewers, cross-family separation, and standard availability
checks (cooldowns, `needs_auth`, offline streak, disabled, or non-reviewer role).

**Local parallel memory cap:** New `parallel_disjoint` plans with local workers
cap `max_concurrency` using `os.freemem()` (`< 2 GiB` -> `1`, `< 4 GiB` -> `2`,
otherwise the existing max) and expose the decision in `plan.memory_cap`. Remote-only
batches (including asynchronous DSH) preserve full capacity, lower requested caps are never raised, and existing
persisted batches, mail leases, and the 2-round CI loop remain unchanged.

**Delegate JSON compatibility:** callers that previously used `ok` to check only
worker completion must now read `implementation_completed`. `ok` requires all
workers complete *and* every requested review stage to finish (`prepared` by
default, `executed` with `--execute-review`). `review_status` may also be
`not_started`, `pending`, `failed`, or `partial` for mixed batches. Successful
review entries identify the task and the pinned base and head SHAs. `executed`
means text was returned, including a possible rejection; it is not approval.
`merge_ready` remains false: `merge_status` is `blocked` without a completed
review and `unverified` afterwards. Neither text nor a Weave preview grants
permission. Check findings and CI against the revisions before requesting the
installed local merge policy.
