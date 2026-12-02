<div align="center">

# CollabHub v6.0

**零运行时 npm 依赖的多 Agent 极速工程工作台与 AI 管理学操作系统（3 → 3,000 Agent）—— 百倍热路径提速（`zstd` + `ETag 304` + SWR）、前端体积压缩 `-68.2%`（`2.76 MiB` raw / `0.53 MiB` Brotli，全 MIT/ISC 净室）、渐进式三级治理内核、CaMeL 五层零信任防线、Grok Bot 作战室/例程/微应用、Paperclip `409` 舰队汇总与四协议收敛（`ACP v1 + MCP + AG-UI + A2A`）。**

[![CI Matrix (Ubuntu + Windows | Node 22/24)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml)
[![Interactive Live Demo](https://img.shields.io/badge/在线互动演示-GitHub_Pages-6366f1?style=flat&logo=githubpages)](https://mortal7520.github.io/collab-hub/)
[![Cockpit Preview](https://img.shields.io/badge/Cockpit_演示-SEP--1865_MCP_App-38bdf8?style=flat)](https://mortal7520.github.io/collab-hub/cockpit.html)
[![Zero Dependencies](https://img.shields.io/badge/npm_运行时依赖-0-34d399?style=flat)](./package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-34d399?style=flat&logo=nodedotjs)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat)](./LICENSE)

[**English**](./README.md) | 简体中文 | [**在线打开交互式 Workbench ->**](https://mortal7520.github.io/collab-hub/) | [**直接体验 6 标签 Cockpit ->**](https://mortal7520.github.io/collab-hub/cockpit.html)

<br/>

<img src="./docs/assets/v6-governance-light.png" alt="CollabHub v6.0 AI 管理学与零信任治理工作台（浅色主题）" width="100%" />

</div>

---

## v6.0 大版本核心升级

1. **后端百倍提速引擎、零写锁 SQLite 与懒加载 CLI (`src/db.mjs`, `src/dashboard.mjs`, `src/git-plumbing.mjs`, `bin/collab-hub.mjs`)**
   - **纯只读 `/api/overview` + 双键快照缓存**：把冷却与审批过期清理移出 GET 热路径至 30s 后台定时器；以 SQLite 原生 `SELECT total_changes()` + `PRAGMA data_version` 做 O(1) 缓存失效，结合紧凑 JSON、精简任务投影（`?full=1` 按需取全文）、原生 `node:zlib` **`zstd-3` / `br-4` / `gzip-6`** 协商、`ETag 304` 以及无阻塞 RFC 5861 SWR 后台刷新。
   - **并行 SWR `/api/doctor` 与零阻塞 Git Plumbing**：医生探针全面 `Promise.all` 并发 + 15s SWR 缓存；`GET /api/v5/worktrees/preflight` 接入 `fs.watch` `dirtyEpoch` 脏位短路；新增持久化 `git cat-file --batch-command` 批读池与 Tier A Windows NTFS 本地物理工作树安全上限（默认 `8`，最大 `16`）。
   - **懒加载 CLI 与 `<3 ms` 零 Node HUD 垫片**：`bin/collab-hub.mjs` 彻底去除 55 个顶层静态导入并启用 `module.enableCompileCache()`，`--version` 冷启动从 `134.7 ms` 压至 `32.1 ms`；守护进程后台物化 `statusline.txt`，配合 `bin/collab-hub-hud.cmd` 实现 `<3 ms` 终端状态条。

2. **前端体积缩小 `-68.2%`（`8.68 MiB -> 2.76 MiB` / Brotli `0.53 MiB`）与 60fps 渲染引擎 (`web/`)**
   - **彻底清除 `EPL-2.0` 与五大重型依赖**：以 MIT `@dagrejs/dagre` Worker（`50 kB`，硬禁止 `compound: true`）替代 `elkjs`（`1.44 MiB`）；以 60-120fps HiDPI Canvas2D + `d3-force` + `d3-quadtree`（`6.9 kB`，稳定承载 600+ AST 节点）替代 `@antv/g6`（`1.39 MiB`）；以 `d3-sankey` + SVG（`5.7 kB`）替代全量 `echarts`（`1.01 MiB`）；以 `d3-hierarchy` 折叠导图（`3.6 kB`）替代已弃用 `markmap`（`647 kB`）；以纯 CSS 替代 `motion`（`~130 kB`）；并裁剪 61 个未用 Shiki 主题（`-1.26 MiB`）与重复 JS/TS 语法。
   - **路由级 `React.lazy` 拆包与 `BroadcastChannel` 多标签 SSE 复用**：首屏主包进一步瘦身，多标签页共享实时增量事件。

3. **《AI 管理学（3 → 3,000 Agent）》渐进式三级治理内核与五层零信任防线 (`src/collab-v6.mjs`, `GovernanceView`)**
   - **渐进式三级治理档位**：`一级 (1–3 零仪式快车道，TFVA <= 90s，流程税 < 15%)` → `二级 (4–30 风险分级)` → `三级 (30–3,000 分层压缩)`，配齐立项因果闸门与一键 **全舰队急停重思（Global Pause & Re-think）**。
   - **五层零信任宪法红线**：内置 5 条不可覆盖的 `closed` 永不允许规则、CaMeL 数据/控制流污点检测器（`arXiv:2503.18813`）与防伪造 SHA-256 修订绑定审批（阻断 `GHSA-p7mm-r948-4q3q`）。
   - **1% 升级风暴压缩、判断三级编译器与盲测竞技场**：按根因把成百上千告警聚簇为批量决策包并追踪人类注意力杠杆率；把人工驳回按 `L1 硬约束 > L2 自动测试 > L3 附理由规则` 编译并做规则腐化体检（`arXiv:2608.11095`）；盲测隔离 Best-of-N 竞技场内置四级真值天梯（`T0 > T1 > T2 > T3`）、边际收益熔断器与一票证伪推翻机制。

4. **3,000 逻辑体舰队、Grok Bot 运维原语、Prompt 缓存火焰图与四协议收敛 (`src/acp-bridge.mjs`, `src/routes-v6.mjs`)**
   - **双层执行池 + WAL 微批写**：本地物理工作树（`<=8–16`）+ 单节点 SQLite 追踪 `3,000` 逻辑/远程 Worker（`BEGIN IMMEDIATE` 批入库 `~15–18 ms`、`O(clusters)` 汇总读 `<0.2 ms`）+ Paperclip `409` 乐观锁检出 + 单 Agent 月度预算超限自动暂停。
   - **Grok Bot 原语与四协议总线**：新增文件交接作战室（War Rooms）、事件驱动预算例程（Routines）、安全声明式结果微应用（Outcome Microapps）、Prompt 缓存命中火焰图与有效合并成本 FinOps，以及零依赖 **ACP v1 + MCP `2026-07-28` + AG-UI `1.0`（RFC 6902 SSE）+ A2A `v1.0.1`** 四协议收敛。
   - **严守零功能缺失**：100% 保留全部 `57` 个 MCP 工具（`core=16`/`cockpit=36`/`full=57`）、`20` 个内置配方、`SCHEMA_VERSION = 320`、根 `0` 运行时 npm 依赖以及 `?legacy=1` 全部兼容资产。

<details>
<summary>展开查看暗黑主题、3,000 逻辑体全景、缓存火焰图与空间拓扑截图</summary>

<p><img src="./docs/assets/v6-fleet-dark.png" alt="CollabHub v6.0 3,000 逻辑体 Canvas2D 分层舰队全景与四协议收敛（暗黑主题）" width="100%" /></p>
<p><img src="./docs/assets/v6-ops-flamegraph-light.png" alt="CollabHub v6.0 Prompt 缓存命中火焰图、文件交接作战室、预算例程与结果微应用" width="100%" /></p>
<p><img src="./docs/assets/v5-workbench-diff-light.png" alt="CollabHub Diff 优先评审工作台（浅色主题）" width="100%" /></p>
<p><img src="./docs/assets/v5-workbench-diff-dark.png" alt="CollabHub Diff 优先评审工作台（暗黑主题）" width="100%" /></p>

</details>

---

## 为什么做 CollabHub？

同时用 **Claude Code**、**Codex**、**Antigravity**、**Cursor**、**Windsurf**、**Cline** 或本地 **Ollama** 写代码时，日常最烦的就是这四件事：

1. **满屏字和日志，半天看不清谁在干活、谁卡住了**：翻半天命令行才知道某个 Agent 停在登录验证或等审批。
2. **切个窗口就断连**：控制面板不留在 IDE 侧栏、桌面端聊天框或终端里，一关网页就没用了。
3. **配置散落、规则各自打架、并发改文件互相覆盖**：14 个工具各有配置容易漏密钥，多 Agent 并发改同一个文件直接冲突。
4. **简单活烧旗舰模型，改代码前没看清波及面**：缺少自动按活派单、循环依赖检查、防半成品门禁和交叉审查。

**CollabHub 用纯原生 Node.js（>=22.13，0 个第三方 npm 依赖）直接补齐这些痛点：**

- **一眼看清进度的可视化总台与极简明/暗双主题 (`public/glance-diagrams.js`, `src/mcp-app-ui.mjs`)**：顶部只把等你处理的审批和登录接管置顶（支持一键 `批准` / `拒绝` / `接管完成` / `恢复` 与 `Alt+J` 直达）；下面用**可交互正交路由图**（只对运行中与阻塞连线做微动效）、**单行 Agent 状态列表（含 5 格步骤条）**和**多 Agent 并行时间轴（带虚线依赖连线）**直接看进度，自带 Obsidian 深色与 Alabaster 浅色模式。
- **把上下文压缩到够用为止，跨项目直接查经验 (`collab-hub glance`, `brief --mode glance`, `skills-hub guide`, `dogfood`)**：Session Hook 支持 <=540 字符精简模式；提供轻量技能/资产检索指引，不用把大段文档塞进上下文；支持定时巡检「无变化静默不打扰」、冷却重置自动提醒恢复、`POST /api/tasks/resolve` 人工接管标记完成，以及一键跑完本机探活 + 质量门禁 + 跨家族对抗审查提示。
- **双图影响面、架构体检与防敷衍门禁 (`collab_graph`, `collab_evidence`, `collab-hub quality --strict`)**：改代码前先看关联模块、接口、表和测试的影响范围；自带循环依赖、复杂度热点和重复块扫描；提交前自动检查空异常捕获、中圆点/霓虹 UI 堆积、未实现桩代码与真实测试回执。
- **本地上下文压缩与受控记忆谱系 (`collab_usage`, `collab_memory_write`)**：本地折叠重复 JSON 表格、去重日志并保留报错、裁剪冗长 Diff，记忆支持信任分级（`speculative`/`observed`/`verified`）和版本覆盖谱系（`supersedes_slug`），同时修复 Codex TOML `.env` 子表误识别。
- **运行闸门、共享锁与串行合并队列 (`collab_approvals`, `collab_room`, `merge-queue`)**：高风险动作进事务审批闸门，多线程开发各占独立 `worktree`，合并前用只读 `git merge-tree` 预演冲突再逐个合入。

---

## 60 秒极速上手

仅需 **Node.js >= 22.13.0**（使用内置 `node:sqlite`，无任何第三方运行时依赖）：

```bash
# 推荐全局安装（确保开机自启与 IDE 扩展写入持久路径，避免 npx 临时缓存失效）
npm install -g collab-hub
# 或直接克隆源码运行：git clone https://github.com/mortal7520/collab-hub.git && cd collab-hub

# 1. 自动扫描本机 14 款主流 AI 客户端 + 写入零密钥 MCP / 状态栏 / 原生 Session Hooks + 自动索引工作区 (.bak 自动备份)
collab-hub setup --profile cockpit --bootstrap --confirm

# 2. 一键把零依赖“原生常驻扩展”安装进 VS Code / Cursor / Windsurf / Antigravity IDE / Kiro
collab-hub install-plugins --confirm

# 3. 自动拉起后台常驻守护进程，并弹出无边框悬浮 Cockpit 小窗
collab-hub cockpit --dock
```

更多常驻与命令行玩法：

```bash
# 零配置体验 24-bit 真彩动画终端驾驶舱（新机器可直接使用 --demo）
npx -y collab-hub tui --demo

# 配置跨平台免管理员开机自启（macOS LaunchAgent / Linux systemd --user / Windows Task Scheduler）
collab-hub autostart install --confirm

# Docker 一键部署（端口 5290 同时提供 Web 工作台与 Streamable HTTP /mcp）
docker build -t collab-hub . && docker run --rm -p 5290:5290 -v collabhub-data:/data collab-hub
```

---

## 一、真正嵌进各大 Agent 内部的“常驻可见 UI”

<img src="./docs/assets/cockpit-v3-showcase.svg" alt="CollabHub v3.3 原生 IDE 侧边栏 + SEP-1865 Cockpit + 智能路由" width="100%" />

| 常驻与贴边交互形态 | 覆盖宿主 | 嵌进聊天框旁 / 对话内能力 |
| :--- | :--- | :--- |
| **对话内嵌 HUD 条与一键贴入 Pill** (`ui://collab-hub/chat-strip.html`, `cockpit.html`) | **Antigravity（对话内/`aux_pane`/`global`）、Claude Desktop、Codex Desktop、VS Code Chat** | 调用 `collab_plan` / `collab_usage` 直接在对话消息内展示紧凑用量与推荐理由卡片，支持 **`ui/update-model-context`** 一键把当前状态作为上下文 Pill 贴进输入框，或一键展开侧栏指挥舱。 |
| **Web AI 聊天框旁 Shadow DOM 伴侣扩展** (`extensions/collab-hub-browser/`) | **claude.ai、chatgpt.com、gemini.google.com、muse.ai、DeepSeek、Grok、Perplexity** | 零依赖 Chrome/Edge MV3 扩展，用 **Shadow DOM** 把实时用量胶囊悬浮停靠在聊天框右下角，支持读取草稿智能路由（`"Route Draft"`）和一键插入上下文，绝不读取网页 Cookie。 |
| **通用 IDE 原生扩展** (`extensions/collab-hub-vscode/`) | **VS Code、Cursor、Windsurf、Antigravity IDE、Kiro** | 底部 StatusBar + 侧边栏/底栏（可拖入右侧 Auxiliary Bar 贴着 Chat 常驻）+ **`@collabhub`** 原生对话参与者（`/route`, `/usage`, `/roster`）+ **`Ctrl+Alt+C` 贴 Chat 分屏**与一键复制上下文。 |
| **终端侧边分屏 HUD 与 TUI** (`extensions/terminal-hud/`) | **Claude Code CLI (`statusLine`)、Codex CLI、Gemini CLI、OpenCode、tmux、Zsh、PowerShell、WSL** | `<30ms` SQLite `statusLine`、`tmux` 36 列/Windows Terminal 聊天框右侧实时分屏（`collab-hub cockpit --split`）及 24-bit 终端驾驶舱。 |
| **桌面置顶悬浮 Dock & PWA** (`?mode=dock`, `manifest.webmanifest`) | **macOS / Windows / Linux 桌面** | `collab-hub cockpit --dock --pin` 弹出 440px 置顶悬浮窗紧贴 Claude/Codex Desktop 窗口旁；支持桌面 PWA 固定。 |
| **全功能 Web Workbench** (`http://127.0.0.1:5290`) | **任意浏览器（及 GitHub Pages 静态演示）** | Diff 优先 4 工作区 React 19 工程工作台（`工程工作台` / `任务` / `代码` / `设置`，支持 `?legacy=1` 回退）、内置 `Ctrl+G` 切换隔离 ELK Web Worker 空间拓扑 / 爆炸半径 / `git merge-tree` 碰撞矩阵、纯本地 `@pierre/diffs`、`@xyflow/react`、`@antv/g6`、`echarts`、`markmap`、`Ctrl+K` 命令面板、明暗双主题与中英文切换。 |

<img src="./docs/assets/tui-v2-showcase.svg" alt="CollabHub v3.3 24-bit 终端驾驶舱与 StatusLine HUD" width="100%" />

---

## 二、全面支持市面上 14 款主流客户端 + 本地开源模型

CollabHub 原生兼容每家不同的配置结构（`mcpServers` TOML/JSON、`servers`、`mcp`、`context_servers`），提供发现、零密钥检测、统一导入与 `.bak` 安全同步：

`Antigravity` | `Claude Code` | `Claude Desktop` | `Codex` | `Cursor` | `Windsurf` | `VS Code Copilot` | `Gemini CLI` | `Cline` | `Roo Code` | `OpenCode` | `Zed` | `Continue` | `Kiro`

同时支持自动探测本机 **Ollama**、**LM Studio**、**vLLM**、**Aider**、**Qwen CLI** 以及环境变量就绪的 **OpenAI / DeepSeek / OpenRouter / SiliconFlow**（仅检查布尔存在性，**绝不读取或打印任何密钥值**）。

---

## 三、跨 Agent 实时用量统计 + 模型能力强度智能路由

### 1. 跨 Agent 实时用量与成本引擎（严格只读元数据）
- **实时接入即统计**：所有通过 stdio 或 Streamable HTTP `/mcp` 接入的客户端（Cursor、Claude Code、Codex、Antigravity、Windsurf、Cline、Kiro 等）在握手与每次调用时自动落入 `client_usage_telemetry`。
- **本地会话数值汇总**：只读解析近期本地日志中的 Token 计数、模型名与时间戳（15 秒缓存、有界读取 `<40ms`），计算今日/7 日总 Tokens、当前速率 (`tok/min`)、24 小时柱状热力以及 API 等价估算费用（Ollama 本地模型计为 `$0`）。**绝对不采集、不存储任何用户提示词或源码正文** (`privacy_note: "metadata_only_no_prompts"`)。

### 2. 模型能力画像与任务智能派单 (`src/router.mjs`)
借鉴开源路由器 [`lm-sys/RouteLLM`](https://github.com/lm-sys/RouteLLM)（复杂度分层）与 [`BerriAI/litellm`](https://github.com/BerriAI/litellm) Router（状态/延迟/成本/冷却感知）思路，内置 10 类任务维度（`coding`, `security_audit`, `architecture`, `frontend_ui`, `copywriting`, `long_context`, `linux_ops`, `debugging`, `research`, `fast_cheap`）与 4 种路由策略（`balanced | quality | cost | speed`），并输出透明的决策理由 `routing_reasons[]`：

```bash
# 安全审计 / 底层攻防 -> 优先匹配 Codex (gpt-5-codex)
collab-hub plan --prompt "审计 SSRF 与 Webhook HMAC 签名边界" --strategy quality

# 双语旗舰文案 / 长上下文整理 -> 优先匹配 Antigravity / Claude，避开低配中继
collab-hub plan --prompt "撰写双语 README 与产品首发推广文案"

# Linux Docker / WSL 排障 -> 优先匹配 WSL DSH
collab-hub plan --prompt "Fix Docker Linux bash CI failure"

# 简单快速任务 + 成本优先 -> 自动路由给本机免费 Ollama 模型 ($0)
collab-hub plan --prompt "quick format log summary" --strategy cost

# 一眼看清谁卡住、谁在跑（低文字终端概览 / <=540 字符精简会话简报）
collab-hub glance
collab-hub brief --mode glance

# 跨项目轻量查可复用技能与资产索引（不塞长文档）
collab-hub skills-hub guide --query "ui motion diagrams"

# 自检实机探活、质量门禁与跨家族审查单
collab-hub dogfood --ephemeral --json
```

---

## 四、57 个 MCP 工具 | 3 档按需 Profile | Streamable HTTP `/mcp`

不再一次性向大模型塞入几十个工具浪费上下文：

| Profile 档位 | 工具数 | 适用场景 |
| :--- | :---: | :--- |
| `--profile core` | **16** | 极致省上下文：Cockpit、Roster、智能路由 Plan、派单/轮询/取消、Shared Room 租约、Handoff 交接包、桌面端交接、完整 Worktree 流、实时用量 |
| `--profile cockpit` | **36** | **推荐默认档**：包含 `core` + 双图与证据/审批闸门 (`collab_graph` / `collab_evidence` / `collab_approvals`)、自进化引擎 (`collab_evolve`)、共识投票、产物库、预算护栏、事件/定时触发器、Webhook 通知、MCP Hub/Meta-MCP、Skills 同步、行内 Diff 评论、合并队列与自检自愈 |
| `--profile full` | **57** | 完整工程编排：全部工具 + FTS5 记忆、`ast-grep`/`repomix`/`markitdown`/`beads`/`cass` 工具箱、多阶段 DAG 流水线、`team-sprint` / `dual-graph-mission` 战术编排与动态 Agent 注册中心 |

支持标准 **stdio** 与 **Streamable HTTP**（`http://127.0.0.1:5290/mcp?profile=cockpit`，带回环 `Host` / `Origin` 防重绑定保护与 `Mcp-Session-Id` 会话管理）。

---

## 五、环境变量与开源借鉴清单

| 环境变量 | 默认值 | 用途 |
| :--- | :--- | :--- |
| `COLLAB_HUB_HOME` | `~/.collab-hub` | 运行时数据目录（SQLite、共享室、热备份、日志、`integrations.json`） |
| `COLLAB_HUB_WORKSPACE` | 当前目录 / `~/workspace` | 工作区根目录（用于发现 Git 仓库、创建 Worktree 与规则同步） |
| `COLLAB_HUB_PORT` | `5290` | 仅限 `127.0.0.1` 的控制台、SSE 与 `/mcp` 监听端口 |
| `COLLAB_HUB_MCP_PROFILE` | `full`（向导默认写 `cockpit`） | MCP 工具暴露档位（`core` \| `cockpit` \| `full`） |
| `AGENT_MAIL_URL` | `http://127.0.0.1:5291` | 可选配套的 MCP Agent Mail 服务端地址 |

> 完整开源项目借鉴与版本/许可证溯源：[`docs/UPSTREAM-REUSE.md`](./docs/UPSTREAM-REUSE.md)  
> 多平台推广文案与目录提交清单：[`docs/LAUNCH-KIT.md`](./docs/LAUNCH-KIT.md)

---

## 开源许可证

[MIT](./LICENSE)
