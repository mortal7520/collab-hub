<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/logo-light.svg" />
  <img src="./docs/assets/logo-light.svg" alt="CollabHub v8.0" width="320" />
</picture>

<p><strong>同时指挥 Claude Code、Codex、Gemini 和 Cursor 写代码 —— 模块化可拆卸微内核、独立分支审 Diff、硬上限防烧钱、零运行时 npm 依赖。</strong></p>

<p>
  <a href="https://mortal7520.github.io/collab-hub/?lang=zh"><strong>在线打开交互沙箱</strong></a> |
  <a href="#30-秒快速上手"><strong>30 秒快速上手</strong></a> |
  <a href="#适合谁用"><strong>适合谁用</strong></a> |
  <a href="https://mortal7520.github.io/collab-hub/cockpit.html?lang=zh"><strong>6 标签 Cockpit 演示</strong></a> |
  <a href="./README.md"><strong>English</strong></a>
</p>

<p>
  <a href="https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml"><img src="https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml/badge.svg" alt="跨平台 CI 矩阵 (Ubuntu + Windows | Node 24/26)" /></a>
  <a href="https://mortal7520.github.io/collab-hub/?lang=zh"><img src="https://img.shields.io/badge/在线体验-可交互演示沙箱-0ea5e9?style=flat" alt="在线体验" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/运行时_npm_依赖-0-10b981?style=flat" alt="零运行时依赖" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-334155?style=flat" alt="MIT 开源协议" /></a>
</p>

<br/>

<a href="https://mortal7520.github.io/collab-hub/?lang=zh">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/v6-hero-workbench-dark-zh.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/v6-hero-workbench-zh.png" />
    <img src="./docs/assets/v6-hero-workbench-zh.png" alt="CollabHub Diff 优先多 Agent 工程工作台" width="100%" />
  </picture>
</a>

<p><sub>点击上方截图即可在浏览器里免安装体验完整沙箱（可直接批准闸门、跑污点扫描、触发全舰队急停、从历史检查点分叉并随时一键重置）。</sub></p>

</div>

---

## 从 CLI 和桌面端发起会话

用 `collab-hub session providers` 查看已安装的命令和支持的参数。加 `--check-login` 可用 Codex 或 Claude 的官方命令核对所选运行环境与配置目录的登录状态，AGY 当前缺少独立登录状态命令，会返回 `unsupported`。在项目内运行 `collab-hub session create --provider agy --dir . --prompt "检查发布说明"`，返回引擎自己的会话 ID。用 `session resume --provider agy --dir . --session-id ID --prompt "再检查命令示例"` 可以接着工作。重试同一轮时使用相同的 `--request-id`。Windows 默认启动本机程序，需要指定 Linux 账号时使用 `--runtime wsl`。

写代码时在关联工作树使用 `--intent implement` 并批准返回的请求。独立审核时，把含 `spec`、`diff`、`evidence` 三个字符串字段的 JSON 管道传给 `collab-hub session review --provider claude --dir .`。首次响应包含审查结论，随后可按请求 ID 查回执。桌面端已连接的 MCP 客户端可通过 `collab_dispatch` 的 `session_action` 发起相同操作。查看各家桌面侧栏本身的会话控制能力，用 `collab-hub session providers --surface desktop`。

要接入另一个账号或兼容 CLI，在操作者的 `integrations.json` 的 `cliSessionProviders` 下添加条目。例如命名为 `review-team`，把 `protocol` 和 `command` 设为 `claude`，把 `profile_dir` 指向已登录 Claude 配置目录的绝对路径，然后使用 `--provider review-team`。本机 Codex 和 Claude 支持这种账号选择。兼容 ACP 的程序可用 `protocol: "acp"` 注册自己的命令。各引擎实际支持的模式可用 `session providers` 查看。

持续会话支持把项目约定和每轮任务分开传入。例如在 PowerShell 中运行：

```powershell
'{"stable":"保持已有导出接口","dynamic":"这一轮检查 CLI"}' | collab-hub session create --provider agy --dir . --context-stdin --prompt "列出涉及的文件"
```

续聊时用 `session resume --session-id ID` 传同一份约定。CollabHub 会省略已发送的部分。会话压缩后，可在 JSON 中设置 `"reanchor":true` 重发完整约定。回执中的 `sent_bytes` 是本轮实际发送的提示词字节数。

## 三步看懂 CollabHub

CollabHub 是一个**本地优先的多 Agent 工程工作台与 MCP 控制平面**，后端仅用原生 Node.js（`>= 24.10.0`，零第三方 npm 运行时依赖）。不用换账号、不用迁 API Key，直接把你手头已有的编程助手管起来。

| | 步骤 | 你得到的体验 |
| :---: | :--- | :--- |
| **01** | **接入现有助手** | 一键扫描并连接 Claude Code、Codex、Antigravity、Cursor、Windsurf、VS Code、Cline、OpenCode、Gemini CLI 与 Ollama，保留原有登录态。 |
| **02** | **独立分支干活** | 每个任务自动分配独立 Git worktree 分支，配齐行级 Diff 审查、防删改测试断言体检，以及合入前只读 `git merge-tree` 冲突预演。 |
| **03** | **按规模渐进治理** | 日常 1 到 3 个助手走零仪式快车道（90 秒出活）；扩展到 30 乃至 3,000 逻辑体时，自动开启告警聚簇批审、预算硬封顶与跨家族盲测竞技场。 |

---

## 30 秒快速上手

仅需 **Node.js `>= 24.10.0`** 与 Git，无需安装任何数据库或第三方运行时依赖。

```bash
# 方式 1：免克隆直接试跑
npx -y github:mortal7520/collab-hub dashboard
```

如果你打算长期接入本地 IDE / CLI 的 MCP 与钩子：

```bash
# 方式 2：克隆一次并启动本地工作台
git clone https://github.com/mortal7520/collab-hub.git
cd collab-hub
npm start
```

浏览器打开 **`http://127.0.0.1:5290`**。空白数据库首次进入会直接展示 **3 步首启引导台**：
1. **自动扫描并接入已装 AI 工具**（改写任何配置前自动留存 `.bak` 备份）。
2. **索引当前仓库并开启默认安全闸门**（立刻获得模块依赖图与改前影响面分析）。
3. **一键进入交互演示沙箱（`?demo=1`）**，先看真实多 Agent 协作跑起来的样子。

习惯命令行？直接运行 `npm run setup -- --confirm` 一键配置客户端、`node bin/collab-hub.mjs tui` 打开 24-bit 真彩终端工作台，或 `node bin/collab-hub.mjs --help` 查看精简帮助。

当 WSL 无法取得 Windows 数据库的 SQLite 读锁时，TUI 和 HUD 可以读取 Windows 原生 Node.js 生成的私有快照，包含 WAL 中已提交的数据。原生读取不可用时，终端会标注当前显示的是较早的检查点。若 Windows Node.js 装在自定义位置，可以将 `COLLAB_HUB_WINDOWS_NODE` 设为 WSL 中看到的可执行文件路径。

---

## 适合谁用

- 同时开着 **3 到 10 个 Claude Code / Codex / Gemini 窗口**，经常忘了谁卡在审批或登录接管。
- 两个助手同时改同一个核心文件，**静默互相覆盖代码**，合并时满屏冲突。
- 走开十分钟，某个陷入死循环的 Agent **一口气烧掉几十美元 Token**。
- **MCP 服务清单、`AGENTS.md` / `CLAUDE.md` 和 Skills** 在 14 个客户端间各自漂移、反复踩坑。
- 想把协作规模从 **3 个日常助手扩到 30 或 3,000 个**，但不想被 1% 的审批风暴拖垮注意力，也不信“模型自吹代码没问题”。

**兼容 14 款主流客户端与 4 大开放协议**：Claude Code、Claude Desktop、Codex、Antigravity、Cursor、Windsurf、VS Code、Cline、Roo Code、OpenCode、Zed、Kiro、Gemini CLI、Ollama；原生支持 **MCP (`2026-07-28`)**、**ACP v1 (`JSON-RPC 2.0 NDJSON`)**、**AG-UI `1.0` (`RFC 6902 SSE`)** 与 **A2A `v1.0.1`**。

---

## 核心能力一览

### 1. Diff 优先分支评审与安全合并队列
不用在几千行终端日志里大海捞针。每个隔离分支的真实改动直接进 `@pierre/diffs` 双栏/单栏语法高亮审查台，支持挂在具体代码行上的返工批注、自动扫描是否偷偷跳过/弱化测试断言、执行中途无中断加塞纠偏、历史检查点一键分叉，以及合并前零副作用 `git merge-tree` 冲突预演与串行验真合入。

### 2. 实时费用账本、Prompt 缓存火焰图与硬预算封顶
纯本地统计跨客户端真实消耗与 Prompt 缓存省下的金额（仅读元数据，零提示词外传）。支持给单批任务和单个 Agent 设月度美元硬上限，触达即自动暂停，杜绝失控空烧。

<p align="center">
  <img src="./docs/assets/v6-studio-zh.png" alt="CollabHub 用量与设置 — 7 天 Token 流向桑基图、助手完成率与预算硬封顶" width="100%" />
</p>

### 3. 零密钥泄漏 MCP Hub 与跨端 Skills / Rules 同步
统一纳管 14 款客户端的 MCP 服务、`SKILL.md` 技能目录与多方言规则文件（`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `.cursor/rules/*.mdc` / `.windsurfrules`）。同步前必出 Dry-Run 差异预览与 `.bak` 备份，自动拦截明文密钥，并通过 Meta-MCP 懒加载路由避免几十个工具塞爆上下文。

### 4. 《AI 管理学（3 → 3,000 Agent）》渐进式治理与盲测竞技场
治理重量严格匹配当前规模，绝不给小任务加无谓流程税：
- **一级（1 到 3 个助手）**：零仪式快车道（`TFVA <= 90s`，流程税 `< 15%`）。
- **二级（4 到 30 个助手）**：高危动作自动风险分级、文件冲突预警。
- **三级（30 到 3,000 逻辑体）**：单事务 WAL 批写 + `O(clusters)` Canvas2D 舰队全景图、1% 升级风暴按根因聚簇批量拍板、一键 **全舰队急停重思**、5 条不可覆盖的宪法红线、CaMeL 数据/控制流污点检测、防模型自批的 HMAC-SHA256 修订绑定审批、把人工判断固化为可执行约束的三级制度编译器，以及 **确定性验真优先于投票（`T0 > T1 > T2 > T3`）** 的跨家族盲测竞技场。

<p align="center">
  <img src="./docs/assets/v6-governance-light.png" alt="CollabHub AI 管理学与零信任治理工作台" width="100%" />
</p>

<details>
<summary><strong>展开查看更多界面：3,000 逻辑体暗黑全景、缓存命中火焰图、空间拓扑与影响面爆炸半径</strong></summary>
<br/>
<p><img src="./docs/assets/v6-fleet-dark.png" alt="CollabHub 3,000 逻辑体分层舰队全景与四协议总线（暗黑主题）" width="100%" /></p>
<p><img src="./docs/assets/v6-ops-flamegraph-light.png" alt="CollabHub Prompt 缓存命中火焰图、文件交接作战室、预算例程与结果微应用" width="100%" /></p>
<p><img src="./docs/assets/v5-spatial-topology.png" alt="CollabHub 空间拓扑图（MIT Dagre Web Worker）" width="100%" /></p>
<p><img src="./docs/assets/v5-blast-radius.png" alt="CollabHub 1-2 跳依赖影响面分析" width="100%" /></p>
<p><img src="./docs/assets/v5-dsm-preflight.png" alt="CollabHub 文件碰撞矩阵与只读合并预演" width="100%" /></p>
</details>

### 5. 留在你顺手的界面里 —— Web、桌面聊天框、IDE 与终端全覆盖
- **桌面对话内嵌驾驶舱（SEP-1865 MCP App）**：在 Antigravity、Claude Desktop、Codex Desktop 侧栏直接操作 6 标签驾驶舱。
- **24-bit 真彩终端 TUI 与 `<3 ms` 状态条**：`node bin/collab-hub.mjs tui` 与零 Node 开销终端状态条（`bin/collab-hub-hud.cmd`）。
- **IDE 侧栏与浏览器伴侣**：开箱即用的轻量扩展位于 [`extensions/`](./extensions/)。

### 6. 模块化、可拆卸与五维可审计微内核
16 个核心与治理能力包及 11 个外部能力插槽统一声明在不可变清单 [`modules.json`](./modules.json) 中，全仓 `0` 循环依赖、内核/模块单文件严格 `<= 400` 行，并强制执行 **静态配置与动态状态读写分离（Spec vs Status）**：
- **一键拔插与无损热替换**：通过 `node bin/collab-hub.mjs module disable|enable|swap` 或环境变量 `COLLAB_HUB_DISABLE_MODULES` / `COLLAB_SLOT_*` 即可停用或替换任意组件，不污染受 Git 跟踪的 `modules.json`，巡检与构建自动降级为 `DETACHED` 且零误报红灯。
- **五大治理支柱开箱即用**：防篡改 RFC-8785 + Ed25519 哈希链审计账本（`audit-ledger`，兼容 `Agent Trace v0.1.0`）、五章拓扑故事线审查（`review-lens`）、`node:sqlite` `setAuthorizer` 表级权限校验与确定性种子仿真（`doctor-dst`）、`VACUUM INTO` 影子金丝雀与陈旧 `-wal` 隔离回滚（`canary-upgrader`），以及 `CPVP / PCMA / TEFI` 效能核算（`perf-optimizer`）。

---

## 为什么快得离谱又足够克制

服务端坚持 **0 个第三方运行时 npm 依赖**（纯 `node:sqlite` + `node:http` + 原生 `zstd`/`br` + `node:crypto`），热路径只读双键缓存；前端彻底清除 `EPL-2.0`（`elkjs`）与四大重型图表库，改用纯 MIT/ISC 栈（`@dagrejs/dagre` Web Worker、HiDPI Canvas2D `d3-force`/`d3-quadtree`、`d3-sankey`、`d3-hierarchy` 与精简 Shiki 主题）。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/benchmarks-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/benchmarks-light.svg" />
    <img src="./docs/assets/benchmarks-light.svg" alt="CollabHub v6.0 实测速度与体积对比（对比 v5.0）" width="100%" />
  </picture>
</p>

| 实测指标 | `v6.0.0` 实测结果 | 说明 |
| :--- | :--- | :--- |
| `GET /api/overview` | **`0.19 ms`** 热 `br` / **`0.13 ms`** `ETag 304` / **`25.1 ms`** 冷请求 | 双键 SQLite 快照缓存，线缆 `46.4 KB`（较 v5 降 `90.7%`），保留 `no-store` |
| `GET /api/doctor` | **`0.23 ms`** 热响应 | 外部探针并发非阻塞 SWR |
| 前端产物（`public/dist/`） | **`2.83 MiB`** raw / **`0.55 MiB`** Brotli（`37` 文件） | 较 v5（`8.68 MiB`）瘦身 `67.4%`，100% 宽松 MIT/ISC 协议 |
| CLI `--version` 冷启动 | **`32.1 ms`** 中位数 | 懒加载子命令 + `module.enableCompileCache()` |
| `3,000` 逻辑体 WAL 批写 | **`15.7–18.3 ms`** 入库 / **`0.05–0.16 ms`** 集群汇总 | 单事务 `BEGIN IMMEDIATE` + `O(clusters)` 聚合 |
| 根项目运行时 npm 依赖 | **`0`** | 纯原生 `Node >= 24.10.0` |

---

## 横向对比

| 能力维度 | 多个终端 / tmux | 单一 IDE 助手 | 云端 Agent 平台 | **CollabHub v6.0** |
| :--- | :---: | :---: | :---: | :---: |
| 直接复用本地 Claude Code / Codex / Cursor / Ollama 账号 | 支持 | 仅单个 | 不支持 | **全支持（14 款）** |
| 独立 Git worktree + 行级 Diff 审阅 + 合并前冲突预演 | 手动 | 部分 | 需传代码上云 | **本地开箱即用** |
| 跨工具硬预算封顶 + Prompt 缓存命中火焰图 | 无 | 单工具 | 云端计费 | **本地跨工具实测** |
| 零密钥 MCP Hub + 跨客户端 Skills / Rules 同步 | 无 | 无 | 无 | **内置（`.bak` 兜底）** |
| 渐进式治理（1-3 快车道 -> 3,000 逻辑体舰队） | 无 | 无 | 部分 | **内置 + CaMeL 防线** |
| 运行时 npm 依赖 / 外部数据库需求 | 无 | 重型 IDE | 云端 SaaS | **`0` 依赖 / 内置 SQLite** |

---

## 深入参考与技术细则

<details>
<summary><strong>57 个 MCP 工具（4 档省上下文配置：micro 6 / core 16 / cockpit 36 / full 57）</strong></summary>

支持按需选择 `--profile micro`（6 个极简核心工具 + 按需懒加载）、`--profile core`（16 个工具）、`--profile cockpit`（36 个工具，推荐默认）或 `--profile full`（57 个工具），兼容 stdio（`node bin/collab-hub.mjs mcp --profile cockpit`）与 Streamable HTTP（`http://127.0.0.1:5290/mcp`）。

| 分组 | 工具清单 |
| :--- | :--- |
| **指挥与智能路由** | `collab_cockpit`, `collab_roster`, `collab_plan`, `collab_dispatch`, `collab_poll`, `collab_poll_batch`, `collab_tasks`, `collab_cancel`, `collab_task_reconcile`, `collab_cooldown`, `collab_record_handoff`, `collab_agent_register`, `collab_agent_list`, `collab_agent_remove`, `collab_agent_discover` |
| **分支隔离与合并队列** | `collab_worktree_create`, `collab_worktree_review`, `collab_worktree_verify`, `collab_worktree_merge`, `collab_worktree_cleanup`, `collab_worktree_comments`, `collab_merge_queue` |
| **双图影响面、质量与记忆** | `collab_graph`（PageRank / 爆炸半径 / 架构体检）, `collab_evidence`（质量门禁 / `DESIGN.md` / `SPEC.md` / 验真存证）, `collab_memory_write`, `collab_memory_search`, `collab_memory_list`, `collab_session_search`, `collab_handoff_pack`, `collab_artifacts` |
| **AI 管理学、盲测与运维（v6）** | `collab_approvals`（闸门 / 1% 升级聚簇 / 急停重思 / 宪法红线 / CaMeL 污点 / HMAC 修订绑定）, `collab_consensus`（投票 / 盲测竞技场 / 真值天梯）, `collab_triggers`（事件规则 / 文件交接作战室 / 预算例程 / 结果微应用）, `collab_usage`（实时用量 / 上下文压缩 / 缓存火焰图 / 3,000 舰队 / 四协议状态）, `collab_evolve`（自进化 / 三级制度编译 / 规则腐化审计 / dogfood） |
| **生态枢纽与编排** | `collab_mcp_hub`, `collab_mcp_find_tools`, `collab_mcp_call_tool`, `collab_skills_hub`, `collab_room`, `collab_budget`, `collab_webhooks`, `collab_playbook_run`, `collab_workflow_run`, `collab_workflow_resume`, `collab_batch_report`, `collab_recipes`, `collab_metrics`, `collab_doctor`, `collab_self_check`, `collab_self_heal`, `collab_lessons`, `collab_repo_pack`, `collab_ast_search`, `collab_beads`, `collab_doc_to_md` |

</details>

<details>
<summary><strong>CLI 子命令、四协议端点与本地安全边界</strong></summary>

在项目目录运行 `collab-hub arch-health --dir .` 可检查尚未提交的依赖变化。通过 MCP 调用 `collab_graph` 的 `arch_health` 时，传入 `project_dir` 会读取工作树；只传 `project` 会读取已保存的资产图。`dependency_graph_source` 标明数据来源，`dependency_graph_truncated` 表明扫描或查询上限是否截断了结果。

- **高频 CLI**：`dashboard`（`npm start`）、`setup --confirm`、`module status|verify|enable|disable|swap|pack-bundle|review-lens|audit-verify|canary-upgrade|roi`、`tui`、`cockpit --dock`、`hud`、`glance`、`quality --strict`、`arch-health`、`dogfood`、`doctor`、`bootstrap`、`compress`、`mcp --profile micro|core|cockpit|full`。
- **v6/v7 治理与运维 CLI**：`module`、`govern`、`fleet`、`war-room`、`routines`、`microapps`、`arena`、`acp`、`benchmark-v6`（默认在 `:memory:` SQLite 隔离运行，不污染线上库）。
- **四协议端点**：
  - MCP Streamable HTTP（`2026-07-28`）：`http://127.0.0.1:5290/mcp`
  - ACP v1（`JSON-RPC 2.0 NDJSON`）：`POST http://127.0.0.1:5290/api/v6/acp/rpc`（HTTP 需带 `X-CollabHub-CSRF: 1`）
  - AG-UI `1.0`（`RFC 6902` 增量 SSE）：`GET http://127.0.0.1:5290/api/v6/ag-ui/stream`
  - A2A `v1.0.1` Agent Card：`GET http://127.0.0.1:5290/.well-known/agent-card.json`
- **本地优先安全防线**：仅监听 `127.0.0.1`、Host DNS 重绑定 `421` 拦截、跨站 `403` CSRF 校验、严格 CSP（`default-src 'self'`）、工作区路径牢笼、明文密钥脱敏、HMAC-SHA256 一次性修订绑定审批，零外联遥测。

</details>

### 从 CLI 或 Desktop 继续同一会话

要给每个任务一套独立环境，用 `env create` 从指定 Git 提交创建私有源码副本。默认角色 `review` 以只读方式挂载源码。下面的 PowerShell 示例创建可写环境，在里面执行命令，并导出补丁。

```powershell
$task = (collab-hub env create --dir . --role implement | ConvertFrom-Json).task
collab-hub env run --id $task.id -- /bin/pwd
collab-hub env ask --id $task.id --prompt "检查项目入口，并说明你在环境中读了哪些文件"
collab-hub env export --id $task.id --output task.patch
git apply --check task.patch
```

Windows 使用本机 CLI 协调，隔离命令在 WSL2 中运行。Linux 直接使用本机内核。后端需要 Python 3.12+、Git、bubblewrap 和普通用户命名空间。每个任务有自己的工作目录、HOME 和临时目录；每次命令运行在独立的挂载、进程与网络命名空间中。项目快照来自提交，未提交的编辑保留在原工作区。任务内没有宿主账号，也没有外网。Claude 的 Windows 登录留在宿主，模型通过绑定这一个任务的 MCP 工具执行命令。其他支持 stdio MCP 的客户端可连接 `collab-hub env mcp --id UUID`。结束时可用 `env remove --id UUID` 释放文件。

如果已经在 `integrations.json` 里登记原生 Claude 账号及其 `profile_dir`，可用 `env ask --provider 账号名` 选择，例如 `--provider review-team`。回执会记录提供商与任务 ID。通过 `env mcp` 接入时，客户端依照自己的工具审批设置授权调用。

要使用本机提供商自己的会话，运行 `collab-hub session providers` 查看本机 CLI。发起对话时指定项目目录、引擎和本次请求编号。

桌面客户端支持配置 stdio MCP 时，运行 `collab-hub env attach --id UUID`，将输出中的 `mcpServers.task_env` 条目加入该客户端。绑定具体任务实例、Linux 存储目录以及 Windows 上使用的 WSL 发行版。任务被删除并用同一个 UUID 重建后，旧附件无法访问新任务。命令只输出配置，聊天创建、登录和工具审批由桌面客户端管理。

实现完成后，运行 `collab-hub env handoff --id IMPLEMENTATION_UUID` 生成只读快照。把返回的新 ID 交给 `env ask`，审核会话会在独立的 HOME 和临时目录中启动。回执含来源任务 ID 和快照树哈希，后续实现者的编辑不会改变这份审核输入。

```sh
collab-hub session create --provider codex --dir PROJECT --request-id turn-1 --prompt "检查这个项目"
collab-hub session list --dir PROJECT
collab-hub session get --provider codex --dir PROJECT --session-id ID
collab-hub session resume --provider codex --dir PROJECT --session-id ID --request-id turn-2 --prompt "总结检查结果"
```

默认采用 `--intent review`。开发任务使用 `--intent implement`、已分配的 Git worktree 路径及支持范围写入的引擎。通过 MCP 发起或继续对话，每轮都需要对该项目的操作员审批。如果引擎在返回会话 ID 前退出，可用 `session get --provider ID --dir PROJECT --request-id REQUEST` 查询原请求。

持久会话可将 `{"stable":"保留公开 API","dynamic":"本轮审查暂存区改动"}` 通过管道传给 `session create` 或 `session resume`，同时传 `--context-stdin` 和原有的 `--prompt`。每次都填写两段的当前值；空字符串会清空对应段。提供方压缩历史或会话在其他客户端发生变动后，传 `"reanchor":true` 重发完整指令。MCP 的 `collab_dispatch.turn_context` 接收相同对象。审批通过后，原样重提两段和任务。回执中的 `sent_bytes`、`full_bytes` 分别记录本次发送字节与完整提醒字节。

继续会话时使用上次返回的原生会话 ID。收到 `APPROVAL_REQUIRED` 时，运行 `collab-hub approvals approve APPROVAL_ID`，再按原样提交提示词或审核材料，并同时带上回执中的 `--request-id REQUEST_ID` 和 `--approval APPROVAL_ID`。一次性审核只保留审批摘要和回执，重提时需要原始材料。

若回执有 `retryable_before_send: true`，修复提示的问题后，在原 CLI 命令中加 `--retry-before-send`，保留原请求编号以及当时使用的审批编号。若状态为 `uncertain`，先按请求编号查看原记录。操作员确认提供方已停止后，可执行 `collab-hub session reconcile --provider ID --dir PROJECT --request-id REQUEST_ID --outcome abandon --provider-stopped --note "已核对的停机证据"` 关闭该条记录。

默认使用宿主机 CLI，可用 `--runtime wsl` 指定 WSL。四种 MCP 配置均支持 `collab_dispatch` 的 `session_action=providers|list|get|create|resume|review`，其中 `member` 指定引擎，`project_dir` 传项目绝对路径。full 配置也可通过 `collab_agent_list` 查询会话。`session providers --surface desktop` 列出各原生侧栏拥有的操作。

- **完整更新日志**：[`CHANGELOG.md`](./CHANGELOG.md)
- **视觉与设计契约**：[`DESIGN.md`](./DESIGN.md)
- **开源复用与协议溯源**：[`docs/UPSTREAM-REUSE.md`](./docs/UPSTREAM-REUSE.md)
- **开源协议**：[MIT](./LICENSE)
