<div align="center">

# CollabHub v5.0

**Local-first Diff-First engineering workbench and multi-agent control plane with zero runtime npm dependencies (Node >= 22.13 SQLite + pre-bundled React 19 / Vite 6 frontend + isolated ELK Web Worker).**

[![CI Matrix (Ubuntu + Windows | Node 22/24)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml)
[![Interactive Live Demo](https://img.shields.io/badge/Live_Demo-GitHub_Pages-6366f1?style=flat&logo=githubpages)](https://mortal7520.github.io/collab-hub/)
[![Cockpit Preview](https://img.shields.io/badge/Cockpit_Demo-SEP--1865_MCP_App-38bdf8?style=flat)](https://mortal7520.github.io/collab-hub/cockpit.html)
[![Zero Dependencies](https://img.shields.io/badge/npm_runtime_deps-0-34d399?style=flat)](./package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-34d399?style=flat&logo=nodedotjs)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat)](./LICENSE)

[English](./README.md) | [**简体中文**](./README.zh-CN.md) | [**Live Interactive Demo ->**](https://mortal7520.github.io/collab-hub/) | [**Standalone Cockpit Demo ->**](https://mortal7520.github.io/collab-hub/cockpit.html)

<br/>

<img src="./docs/assets/v5-workbench-diff-light.png" alt="CollabHub v5.0 Diff-First Review Workbench (Light)" width="100%" />

</div>

---

## What Changed in v5.0

1. **Diff-First Engineering Workbench (`TodayView`, `DiffReviewPane`, `LiveConsoleDock`)**
   - **Code Diff Stage by Default**: Opens directly to changed worktree files rendered via offline `@pierre/diffs` (Shiki syntax highlighting, split/unified view, inline reviewer comments, rework dispatch, and strictly verified merges).
   - **Real Structured Execution Steps (`src/step-parser.mjs`, `GET /api/v5/tasks/steps`)**: Parses live agent output into `tool_call`, `file_edit`, and `test_run` steps inside SQLite `task_steps`, driving the bottom `Steps` timeline and HUD `step_pips` progress bars without spurious `/api/overview` reloads.
   - **Contextual 5-State HITL Inspector (`ContextualInspector`)**: Groups mid-flight steering injection, gate approval/resume, causal checkpoint forking, test-tampering scans, typed handoff validation, and collapsible SHA-256 Evidence Receipts in one right-hand pane.
   - **Full Light & Dark Parity**: Precision Obsidian dark mode and crisp daylight canvas, toggleable from the top bar alongside EN / ZH UI switching and `Ctrl+K` command palette.

<details>
<summary>View Dark Theme & Spatial Visual Lenses (v5.0 Screenshots)</summary>

<p><img src="./docs/assets/v5-workbench-diff-dark.png" alt="CollabHub v5.0 Diff-First Review Workbench (Dark)" width="100%" /></p>
<p><img src="./docs/assets/v5-spatial-topology.png" alt="CollabHub v5.0 Spatial Topology with Isolated ELK Web Worker" width="100%" /></p>
<p><img src="./docs/assets/v5-blast-radius.png" alt="CollabHub v5.0 1-2 Hop Blast Radius Graph" width="100%" /></p>
<p><img src="./docs/assets/v5-dsm-preflight.png" alt="CollabHub v5.0 Collision DSM and Speculative git merge-tree Pre-Flight" width="100%" /></p>

</details>

2. **Web Worker ELK Spatial Topology, Blast Radius & Collision DSM (`Ctrl+G`)**
   - **Isolated `elkjs@0.12.2` ES Web Worker (`v4-assets/elk-worker-*.js`)**: Runs layered graph layout off the main thread (`~2-6ms` typical batches) with 3-tier Semantic Zoom LOD and persisted node pins (`GET/PUT /api/v5/ui-layout`), plus draggable DAG dependency edges protected by server-side `409 DAG_CYCLE` checks (`POST /api/tasks/dependencies`).
   - **1-2 Hop Blast Radius Lens**: Traces affected callers, exposed HTTP endpoints, touched SQL tables, and required test files before editing core modules.
   - **Collision DSM & Speculative `git merge-tree` Pre-Flight (`BG-6`)**: Detects cross-branch file overlaps, semantic collisions, circular imports (`arch-health`), and live 3-way `git merge-tree --write-tree` / uncommitted overlaps (`GET/POST /api/v5/worktrees/preflight`) without mutating `main` or active worktrees.
   - **Live `fs.watch` Worktree Sync (`src/worktree-watcher.mjs`)**: Debounces source edits inside active worktrees into in-memory `worktree.changed` SSE events to refresh diffs and preflight state live while ignoring `.git/`, `node_modules/`, and temp files.

3. **Causal Git Checkpoint Forking & Dormant Engine Controls (`src/collab-v5.mjs`, `StudioView`)**
   - **Causal Trace Fork (`POST /api/v4/trace-replay/fork`)**: Writes a hidden Git ref (`refs/collabhub/checkpoints/<newTaskId>`), checks out a parallel worktree at that exact commit SHA, and records high-priority mid-flight steering in one SQLite WAL transaction.
   - **Studio Quality, Self-Evolution & Compression**: `StudioView` (`Memory & Health`) directly invokes `POST /api/quality/audit` (`strict: true`), `GET/POST /api/system/evolve`, and `POST /api/context/compress`.

4. **8 Multi-Agent Failure-Proofing Core Engines (`src/collab-v4.mjs`, `src/routes-v4.mjs`)**
   - **Mid-Flight Steering Queue** (`POST /api/tasks/steer`, `collab-hub steer`) injects priority constraints into running tasks without killing progress.
   - **Typed Handoff Contracts** (`POST /api/v4/handoffs/validate`, `collab-hub handoffs`) block unverified handoffs when test exit codes fail without declared open risks or modified files disagree with git state.
   - **Diff Test-Tampering Detector** (`POST /api/v4/diff/tamper-check`) catches `test.skip`, commented assertions, and net assertion removals before merge.
   - **Worktree Semantic Collision & Port Isolation** (`GET /api/v4/worktrees/collisions`, `collab-hub worktree-collisions`) catches 1-hop shared dependency hubs across branches and tracks isolated port ranges.
   - **Causal Trace Replay, Memory Freshness & Rule Parity** (`GET /api/v4/trace-replay`, `/api/v4/memory/freshness`, `/api/v4/rules/parity`) detect stale referenced paths, speculative unverified notes, and drift across `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`.
   - **Batch Token/USD Circuit Breakers & Cooldown Reroutes** (`POST /api/v4/batch-budgets`, `/api/v4/deferred-resumes`, `/api/v4/parallelism/check`) cap infinite loop burn and offer cross-lane reroutes on rate limits.

---

## Why CollabHub?

If you run **Claude Code**, **Codex**, **Antigravity**, **Cursor**, **Windsurf**, **Cline**, or **Ollama** together, four practical problems hit immediately:

1. **You cannot tell who is working or waiting in 2 seconds** — scrolling through long logs and JSON output wastes context and focus.
2. **Orchestration disappears when you close a browser tab** — instead of staying docked inside your IDE sidebar, Desktop chat pane, StatusBar, and terminal.
3. **Clients drift and overwrite each other's files** — duplicated MCP configs, accidental plaintext API keys, out-of-sync `SKILL.md` / `AGENTS.md` rules, and parallel agents editing the same module.
4. **Hard bugs get weak models (and typos get flagship models)** — plus finished prompts lack an automated check against stubs, empty catch blocks, and circular imports.

**CollabHub fixes all four in one local-first SQLite hub with Light/Dark monochrome UI:**

- **Glanceable Visual Overview & SEP-1865 Cockpit (`public/glance-diagrams.js`, `src/mcp-app-ui.mjs`)** — See blockers first in the sticky **Needs You** bar (1-click `Approve` / `Reject` / `Take Control Done` / `Resume` + `Alt+J`), an **Animated Orthogonal Circuit Map** (only active/blocked wires animate), a 1-row **Agent Herd** status list with 5-pip step bars, and a **Multi-Agent Swimlane Timeline** with dashed handoff connectors across both Light (`#ffffff`) and Dark (`#09090b`) themes.
- **Terse Briefs, Cross-Project Skill Guides & Self-Dogfood (`collab-hub glance`, `brief --mode glance`, `skills-hub guide`, `dogfood`)** — Cut startup hook text down to a tight <=540-char `glance` summary, point projects to reusable local skills/assets without dumping huge Markdown files into context, run live HTTP + quality probes (`POST /api/tasks/resolve` for human take-control, silent interval triggers that stay quiet when nothing changes, automatic `cooldown.reset_ready` wake detection), and generate pragmatic cross-family adversarial review prompts.
- **Dual-Graph Engineering Map, Architecture Health & Verifiable Receipts (`collab_graph`, `collab_evidence`)** — Scan modules, endpoints, tables, and tests into PageRank + Blast Radius graphs (plus circular dependency, complexity hotspot, and duplicate-block detection via `arch_health`) linked to evidence receipts.
- **Headroom-Style Local Context Compression & Caura-Style Memory Lineage (`collab_usage`, `collab_memory_write`)** — Fold repetitive JSON arrays, deduplicate logs while keeping errors, trim diffs locally, tier memory notes (`speculative`, `observed`, `verified`) with `supersedes_slug` lineage, and parse Codex `[mcp_servers.<id>.env]` TOML sub-tables cleanly.
- **Runtime Execution Brakes & Approval Gates (`collab_approvals`)** — Enforce scope rules, fan-out limits, and retry brakes backed by `payload_sha256`-bound approvals and `POST /api/tasks/resolve`.
- **5-Lane Strength Router, Live Token Ledger & Cross-Family Review (`collab_plan`, `collab_usage`)** — Route heavy audits to Codex/Claude and small chores to free local Ollama, track token spend and MCP calls without ever storing prompts, and pair edits with independent cross-family review.
- **57 MCP Tools (`core` 16 / `cockpit` 36 / `full` 57) + Streamable HTTP `/mcp`** — Keep tool definitions tight for your active workflow.

---

## 60-Second Quickstart

Requires **Node.js >= 22.13.0** (uses built-in `node:sqlite` — **zero** runtime `npm` dependencies).

```bash
# Install globally (stable persistent paths for autostart & IDE extensions)
npm install -g collab-hub
# Or run from a local clone before npm publish: git clone https://github.com/mortal7520/collab-hub.git && cd collab-hub

# 1. Detect all 14 local AI clients & configure zero-secret MCP + StatusLine + Session Hooks + hydrate workspace (.bak backup first)
collab-hub setup --profile cockpit --bootstrap --confirm

# 2. Install the Sticky Always-On Native Extension into VS Code / Cursor / Windsurf / Antigravity / Kiro
collab-hub install-plugins --confirm

# 3. Auto-start the local hub & pop out the Always-On Resident Floating Cockpit
collab-hub cockpit --dock
```

Or preview instantly with zero global setup via TUI demo / Docker / autostart:

```bash
# 24-bit TrueColor interactive terminal cockpit (`--demo` works on any fresh machine)
npx -y collab-hub tui --demo

# Enable zero-admin OS autostart (macOS LaunchAgent / Linux systemd --user / Windows Task Scheduler)
collab-hub autostart install --confirm

# Run via Docker (Streamable HTTP /mcp + Web Workbench on port 5290)
docker build -t collab-hub . && docker run --rm -p 5290:5290 -v collabhub-data:/data collab-hub
```

---

## 1. Always-On Resident UI Inside Every Agent

<img src="./docs/assets/cockpit-v3-showcase.svg" alt="CollabHub v3.3 Native IDE Sidebar, SEP-1865 Cockpit & Smart Router" width="100%" />

| Surface | Host Agents Supported | Always-On & Chat-Adjacent Behavior |
| :--- | :--- | :--- |
| **In-Chat MCP App Strip & Pill** (`ui://collab-hub/chat-strip.html`, `cockpit.html`) | **Antigravity (`inline` / `aux_pane` / `global`), Claude Desktop, Codex Desktop, VS Code Chat** | `collab_plan` & `collab_usage` render an interactive inline strip inside chat with 1-click **`ui/update-model-context`** (`Attach to Chat` pill) and sticky side-pane toggle. |
| **Web AI Browser Companion** (`extensions/collab-hub-browser/`) | **claude.ai, chatgpt.com, gemini.google.com, muse.ai, DeepSeek, Grok, Perplexity** | Zero-dep Chrome/Edge MV3 **Shadow DOM** pill anchored beside the chat box: live usage, `"Route Draft"`, and `"Insert Context into Chat"` (zero cookies touched). |
| **Native IDE Extension** (`extensions/collab-hub-vscode/`) | **VS Code, Cursor, Windsurf, Antigravity IDE, Kiro** | Pinned StatusBar + Activity Bar & Panel views (`retainContextWhenHidden`) + **`@collabhub`** Chat Participant (`/route`, `/usage`, `/roster`) + `Pin Beside Chat` (`Ctrl+Alt+C`) & `Copy Ctx`. |
| **Terminal Native HUD & Split** (`extensions/terminal-hud/`) | **Claude Code CLI (`statusLine`), Codex CLI, Gemini CLI, OpenCode, tmux, Zsh, PowerShell, WSL** | `<30ms` SQLite `statusLine`, 36-col tmux/Windows Terminal side split (`collab-hub cockpit --split`), and 24-bit TUI (`collab-hub tui`). |
| **Pinned Floating Dock & PWA** (`?mode=dock`, `manifest.webmanifest`) | **macOS, Windows, Linux Desktops** | Frameless always-on-top compact dock (`collab-hub cockpit --dock --pin`) sitting cleanly beside Claude/Codex Desktop + installable PWA. |
| **Web Workbench** (`http://127.0.0.1:5290`) | **Any Browser (+ GitHub Pages Demo)** | Diff-First Review Workbench (`Today` / `Tasks` / `Code` / `Studio`, `?legacy=1` fallback) with `Ctrl+G` ELK Web Worker spatial lenses (`Live Topology` / `Blast Radius` / `Collision DSM`), offline `@pierre/diffs`, `@xyflow/react`, `@antv/g6`, `echarts`, `markmap`, `@excalidraw/excalidraw`, `Ctrl+K` palette, Light/Dark & EN/ZH UI. |

<img src="./docs/assets/tui-v2-showcase.svg" alt="CollabHub v3.3 24-bit Command TUI & Live Terminal StatusLine HUD" width="100%" />

---

## 2. Supported Market Clients & Ecosystem (14 Clients)

CollabHub detects, imports, probes, and safely syncs configurations (with automatic `.bak` backups and inline-secret blocking) across **14 mainstream AI clients**, handling their exact JSON/TOML schemas (`mcpServers`, `mcp_servers`, `servers`, `mcp`, `context_servers`):

`Antigravity` | `Claude Code` | `Claude Desktop` | `Codex` | `Cursor` | `Windsurf` | `VS Code Copilot` | `Gemini CLI` | `Cline` | `Roo Code` | `OpenCode` | `Zed` | `Continue` | `Kiro`

Plus auto-discovery for **Ollama**, **LM Studio**, **vLLM**, **Aider**, **Qwen CLI**, and environment-ready **OpenAI / DeepSeek / OpenRouter / SiliconFlow** gateways — **never reading or echoing raw API keys**.

---

## 3. Real-Time Cross-Agent Usage & Smart Capability Router

### Live Cross-Agent Usage (`collab_usage` / `GET /api/usage/live` / `collab-hub usage`)
- **Every MCP Call Counted**: Both stdio and Streamable HTTP `/mcp` automatically record `client_id`, `transport`, `profile`, call count, errors, and last tool in `client_usage_telemetry`.
- **Metadata-Only Local Session Aggregation**: Bounded, cached scans compute today/7-day tokens, `tok/min` burn rate, 24h hourly throughput sparklines, and API-equivalent USD cost estimates (`$0` for Ollama/local models) with a hard privacy guarantee (`privacy_note: "metadata_only_no_prompts"`).

### Capability & Model-Strength Smart Router (`collab_plan` / `POST /api/route/recommend` / `collab-hub plan`)
Inspired by [`lm-sys/RouteLLM`](https://github.com/lm-sys/RouteLLM) (complexity stratification) and [`BerriAI/litellm`](https://github.com/BerriAI/litellm) Router (cooldown/latency/cost awareness), CollabHub scores every online agent on 10 bilingual task categories (`coding`, `security_audit`, `architecture`, `frontend_ui`, `copywriting`, `long_context`, `linux_ops`, `debugging`, `research`, `fast_cheap`) and returns transparent `routing_reasons[]`:

```bash
$ collab-hub plan --prompt "Security audit of SSRF and HMAC webhook boundaries" --strategy quality
# -> Illustrative summary from JSON output: Codex (gpt-5-codex, flagship) | security_audit=96/100 | flagship_boost_for_high_complexity(+8)

$ collab-hub plan --prompt "Quick log formatting summary" --strategy cost
# -> Illustrative summary from JSON output: Ollama Qwen (local, free) | fast_cheap=99/100 | strategy=cost(free:+24)

$ collab-hub glance
# -> NEEDS YOU: 1 | working 1 | idle 3 | offline 0 | merges 0

$ collab-hub brief --mode glance
# -> Compact <=540-char session brief with online agents, approvals, core files & skill guides

$ collab-hub skills-hub guide --query "ui motion diagrams"
# -> Returns matching cross-project skill and asset pointers without loading large docs into context

$ collab-hub dogfood --ephemeral --json
# -> Probes /, /cockpit, /api/health, /api/glance, /api/overview, /api/doctor, runs quality gate & adversarial brief
```

---

## 4. Streamable HTTP `/mcp` & Context-Budget Profiles (57 Tools)

Don't waste 20k context tokens on tool definitions you aren't using. Pick your profile:

| Profile | Tools | Designed For |
| :--- | :---: | :--- |
| `--profile core` | **16** | Tight context budgets: Cockpit, Roster, Smart Plan, Dispatch, Poll, Cancel, Tasks, Shared Rooms, Handoff Pack, Native Handoff, Full Worktree Flow (`create`/`review`/`verify`/`merge`), Live Usage |
| `--profile cockpit` | **36** | **Recommended default**: `core` + Dual-Graph (`collab_graph`, `collab_evidence`, `collab_approvals`), Self-Evolution (`collab_evolve`), Consensus, Artifacts, Budgets, Triggers, Webhooks, MCP Hub, Meta-MCP Call/Find, Skills Sync, Diff Comments, Merge Queue, Self-Check & Auto-Heal |
| `--profile full` | **57** | Power orchestrators: everything above + FTS5 Memory, Code Toolkit (`ast-grep`, `repomix`, `markitdown`, `beads`, `cass`), Multi-Stage DAG Workflows, `team-sprint` / `dual-graph-mission` Playbooks & Dynamic Agent Registry |

Connect over **stdio** (`npx collab-hub mcp --profile cockpit`) OR **Streamable HTTP** (`POST/GET/DELETE http://127.0.0.1:5290/mcp?profile=cockpit` with strict loopback `Host` & `Origin` protection).

---

## 5. Full Engineering & Safety Architecture

- **Zero-Secret All-Agent MCP Hub & Meta-MCP Lazy Router**: Blocks inline API keys (`sk-`, `ghp_`, `AIza`, UTF-16LE/BE checks) on read/write; only allows safe `${ENV_VAR}` placeholders (explicitly banning `${cmd:...}` shell injection); DNS-resolving SSRF guard blocks private/CGNAT/link-local metadata IPs.
- **Cross-Agent Skills & Rules Sync**: Syncs `SKILL.md` directories and project rules (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursor/rules/project.mdc`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) with Dry-Run unified diffs and `.bak` backups.
- **Worktree Isolation, Inline Diff Comments & Speculative Merge Queue**: Parallel agents work in isolated Git worktrees; pre-flight checks use side-effect-free `git merge-tree --write-tree` to detect semantic collisions before touching `main`.
- **Living Shared Rooms, Consensus, Artifact Vault & Budgets**: Path-glob leases with TTLs, per-agent `/inbox/` staging with confirmed promotion, arbitration rounds, redacted artifacts, daily token/call policies (`warn`/`downgrade`/`block`), and **SSRF-guarded HMAC-SHA256 Signed Webhooks** for Slack, Discord, Feishu, DingTalk, and Telegram.
- **Programmatic ESM SDK** (`package.json` `"exports"`):
  ```js
  import { createCollabHub, classifyTaskIntent, getLiveAgentUsage } from 'collab-hub';
  const hub = await createCollabHub({ port: 5290 });
  ```

---

## Configuration (Environment Variables)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `COLLAB_HUB_HOME` | `~/.collab-hub` | Runtime directory (`hub.db`, shared rooms, hot backups, logs, `integrations.json`) |
| `COLLAB_HUB_WORKSPACE` | Current working directory / `~/workspace` | Root workspace scanned for Git repos, worktrees & project rules |
| `COLLAB_HUB_PORT` | `5290` | Loopback dashboard, SSE & Streamable HTTP `/mcp` port (`127.0.0.1` only) |
| `COLLAB_HUB_MCP_PROFILE` | `full` (setup defaults to `cockpit`) | Default MCP tool profile (`core` \| `cockpit` \| `full`) |
| `AGENT_MAIL_URL` | `http://127.0.0.1:5291` | Optional companion MCP Agent Mail endpoint |

> Full documentation of upstream open-source inspirations & provenance: [`docs/UPSTREAM-REUSE.md`](./docs/UPSTREAM-REUSE.md).  
> Ready-to-use launch posts & directory checklist: [`docs/LAUNCH-KIT.md`](./docs/LAUNCH-KIT.md) | Machine-readable index: [`/llms.txt`](./public/llms.txt).

---

## Comparison

| Feature | Single-Client Dashboards | Cloud Router Proxies | Raw MCP Config Files | **CollabHub v5.0** |
| :--- | :---: | :---: | :---: | :---: |
| **Zero runtime npm dependencies (local-first)** | Rarely | No | N/A | **Yes (Node 22+ built-ins)** |
| **Sticky Always-On UI *inside* IDE / Desktop / CLI** | IDE-locked | Web only | No | **Yes (VS Code/Cursor/Windsurf/AGY/Kiro/Claude/Codex/TUI/Dock)** |
| **Real-time usage across 14 clients (zero prompt leak)** | 1 client | Proxy-only | No | **Yes (stdio + `/mcp` + local sessions)** |
| **5-Lane router, First-Principles & Self-Evolution** | No | API-only | No | **Yes (Selective work-orders + Bayesian calibration + self-upgrades)** |
| **Zero-secret multi-client MCP & Skills/Rules sync** | No | No | Manual copy | **Yes (Dry-Run diff + `.bak` + secret scanner)** |
| **Speculative Git Merge Queue & Shared Rooms** | Partial | No | No | **Yes (`git merge-tree` + TTL file leases)** |

## License

[MIT](./LICENSE) — Built with zero runtime bloat for engineers orchestrating real multi-agent workflows.
