# CollabHub · 一个目标，一支能接力的专业团队

一个人提出愿景，团队把它做成可使用、可追溯、效果可检验的作品。换一个领域或换一批成员，已经做对的部分仍然有用。人决定方向与止损、审美与价值取舍、不可逆的外部承诺。团队承担调研、分工、制作、质疑、返工、验收、交付与跟踪。已经明确的决定沿用一次，不让人反复确认、传话或盯屏。

**判断架构好坏只问四件事。** 团队能否自己组织工作？哪条独立判断真正改变了成品？失败后能否从有效成果继续？下一次能否做得更好？

## 主干 · ④ 作品有来历，② 按问题组队，⑥ 给意外发现留分支

```mermaid
flowchart TB
  H["人决定愿景、取舍和边界"] --> G["目标契约 · 成果、验收条件、预算和止损线"]
  G --> P["尚未满足的条件"]
  A["作品版本及支持或推翻它的证据"] --> P
  P -->|能力、资源、租约| W["认领与隔离执行"]
  W -->|独立制作| A
  W -->|新发现| F["独立预算的探索分支"]
  F -->|保存来源与可检验增量| A
  A --> V["客观核验与跨家族独立证伪"]
  V -->|反例或证据缺失| P
  V -->|满足契约且在范围内| D["交付并核对实际结果"]
  D --> R["真实使用效果和关键选择"]
  R -->|修正或新问题| P
  R -->|复用、降权或退出| M["方法和资源选择"]
  M --> W
  F -.->|改变方向或价值取舍| H
```

这张图描述工作怎样反复。**无环的是版本依赖。** 初稿 A1、针对 A1 的反例 E1、引用 A1 和 E1 的改稿 A2 是三个不可变对象。A2 要重新验证。若一段采访归错了人，只重查依赖它的结论，来自独立照片的证据仍然有效。无须让新成员翻聊天记录寻找正确版本。

### 五条设计原则

1. **人的注意力稀缺。** 对人只呈现进展、有价值的分歧、可用成品与值得保留的发现。日常质量检查交给团队。缺权限如实停在相应动作，其他工作继续。
2. **共同事实落在作品和证据上。** 记录内容摘要、原件引用、父版本、贡献者与工具或技能版本。可复验的原件留在所属项目，引用不扩大读取范围。摘要不能证明作者、内容正确或获得授权。
3. **先独立，后比较。** 关键解法彼此隔离。独立挑战者看原题、验收条件与必要原件，隐藏作者身份、会话和先前结论。以能复现的反例改变方案，保留少数意见与取舍依据。
4. **缺口驱动局部接力。** 每个问题对应具体条件和作品版本。一次有效认领只产生一次有效提交，过期写入不得覆盖新结果。能力失效或预算用尽，只处理对应缺口。主线交付无需等待无关探索。
5. **由真实结果筛选方法。** 记录适用条件、收益、代价、反例和观察时间。无收益、过期或失效的方法退出默认选择，保留历史以便核验和恢复。探索有独立上限，不能透支主线或自行改变目标。

自然界给出的启发落实为可否证的选择。局部损伤应只影响有依赖的部分，多样性应产生能改变作品的独立反例，有限资源应流向经验证更有效的方法。任一机制若只增加角色、对话和等待，就应删减。

## 内核只有四项职责

| 职责 | 持久事实与约束 | 现有落点 |
|---|---|---|
| 目标契约 | 成果、使用者、验收条件、预算、时限、止损和外部边界。修改条件要保留原约定 | [目标](../core/goal.mjs) |
| 作品证据图 | 作品内容与来历、支持与反证、版本依赖、分支根和可保留的片段 | [作品图](../core/goal-graph.mjs)和[候选核验](../core/candidates.mjs) |
| 耐久问题循环 | 缺口、认领、租约、幂等请求、检查点和恢复。数据库提交与外部动作分开核对 | [SQLite](../core/db.mjs)、[请求](../core/run-request.mjs)、[恢复](../core/reconcile.mjs)和[工作流](../core/workflow.mjs) |
| 验证与边界 | 证据绑定准确版本，执行前检查目标和权限，执行后按原编号读回 | [作品检查](../core/delivery.mjs)、[独审](../adapters/review.mjs)和[操作边界](../core/gates.mjs) |

表中链接指向现有实现的起点。通用契约、任意媒体版本、原子认领和效果学习分别按下文阶段验收。领域规则、模型特例、行业提示词与 Git 操作留在内核之外。

### 六个可替换的子系统

| 子系统 | 要求（Spec） | 事实（Status） |
|---|---|---|
| 目标 | 将愿景转成可验证条件、约束、预算 | 已满足的条件、尚缺的依据、停止原因 |
| 协作 | 问题、能力要求、独立性和写入范围 | 当前认领、持有者、进度、反例与交接 |
| 作品 | 类型、原件引用与版本依赖约定 | 已有内容、来源、分支与受影响版本 |
| 能力 | 专业工作流、工具、技能、版本化验证器 | 可用性、检查证据、适用情形与局限 |
| 资源 | 成员、设备、账户、费用和时限约束 | 真实可执行能力、可用容量、限流和消耗 |
| 学习 | 选用、衰减、退出及再评估条件 | 外部结果、效用、置信度及淘汰原因 |

每项要求可以被核对，运行结果不能反过来悄悄降低标准。插件读取最少必要输入，写回带来源的结果，替换插件时保留旧版本及证据。先用同进程模块和现有 SQLite，无须为六项职责各起一个服务。

## 运行时如何接手

从同一项目和请求标识回读原契约，先找已完成的版本和检查，再找仍在执行或送达不明的动作。没有记录的旧字段保持未知。CLI 和 MCP 共用判断，轮询只读。恢复时遵守指定成员、资源与授权，已绑定的远端任务只核原编号。发生超时不推断未送达。重启客户端不会自动重派、重发或删除原件。

| 证据 | 能作出的判断 | 仍需分辨 |
|---|---|---|
| 原件与版本可查 | 有草稿或候选 | 是否符合条件 |
| L1 客观核验 | 通过特定的事实、格式、运行或领域检查 | 未覆盖的语义、归因与风险 |
| L2 独立证伪 | 不同家族根据原件指出反例或给出有依据的结论 | 审查运行完成与结论通过要分别核对 |
| 目标端读回 | 对应版本已送达 | 使用者能否用、结果是否有效 |
| L3 真实观察 | 使用效果或人的关键取舍已有依据 | 未观察到的效果仍待观察，不能由模型代填 |

交付缺口包括尚缺实现、尚缺验证、尚缺独审、尚缺读回。检查失败只让相应版本回到问题循环。分支能满足原条件时用同一标准比较，改变目标时保留备选。领域案例与当前参数见[目标检查](goal-checks.md)。

## 交付次序与验收

每关先核对可复用实现，删去重复路径，记录同题前后结果、旧数据兼容性、代码量和回退办法。前一关的真实结果与减法均可复验后再进入下一关。测试通过提供工程证据，阶段通过还需要真实成果。

| 阶段 | 本关要证明的事 | 通过条件 |
|---|---|---|
| Stage 0 · 收敛 | 从可运行版本建立一条可以接力的主干 | 原进程退出，新的 CLI 和 MCP 对同一真实目标读出一致的作品、证据、缺口和交付情况。旧记录可读，内核缩减或有明确预算。全量盘点分支和工作树，预览、回收、恢复可复验且零误删。本关不升级生产、不增界面或模型适配 |
| Stage 1 · 自主恢复 | 按契约认领问题，原子保留成果与检查点 | 在隔离环境给真实长任务注入两次不同失败，团队无人接力完成交付，保全有效原件，不重复副作用 |
| Stage 2 · 独立创造 | 在非软件工作中验证异议、探索和三级验证 | 可指出哪份跨家族独立反证推翻初案，哪份受预算约束的分支增加了可用成果，保留前后版本、采纳理由与实际效果 |
| Stage 3 · 持续进化 | 用真实反馈改善下一次选择 | 双轮陌生事业盲测，第二个相近新题质量持平或更好，耗时、返工和人工介入实测下降，原来为零的保持零。展示失效方法退出与超出初衷的高价值方案 |

第一轮由一句陌生事业愿景到可使用成品，第二轮只换相近新题，事前固定质量标准与计时口径。分别观察**集体智慧**改变了哪份作品、**自主协作**完成率和有效成果保留率、**专业能力**能否在新领域首件交付、**资源调度**的总时延与每次成功交付成本（含失败消耗）、**持续进化**减少的返工、**释放人的精力**节省的协调次数和时间。两轮都区分日常接力与人的关键选择。

## 现行集成与兼容约定

Node.js 运行时不增加 npm 依赖。以下四层描述已有工具的分工，和上文四项内核职责分别演进。

## 1. System-Wide Division of Labor (Zero Overlap)

| Layer | Responsibility | Authoritative Tools | Explicitly Out of Scope |
|---|---|---|---|
| **1. Isolated Bot & OS Sandbox Layer** | Persistent named bots, `@name` group chat, remote/mobile encrypted control, and OS-enforced filesystem/network isolation | `leepokai/Codync`, Windows `@anthropic-ai/sandbox-runtime` (`srt-win.exe` WFP+SID), WSL `bwrap`/`unshare` | No duplicate chatroom inside CollabHub; no fake env-var-only sandboxes |
| **2. Host Auto-Activation Layer** | Automatic hooks, safety guards, and read-only multi-vendor panels in every CLI/Desktop agent | `cc-safety-net`, `deliberation`, `openai/codex-plugin-cc`, unified `collab-hub` MCP + hooks | No duplicate MCP registrations or split dev/release versions per host |
| **3. CollabHub Control Plane** | Durable SQLite state machine, owner-PID-safe reconciler, real git worktree + mail-lease parallelism, bounded `<=2` CI loop, cross-family blind review, scoped local delivery | `core/`, `drivers/`, `adapters/`, `surface/`, `bin/` | No zero-sample Bandit black-box router; no proxy wrappers around native MCP tools |
| **4. Native Local Capability Organs** | GUI automation, logged-in browser, web search/crawl, writing/fact-lock, cloud notebooks | Direct host MCP/CLI: `CuaDriver`, `EgoLite`, `WebSearchCrawl`, `WriteHub`, `UltraToolkit`, plus bounded `muse-tools` | Never wrapped behind redundant CollabHub RPC proxies |

## 2. Repository Directory Map

```text
core/       Control plane and existing domain integrations (config, db, gates, proc, sandbox, tools, runtime, reconcile, workflow, import-v7)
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
