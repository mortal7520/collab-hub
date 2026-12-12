<div align="center">

# CollabHub

**零运行时依赖、模块化分层的多智能体编排控制面，直接串联真实 MIT / Apache-2.0 开源工具链。**

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](package.json)
[![架构门禁](https://img.shields.io/badge/architecture-layered_zero_deps-informational.svg)](scripts/check-budget.mjs)
[![运行时依赖](https://img.shields.io/badge/runtime_deps-0-brightgreen.svg)](package.json)

</div>

CollabHub 用一个模块化本机控制面协同调度 **11 个本地与云端编码引擎**（`codex`、`claude`、`gemini`、WSL `dsh`、`codync`、`agy`、`codex-cloud`、`muse`、`jules`、`dots` 以及 API-Key `magpie`），并通过单一源码生成器 [`scripts/sync-hosts.mjs`](scripts/sync-hosts.mjs) 向 Claude Code、Codex CLI、Gemini CLI、Antigravity 与 WSL DSH 输出统一插件和 Hook。详见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 四层零重叠分工。自身代码只保留**三件事**：

1. **持久执行、真实隔离与崩溃恢复** — SQLite 步骤检查点（`v10.db`）、真实 `git worktree` + `mcp-agent-mail` 租约编排（单任务、并行互不相交批次、`delegate` 与 `race`）、基于 `owner_pid` 判活的 15 秒异步对账器（跨进程绝不误杀活着的 MCP/CLI 子进程），以及真实 OS 沙箱策略（`sandbox.json` + Windows `srt-win.exe` WFP/SID + WSL `bwrap`/`unshare`）。
2. **代码级安全闸门** — 高危操作默认拒绝、配对浏览器 + Windows Hello 人工放行、服务端校验作者身份的跨家族盲审（支持提交态与 `--working`）、显式点名引擎 429 绝不静默跨家族偷换，底层命令与密钥安全交给 `cc-safety-net`。
3. **零摩擦多宿主入口** — 6 个 MCP 工具、10 条本机 HTTP 路由、零构建 2 视图 Web UI（诚实三态健康：`online | needs_auth | offline`）、`<20ms` 中英文意图路由、防死循环 `Stop`/`AfterAgent` 审查提醒，以及接入 CI 漂移校验的五端统一清单。

其余能力（实体级语义合并、28 语言树解析 Diff、死代码与克隆体检、邮箱与文件租约、API 故障转移、只读 Diff 压缩）全部交给成熟维护的 MIT / Apache-2.0 上游二进制执行，并在 [`tools.json`](tools.json) 中统一校验 SHA-256 与 SPDX 许可证。

---

## 为什么要拆掉旧版 53,000 行单体

旧版单体（完整归档在 Git 标签 [`legacy/v7-monolith`](https://github.com/mortal7520/collab-hub/tree/legacy/v7-monolith)）累积了大量自写解析器、图引擎、2.25 MiB React 前端构建产物、59 张数据表和 57 个 MCP 工具。v10+ 彻底推倒重建，并由 [`scripts/check-budget.mjs`](scripts/check-budget.mjs) 与 `fallow@3.54.0` 在 CI 中强制守护分层与零依赖质量门禁：

| 维度 | 旧版单体（`legacy/v7-monolith`） | CollabHub v11（`main`） | 变化 |
|---|---:|---:|---|
| 生产模块化结构 | 53,155 行（238 个耦合文件） | **29 个分层文件**（向下分层门禁，取消硬性行数上限） | **约 -86%** |
| 运行时 npm 依赖 | React / Vite / Shiki 打包（2.25 MiB `public/dist/`） | **0 依赖**（原生 Node.js 22+ ESM + 零构建 UI） | **归零** |
| SQLite 数据表 | 59 张表（`hub.db`） | **7 张表**（全新 `v10.db`，只读迁移旧库） | **-88.1%** |
| MCP 工具数 | 57 个（4 套 profile） | **6 个** | **-89.5%** |
| HTTP 路由数 | 215 条 | **10 条** | **-95.3%** |
| 静态体检（`fallow`） | 自写脚本 | **0 死代码、0 重复代码块** | CI 实测 |

---

## 整体架构

```mermaid
flowchart LR
  subgraph Clients["全宿主直接对话与人工入口"]
    CLI["CLI / 意图路由与防循环 Stop Hook / HUD"]
    MCPClients["Claude Code / Codex / Gemini CLI / Antigravity / WSL DSH"]
    Browser["Web UI (Needs You / Runs)"]
  end

  subgraph Shell["CollabHub v11 模块化控制面 (向下分层, 0 依赖)"]
    Surface["surface/ (6 MCP, 10 HTTP 路由, Hooks, 2 视图 UI)"]
    Core["core/ (闸门, OS 沙箱, 运行时, owner_pid 对账, 编排工作流)"]
    Drivers["drivers/ (cli, dsh, muse, cloud + Codync)"]
    Adapters["adapters/ (vcs+weave, mail 租约, diff/sem/fallow, 跨家族盲审)"]
  end

  subgraph OSS["真实串联的 MIT / Apache-2.0 开源生态 (tools.json)"]
    VCS["git worktree + weave 0.7.1 (+ git-setup 与 3-way 回退) + jj"]
    Review["sem 0.30.1 + fallow 3.54.0 + ast-grep + caveman"]
    Plugins["cc-safety-net 2.9.1 + codex-plugin-cc + deliberation 4.7.1"]
    Sandbox["Codync 2.57.2 + sandbox-runtime 0.0.83 (Windows srt-win WFP/SID)"]
  end

  CLI --> Surface
  MCPClients --> Surface
  Browser -->|"POST /api/pair + HttpOnly Cookie"| Surface
  Surface --> Core
  Core --> Drivers
  Core --> Adapters
  Adapters --> VCS
  Adapters --> Review
  Surface --> Plugins
  Drivers --> Sandbox
```

---

## 真实串联的开源工具链

所有外部二进制在 [`tools.json`](tools.json) 中声明，通过 `collab-hub tools --verify` 统一核验 SHA-256、版本号、许可证黑名单（拒绝 GPL / AGPL / LGPL / SSPL / BUSL / EPL）与 Magpie OAuth 禁令。

| 开源项目 | 角色 | 版本 | 许可证 | 在 CollabHub 中的真实职责 |
|---|---|---:|---|---|
| [`Ataraxy-Labs/weave`](https://github.com/Ataraxy-Labs/weave)（`weave` / `weave-driver`） | 核心 | `0.7.1` | MIT / Apache-2.0 | 合并期间临时启用代码后缀级 Git 语义合并驱动与 `weave preview`，`finally` 自动还原；驱动失败先撤回属性再走标准 Git 3-way 回退 |
| [`Ataraxy-Labs/sem`](https://github.com/Ataraxy-Labs/sem) | 核心 | `0.30.1` | Apache-2.0 | 28 语言 tree-sitter 语义 Diff（`sem diff`）、审查证明（`sem certify`）与受影响测试筛选（`sem impact --tests`） |
| [`mcp_agent_mail_rust`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) | 核心 | `0.3.41` | MIT | 本机邮箱服务（`:5291`），并行互不相交 worktree 前申请与释放文件租约 |
| [`yetone/magpie`](https://github.com/yetone/magpie) | 核心 | `0.1.5859` | MIT | 本机 API-Key / 本地模型路由与 429 故障转移；启动检测配置，发现消费级 OAuth 令牌立即拒绝执行 |
| [`fallow-rs/fallow`](https://github.com/fallow-rs/fallow) | CI | `3.54.0` | MIT | 审查增量静态体检（`fallow audit --changed-since`）与仓库级死代码/克隆检测 |
| [`ast-grep`](https://github.com/ast-grep/ast-grep) | CI | `0.51.3` | MIT | 结构化 AST 代码搜索与 Lint 规则 |
| [`jj-vcs/jj`](https://github.com/jj-vcs/jj) | 可选 | `0.48.0` | Apache-2.0 | 面向操作者的原子回滚（`jj op log` / `jj op undo`） |
| [`cass`](https://github.com/Dicklesworthstone/coding_agent_session_search) | 可选 | `0.11.0` | MIT | 跨客户端只读历史会话检索 |
| [`JuliusBrussee/caveman`](https://github.com/JuliusBrussee/caveman) | 可选 | `5.1.0` | Apache-2.0 | 可选只读代码 Diff 压缩与 `retrieve <handle>` 无损取回（严禁压缩规范、指令与闸门） |
| [`LongHorizon-Harness`](https://github.com/AMAP-ML/LongHorizon-Harness) | 可选 | `0.1.8` | MIT | 长周期多小时任务的 Manager / Executor / Auditor 运行器（`collab-hub long-horizon`） |
| [`kenryu42/cc-safety-net`](https://github.com/kenryu42/cc-safety-net) | 可选 | `2.9.1` | MIT | 覆盖 Antigravity / Claude Code / Codex / Gemini CLI / WSL DSH 的执行前破坏性命令与密钥防护 |
| [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) | 可选 | `1.0.x` | Apache-2.0 | Claude Code 原生 Codex 插件（`/codex:review`、`/codex:adversarial-review`、`/codex:rescue`） |
| [`antonbabenko/deliberation`](https://github.com/antonbabenko/deliberation) | 可选 | `4.7.1` | MIT | 只读多厂商架构合议面板 `/consensus` 与 `/ask-all`（仅使用官方 CLI / API Key） |
| [`leepokai/Codync`](https://github.com/leepokai/Codync) | 可选 | `2.57.2` | Apache-2.0 | 本地优先常驻 ACP Bot 宿主、`@name` 群聊与加密远端助手桥（`codync-host send`） |
| [`anthropics/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime)（`srt`、`srt-win`） | 可选 | `0.0.83` | Apache-2.0 | OS 级文件系统与网络出站隔离（Windows `srt-win` WFP + `srt-sandbox` SID / Linux `bwrap`） |

---

## 6 条硬工程约束

1. **Tier-2 代码级人工审批闸门** — `merge_worktree`、`delete_dirty_worktree`、`delete_branch`、`external_send` 必须持有绑定了请求载荷 SHA-256 的人工审批，并在同一 SQLite 事务中原子消费审批与写入哈希链审计。
   - **杜绝 Agent 自审批**：MCP `collab_approve` 只允许查列表和带已批 ID 执行，调用 `decide` 直接返回 `MCP_SELF_APPROVAL_FORBIDDEN`；CLI 审批决策彻底移除（`CLI_APPROVAL_REMOVED`），封死 PTY 伪终端绕过。
   - **浏览器配对与系统级在场验证**：`GET /` 不下发 Cookie、不落盘任何 Token 文件。人工通过 `POST /api/pair`（交互终端一次性配对码或 Windows Hello `UserConsentVerifier`）换取 `HttpOnly; SameSite=Strict` Cookie；`/api/pair`、`/api/approvals`、`/api/gate`、`/api/review` 强制校验精确端口 `Host`、精确端口 `Origin`、`Sec-Fetch-Site: same-origin`、`X-CollabHub-CSRF: 1` 与 `application/json`。Windows 上审批直接触发系统级 Windows Hello 验证，仅放行 3 个官方不可用枚举值，任何脚本报错或超时全部 fail-closed。
   - **防 TOCTOU 篡改**：`merge_worktree` 在消费审批前先校验 `refs/heads/<baseRef>`，载荷锁定精确 `head_sha` 并合并该 SHA；审批后再追加提交会直接因哈希不匹配被拒。
2. **默认单 Agent 起步** — `planExecution` 默认只派 1 个引擎；只有声明严格互不相交的 `file_sets` 且 `mcp-agent-mail` 文件租约可用时才并行。初始 `required_capabilities` 冻结入库，故障切换绝不降级能力约束。
3. **CI 最多 2 轮** — `MAX_CI_ROUNDS = 2`，第 3 轮永不执行，自动停在 `needs_human`。
4. **服务端校验作者的跨家族盲审** — `collab_review` 拒绝轻信调用方自报 `author_member`，改为从数据库 `task_id`（并校验 `head_ref^{commit}` 与 `tasks.branch_name` 一致）、`collab/<member>/...` 分支或无歧义 Git 作者/Trailer 推导作者，拒绝模糊多厂商家族（`dsh`/`magpie`）与同家族互审，审查包只提供规范、`git diff --no-ext-diff --no-textconv`、`sem diff` 与 `fallow audit`，不附带作者对话记录。
5. **持久检查点与 15 秒异步对账** — 已完成步骤从 SQLite 直接重放；进程重启后检测到旧 `boot_id` 存活的本地子进程树会异步终止并标记 `orphaned`；远端任务（`dsh-baton`、`muse-tailnet`）在发送返回后立刻持久化 `external_id`，重启后通过 `resume` 按 `cursor` / `GET` 重挂原任务，绝不重复派发。
6. **严禁代理消费级 OAuth** — Codex / Claude / AGY（ACP 只读计划模式）严格通过官方 CLI 运行；`magpie-cli` 检测到消费级 OAuth 配置字段立即拒绝启动。

---

## 快速开始

需要 **Node.js `>= 22.13.0`**（直接使用内置 `node:sqlite`，无需 `npm install`）和 `git`。

```bash
git clone https://github.com/mortal7520/collab-hub.git
cd collab-hub

# 1. 校验分层导入边界、0 运行时依赖、许可证红线与五端插件清单同步
npm run check:budget
npm run sync:hosts:check

# 2. 运行测试套件
npm test

# 3. 体检 5 个本地宿主、4 条云端通道与全部开源工具
npm run doctor
npm run tools:verify

# 4. 启动本机 Web UI + HTTP API + Streamable HTTP MCP（127.0.0.1:5290）
node bin/collab-hub.mjs serve --port 5290
```

在交互终端启动 `serve` 时，会在控制台输出一次性配对码（绝不写入磁盘或后台服务日志）。打开 `http://127.0.0.1:5290` 后可用配对码或 Windows Hello 完成配对。

### 从旧版 v7（`hub.db`）平滑导入

v10 使用全新 `v10.db`，绝不修改旧库 `hub.db`。以下命令会以只读方式幂等导入历史任务、冷却记录和已验证记忆（历史审批一律标为 `expired_legacy`，防止旧审批被重放）：

```bash
node bin/collab-hub.mjs import-v7
```

---

## MCP 与常用命令

### 6 个 MCP 工具（`node bin/collab-hub.mjs mcp` 或 `POST http://127.0.0.1:5290/mcp`）

| 工具名 | 作用 |
|---|---|
| `collab_status` | 查看引擎健康、冷却队列、待审批项、近期任务、SHA-256 审计链，可选触发 `reconcile` / `verify_tools` |
| `collab_run` | 规划或执行任务（默认单引擎；互不相交 `file_sets` 才并行），或通过 `resume_task_id` 续跑/重挂 |
| `collab_poll` | 查询单个任务及步骤检查点（`task_id`），或列出近期任务 |
| `collab_steer` | 写入引导意见（持久化到 `steps`）或取消运行中任务 |
| `collab_approve` | 查看审批列表，或携带人工已批 `approval_id` 执行 Tier-2 操作；禁止通过 MCP 自行审批 |
| `collab_review` | 生成或执行服务端校验作者的跨家族盲审包（`repo_dir`，可选 `task_id` / `base_ref` / `head_ref` / `spec`） |

MCP 客户端配置示例（Claude Code / Codex / Antigravity）：

```json
{
  "mcpServers": {
    "collab-hub": {
      "command": "node",
      "args": ["/path/to/collab-hub/bin/collab-hub.mjs", "mcp"]
    }
  }
}
```

### 常用 CLI 命令

```bash
collab-hub serve [--port 5290]                 # 启动本机 HTTP + Web UI + /mcp + 15s 对账
collab-hub mcp                                 # 启动 stdio MCP 服务（6 个工具）
collab-hub status                              # 输出引擎、冷却、审批、任务与审计链状态
collab-hub doctor                              # 一键体检 5 个本地宿主、4 条云端通道与开源插件槽位
collab-hub sync-hosts [--check]                # 生成或漂移校验 Claude/Codex/Gemini/AGY/DSH 原生清单
collab-hub tools --verify                      # 校验 tools.json 二进制、插件、SHA-256、许可证与 OAuth 禁令
collab-hub review --working --execute          # 对当前未提交工作区发起跨家族盲审
collab-hub run --prompt "..." [--execute]      # 规划或执行任务（默认单引擎）
collab-hub resume <task_id>                    # 从检查点续跑，或重挂远端 DSH / Muse 任务
collab-hub review --repo . --task <task_id>    # 构建或执行服务端校验作者的跨家族盲审
collab-hub preview --repo . --branch <branch>  # 审批前用 weave 预览语义合并结果
collab-hub affected-tests --repo .             # 通过 sem impact --tests 列出受影响测试
collab-hub approve list                        # 只读查看待审批列表（审批必须在 Web UI 完成）
collab-hub reconcile                           # 手动执行一次孤儿清理、冷却与过期对账
collab-hub hud --format statusline             # 毫秒级只读状态栏 HUD
```

---

## 目录结构

```text
collab-hub/
├── tools.json              # 声明式开源工具清单（版本、SHA-256、SPDX）
├── bin/collab-hub.mjs      # CLI 主入口
├── core/
│   ├── config.mjs          # 运行时路径、安全引用/ID 校验与哈希工具
│   ├── db.mjs              # 7 张 SQLite 表（v10.db）与 SHA-256 哈希链审计
│   ├── import-v7.mjs       # 旧库 hub.db 只读幂等导入器
│   ├── tools.mjs           # 二进制解析、SHA-256/SPDX 核验、Magpie OAuth 拦截
│   ├── proc.mjs            # 4 超时进程执行器与异步 PID/启动时间检查、进程树终止
│   ├── cli-drivers.mjs     # 官方 CLI 驱动（claude、codex、agy ACP）与 429 检测
│   ├── engines.mjs         # 引擎优先级路由、温池 DSH、Muse 轮询、Magpie 网关
│   ├── gates.mjs           # Tier-2 硬闸门与 Windows Hello UserConsentVerifier
│   ├── runtime.mjs         # CAS 任务状态机、步骤检查点、MAX_CI_ROUNDS = 2
│   └── reconcile.mjs       # 15 秒异步对账器（清理崩溃遗留子进程、保护远端任务）
├── adapters/
│   ├── vcs.mjs             # git worktree、临时 weave 驱动与 3-way 回退、文件租约
│   └── review.mjs          # 服务端校验作者的跨家族盲审（sem、fallow、caveman）
├── surface/
│   ├── mcp.mjs             # 6 工具 JSON-RPC MCP 服务（stdio + Streamable HTTP）
│   ├── http.mjs            # 10 路由本机 HTTP 服务、配对与严格浏览器 CSRF 防护
│   ├── hooks.mjs           # <1.5s 只读 fail-open 宿主 Hook 与状态栏 HUD
│   ├── ui.html             # 零构建 2 视图 Web UI（Needs You / Runs）
│   └── ui.js               # 同源 SSE、配对与人工审批交互
├── scripts/check-budget.mjs # CI 门禁：向下分层边界、0 运行时依赖、0 shell:true、0 传染协议
└── test/                   # 闸门矩阵、崩溃恢复、宿主接口与真实开源二进制集成测试
```

---

## 安全与贡献

- 安全模型、本机防线与漏洞反馈：见 [`SECURITY.md`](SECURITY.md)。
- 贡献规范与代码预算红线：见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
- 版本变更记录：见 [`CHANGELOG.md`](CHANGELOG.md)。
- 开源协议：[MIT](LICENSE)。
