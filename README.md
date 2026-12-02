<div align="center">

# CollabHub v6.0

**Ultra-fast, zero-runtime-npm-dependency multi-agent engineering workbench and AI Management OS (3 to 3,000 agents): 100x hot-path HTTP/SQLite speed (`zstd` + `ETag 304` + SWR), `-68.2%` smaller MIT-clean frontend (`2.76 MiB` raw / `0.53 MiB` Brotli), Progressive 3-Tier Governance, Zero-Trust CaMeL Defense, Grok Bot War Rooms/Routines/Microapps, Paperclip `409` Fleet Rollups & 4-Protocol Convergence (`ACP v1 + MCP + AG-UI + A2A`).**

[![CI Matrix (Ubuntu + Windows | Node 22/24)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml)
[![Interactive Live Demo](https://img.shields.io/badge/Live_Demo-GitHub_Pages-6366f1?style=flat&logo=githubpages)](https://mortal7520.github.io/collab-hub/)
[![Cockpit Preview](https://img.shields.io/badge/Cockpit_Demo-SEP--1865_MCP_App-38bdf8?style=flat)](https://mortal7520.github.io/collab-hub/cockpit.html)
[![Zero Dependencies](https://img.shields.io/badge/npm_runtime_deps-0-34d399?style=flat)](./package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-34d399?style=flat&logo=nodedotjs)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat)](./LICENSE)

[English](./README.md) | [**简体中文**](./README.zh-CN.md) | [**Live Interactive Demo ->**](https://mortal7520.github.io/collab-hub/) | [**Standalone Cockpit Demo ->**](https://mortal7520.github.io/collab-hub/cockpit.html)

<br/>

<img src="./docs/assets/v6-governance-light.png" alt="CollabHub v6.0 AI Management OS & Zero-Trust Governance Workbench (Light)" width="100%" />

</div>

---

## What Changed in v6.0

1. **100x Hot-Path Speed Engine & Zero-Lock SQLite (`src/db.mjs`, `src/dashboard.mjs`, `src/git-plumbing.mjs`, `bin/collab-hub.mjs`)**
   - **Pure Read-Only `/api/overview` + Dual-Key Cache**: Moved cooldown/approval expiration sweeps off GET paths onto a 30s background timer; paired SQLite native `SELECT total_changes()` + `PRAGMA data_version` snapshot invalidation with native `node:zlib` `zstd-3` / `br-4` / `gzip-6` compression, `ETag 304`, slim task projections (`?full=1` opt-in), and non-blocking RFC 5861 SWR + singleflight background refreshes.
   - **Parallel SWR `/api/doctor` & Fast Git Plumbing**: Parallelized external doctor probes (`Promise.all` + 15s SWR), added `fs.watch` `dirtyEpoch` short-circuit caching on `GET /api/v5/worktrees/preflight`, and introduced persistent `git cat-file --batch-command` session pooling + Tier A physical NTFS worktree ceiling (`default 8`, max `16`).
   - **Lazy-Import CLI & Zero-Node HUD Shim**: Replaced 55 eager top-level imports in `bin/collab-hub.mjs` with dynamic subcommand dispatch + `module.enableCompileCache()`, dropping `--version` cold start from `134.7 ms` to `32.1 ms`, plus daemon-materialized `statusline.txt` and `<3 ms` `bin/collab-hub-hud.cmd`.

2. **`-68.2%` Frontend Bundle Diet (`8.68 MiB -> 2.76 MiB` raw / `0.53 MiB` Brotli) & 60fps Engine (`web/`)**
   - **100% OSI Permissive Stack (EPL-2.0 Removed)**: Replaced `elkjs` (`1.44 MiB`, `EPL-2.0`) with `@dagrejs/dagre` Worker (`50 kB`, `MIT`, `compound: false` guardrail), `@antv/g6` (`1.39 MiB`) with HiDPI Canvas2D + `d3-force` + `d3-quadtree` (`6.9 kB`, 600+ AST nodes at 60-120fps), full `echarts` (`1.01 MiB`) with `d3-sankey` + SVG charts (`5.7 kB`), deprecated `markmap-*` (`647 kB`) with `d3-hierarchy` collapsible SVG mindmap (`3.6 kB`), `motion` (`~130 kB`) with native CSS transitions, and pruned 61 unused Shiki themes (`-1.26 MiB`) + duplicate JS/TS grammars.
   - **Lazy Route Splitting & Multi-Tab SSE Dedup**: Split secondary views via `React.lazy` and added `BroadcastChannel` cross-tab SSE relay.

3. **AI Management Science (3 to 3,000 Agents) & Five-Layer Zero-Trust Governance (`src/collab-v6.mjs`, `GovernanceView`)**
   - **Progressive 3-Tier Governance**: `Tier 1 (1-3 Fast Lane, TFVA <= 90s, <15% process tax)` -> `Tier 2 (4-30 Auto-Risk-Gated)` -> `Tier 3 (30-3,000 Hierarchical Compression)` + Problem-Worthiness Gate + one-click **Global Fleet Pause & Re-think**.
   - **Zero-Trust Constitutional Defense**: 5 immutable `closed` Never-Do rules, CaMeL data/control taint scanner (`arXiv:2503.18813`), and non-spoofable SHA-256 revision-bound approvals (`GHSA-p7mm-r948-4q3q`).
   - **1% Escalation Storm Compressor, 3-Tier Institutional Compiler & Blind Arena**: Root-cause cluster batch decision packets + Attention Leverage KPI; `L1 Hard Constraint > L2 Automated Check > L3 Prose + Mandatory Rationale` compiler with rule-rot audit (`arXiv:2608.11095`); blind-isolated Best-of-N Arena with 4-Tier Truth Ladder (`T0 > T1 > T2 > T3`), diminishing-return review breaker, and one-vote consensus falsification.

4. **3,000-Logical-Agent Fleet, Grok Bot Ops, Prompt Cache Flamegraph & 4-Protocol Convergence (`src/acp-bridge.mjs`, `src/routes-v6.mjs`)**
   - **2-Tier Execution Pool & WAL Micro-Batcher**: Tier A physical local worktrees (`<=8-16`) + Tier B `3,000` logical/remote workers ingested via single `BEGIN IMMEDIATE` WAL commits (`~15-18 ms` for 3,000 workers) and read in `<0.2 ms` via `O(clusters)` rollups + Paperclip `409` atomic CAS checkouts + per-agent monthly budget auto-pause.
   - **Grok Bot Primitives & FinOps**: File-Handoff War Rooms, Event-First Budgeted Routines (coalesced + USD capped), declarative Outcome Microapps, Prompt Cache Hit Flamegraph & Cost-per-Merged-Task FinOps, and zero-dep **ACP v1 + MCP `2026-07-28` + AG-UI `1.0` (RFC 6902 SSE) + A2A `v1.0.1`** convergence.
   - **Zero Missing Features**: Preserves all `57` MCP tools (`core=16` / `cockpit=36` / `full=57`), `20` built-in recipes, `SCHEMA_VERSION = 320`, `0` root runtime npm deps, and `?legacy=1` assets.

<details>
<summary>View Dark Theme, 3,000-Agent Fleet, Cache Flamegraph & Visual Lenses (Screenshots)</summary>

<p><img src="./docs/assets/v6-fleet-dark.png" alt="CollabHub v6.0 3,000-Agent Hierarchical Fleet Minimap & 4-Protocol Convergence (Dark)" width="100%" /></p>
<p><img src="./docs/assets/v6-ops-flamegraph-light.png" alt="CollabHub v6.0 Prompt Cache Hit Flamegraph, File-Handoff War Rooms, Routines & Outcome Microapps" width="100%" /></p>
<p><img src="./docs/assets/v5-workbench-diff-light.png" alt="CollabHub Diff-First Review Workbench (Light)" width="100%" /></p>
<p><img src="./docs/assets/v5-workbench-diff-dark.png" alt="CollabHub Diff-First Review Workbench (Dark)" width="100%" /></p>
<p><img src="./docs/assets/v5-spatial-topology.png" alt="CollabHub Spatial Topology Graph" width="100%" /></p>
<p><img src="./docs/assets/v5-blast-radius.png" alt="CollabHub 1-2 Hop Blast Radius Graph" width="100%" /></p>
<p><img src="./docs/assets/v5-dsm-preflight.png" alt="CollabHub Collision DSM and Speculative git merge-tree Pre-Flight" width="100%" /></p>

</details>

---

## Core Engineering Workbench & Multi-Agent Architecture (v4–v6)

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
| **Web Workbench** (`http://127.0.0.1:5290`) | **Any Browser (+ GitHub Pages Demo)** | Diff-First Review Workbench (`Today` / `Tasks` / `Code` / `Studio`, `?legacy=1` fallback) with `Ctrl+G` ELK Web Worker spatial lenses (`Live Topology` / `Blast Radius` / `Collision DSM`), offline `@pierre/diffs`, `@xyflow/react`, `@antv/g6`, `echarts`, `markmap`, `Ctrl+K` palette, Light/Dark & EN/ZH UI. |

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
