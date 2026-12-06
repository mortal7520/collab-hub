<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/logo-light.svg" />
  <img src="./docs/assets/logo-light.svg" alt="CollabHub v8.0" width="320" />
</picture>

<p><strong>Run Claude Code, Codex, Gemini, and Cursor side by side. Modular detachable micro-kernel, isolated diffs, hard budgets, zero npm dependencies.</strong></p>

<p>
  <a href="https://mortal7520.github.io/collab-hub/?lang=en"><strong>Try Interactive Demo</strong></a> |
  <a href="#quickstart"><strong>30-Second Quickstart</strong></a> |
  <a href="#why-collabhub"><strong>Why CollabHub</strong></a> |
  <a href="https://mortal7520.github.io/collab-hub/cockpit.html?lang=en"><strong>Cockpit Preview</strong></a> |
  <a href="./README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <a href="https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml"><img src="https://github.com/mortal7520/collab-hub/actions/workflows/ci.yml/badge.svg" alt="CI Matrix (Ubuntu + Windows | Node 24/26)" /></a>
  <a href="https://mortal7520.github.io/collab-hub/?lang=en"><img src="https://img.shields.io/badge/Live_Demo-Interactive_Sandbox-0ea5e9?style=flat" alt="Interactive Demo" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/runtime_npm_deps-0-10b981?style=flat" alt="Zero runtime npm dependencies" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-334155?style=flat" alt="MIT License" /></a>
</p>

<br/>

<a href="https://mortal7520.github.io/collab-hub/?lang=en">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/v6-hero-workbench-dark-en.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/v6-hero-workbench-en.png" />
    <img src="./docs/assets/v6-hero-workbench-en.png" alt="CollabHub Diff-First Multi-Agent Engineering Workbench" width="100%" />
  </picture>
</a>

<p><sub>Click the screenshot above to open the live browser sandbox. No install, no sign-in: approve gates, scan diffs, pause fleets, and fork checkpoints right in your browser.</sub></p>

</div>

---

## Native CLI sessions

Run `collab-hub session providers` to check installed commands and supported flags. Add `--check-login` to query the selected runtime and profile with the official Codex or Claude status command. AGY reports `unsupported` because its CLI has no dedicated login-status command. A real turn verifies account access. Use `session create --provider agy --dir . --prompt "Inspect the release notes"` to start a native CLI conversation. Continue it with `session resume --provider agy --dir . --session-id ID --prompt "Check the CLI example"`. A stable `--request-id` identifies a single turn across retries. Windows uses Windows executables by default. Select `--runtime wsl` for an explicitly configured Linux account.

For implementation, add `--intent implement` in a linked worktree and approve the returned request. For an independent Codex or Claude review, pipe a JSON object containing `spec`, `diff` and `evidence` strings to `collab-hub session review --provider claude --dir .`. The first response contains the review. Later receipt lookups return metadata. Desktop clients can submit these same actions through `collab_dispatch` using `session_action`. Discover each app's own sidebar actions with `collab-hub session providers --surface desktop`.

To add another account or a compatible CLI, add an entry under `cliSessionProviders` in the operator's `integrations.json`. For example, an entry named `review-team` can set `protocol` and `command` to `claude` and `profile_dir` to the absolute path of an existing Claude login directory. Select it with `--provider review-team`. Native Codex and Claude support this account selection. An ACP-compatible program can register its own command with `protocol` set to `acp`. For a WSL installation outside the default user path, set `wsl_path` to the executable and `wsl_path_prefix` to an array of absolute Linux directories containing its runtime. Check the advertised capabilities with `session providers`.

For a persistent session, pipe a JSON object with `stable` project instructions and `dynamic` turn context to `session create --context-stdin --prompt "List the affected files"`, along with your provider and directory. Send the same fields with `session resume --session-id ID`. CollabHub sends changed context and reports the actual prompt size in `sent_bytes`. Set `"reanchor":true` after compaction to send the full frame.

## How It Works

CollabHub is a **local-first engineering workbench and MCP control plane** built with native Node.js (`>= 24.10.0`, zero runtime npm packages). Keep your existing AI tools and accounts; CollabHub coordinates them from one place.

| | Step | What Happens |
| :---: | :--- | :--- |
| **01** | **Connect your tools** | Auto-detects Claude Code, Codex, Antigravity, Cursor, Windsurf, VS Code, Cline, OpenCode, Gemini CLI, and Ollama without migrating API keys. |
| **02** | **Isolate every change** | Runs each task in its own Git worktree with line-level diff review, automatic test-tamper checks, and read-only `git merge-tree` conflict pre-flight. |
| **03** | **Approve, merge, or scale** | Stay in zero-ceremony Fast Lane for 1 to 3 daily agents, or switch on cluster approvals, hard budget caps, and blind model arenas as your fleet grows. |

---

<a id="quickstart"></a>

## 30-Second Quickstart

Requires **Node.js `>= 24.10.0`** and Git. Zero npm runtime dependencies to download.

```bash
# 1. Try immediately without cloning
npx -y github:mortal7520/collab-hub dashboard
```

For daily work with persistent MCP server registration across your IDEs and CLIs:

```bash
# 2. Clone once and launch the local workbench
git clone https://github.com/mortal7520/collab-hub.git
cd collab-hub
npm start
```

Open **`http://127.0.0.1:5290`**. On an empty database, the built-in **Onboarding Launchpad** lets you:
1. Auto-detect installed AI clients and wire MCP + hooks safely (automatic `.bak` backups on every edited config).
2. Scan your repository into the local dependency & blast-radius graph and enable default safety brakes.
3. Launch the interactive sample mission (`?demo=1`) in one click.

Prefer the terminal? Run `npm run setup -- --confirm` to configure clients, `node bin/collab-hub.mjs tui` for the 24-bit TrueColor terminal workbench, or `node bin/collab-hub.mjs --help` for the full CLI.

---

<a id="why-collabhub"></a>

## CollabHub Is Right for You If

- You run **3 to 10 coding agents** across terminals and IDEs and keep forgetting who is waiting for your approval or login.
- Two agents edited the same module at once and **silently overwrote each other's code**.
- A stuck retry loop **burned through your token budget** while you stepped away.
- Your **MCP servers, `AGENTS.md` / `CLAUDE.md`, and skills** keep drifting out of sync across Claude Code, Codex, Cursor, and Windsurf.
- You want to scale from **3 daily agents to 30 or 3,000** without drowning in approval alerts or rubber-stamp AI self-reviews.

**Works with 14 clients & 4 open protocols:** Claude Code, Claude Desktop, Codex, Antigravity, Cursor, Windsurf, VS Code, Cline, Roo Code, OpenCode, Zed, Kiro, Gemini CLI, and Ollama, over **MCP (`2026-07-28`)**, **ACP v1 (`JSON-RPC 2.0 NDJSON`)**, **AG-UI `1.0` (`RFC 6902 SSE`)**, and **A2A `v1.0.1`**.

---

## What You Get Out of the Box

### 1. Diff-First Worktree Review & Safe Merge Queue
Stop scrolling through thousand-line terminal transcripts. Every isolated agent branch lands directly in a syntax-highlighted split/unified diff stage (`@pierre/diffs`), paired with line-anchored review comments, automatic detection of weakened/skipped test assertions, mid-flight steering without killing sessions, causal checkpoint forking, and a serialized Merge Queue guarded by speculative `git merge-tree` conflict pre-flight.

### 2. Live Cost Ledger, Prompt Cache Flamegraph & Hard Budget Caps
See what every client spent and how much prompt caching saved, computed locally from metadata with zero prompt content uploaded. Set hard per-batch and per-agent monthly USD caps that automatically pause runaway loops before they burn your quota.

<p align="center">
  <img src="./docs/assets/v6-studio-en.png" alt="CollabHub Studio — 7-Day Token Flow Sankey, Completion Rate and Budget Guardrails" width="100%" />
</p>

### 3. Zero-Secret MCP Hub & Cross-Client Skills / Rules Sync
Audit and synchronize MCP servers, `SKILL.md` directories, and dialect rules (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursor/rules/*.mdc`, `.windsurfrules`) across all 14 clients with Dry-Run diffs, `.bak` rollbacks, inline secret blocking, and a lazy Meta-MCP tool router that keeps active tool counts lean.

### 4. Progressive AI Governance (`3 -> 3,000` Agents) & Blind Model Arena
Process overhead should match team size, not slow down small tasks:
- **Tier 1 (`1 to 3` agents)**: Zero-ceremony Fast Lane (`TFVA <= 90s`, process tax `< 15%`).
- **Tier 2 (`4 to 30` agents)**: Automatic risk-gated approvals and collision checks.
- **Tier 3 (`30 to 3,000` logical workers)**: Single-transaction WAL fleet rollups (`O(clusters)` Canvas2D minimap), 1% escalation storm clustering into batch decision packets, one-click **Global Fleet Pause & Re-think**, immutable Constitutional Never-Do rules, CaMeL data/control taint scanning, cryptographic revision-bound approvals (preventing agent self-approval), 3-tier judgment-to-rule compilation, and blind-isolated cross-family model arenas verified by deterministic checks first (`T0 > T1 > T2 > T3`).

<p align="center">
  <img src="./docs/assets/v6-governance-en.png" alt="CollabHub AI Management & Zero-Trust Governance Workbench" width="100%" />
</p>

<details>
<summary><strong>Explore more views: 3,000-Agent Fleet Minimap, Cache Flamegraph, Spatial Topology & Blast Radius</strong></summary>
<br/>
<p><img src="./docs/assets/v6-fleet-dark.png" alt="CollabHub 3,000-Agent Hierarchical Fleet Minimap & 4-Protocol Bus (Dark)" width="100%" /></p>
<p><img src="./docs/assets/v6-ops-flamegraph-light.png" alt="CollabHub Prompt Cache Hit Flamegraph, File-Handoff War Rooms, Routines & Outcome Microapps" width="100%" /></p>
<p><img src="./docs/assets/v5-spatial-topology.png" alt="CollabHub Spatial Topology Graph (MIT Dagre Web Worker)" width="100%" /></p>
<p><img src="./docs/assets/v5-blast-radius.png" alt="CollabHub 1-2 Hop Blast Radius Analysis" width="100%" /></p>
<p><img src="./docs/assets/v5-dsm-preflight.png" alt="CollabHub Collision DSM and Speculative Merge Pre-Flight" width="100%" /></p>
</details>

### 5. Native Everywhere: Web, Desktop, IDE, or Terminal
- **Desktop Chat Cockpit (SEP-1865 MCP App)**: Inline 6-tab cockpit inside Antigravity, Claude Desktop, and Codex Desktop.
- **24-bit TrueColor Terminal UI & `<3 ms` HUD**: `node bin/collab-hub.mjs tui` and Claude Code / shell statusline shim (`bin/collab-hub-hud.cmd`).
  If WSL cannot acquire SQLite read locks on a Windows-hosted database, the TUI and HUD can read a private backup made by Windows Node.js. The backup includes committed WAL entries. When the native reader is unavailable, the terminal labels the older checkpoint view. Set `COLLAB_HUB_WINDOWS_NODE` to the executable path as seen from WSL if Node.js is installed in a custom location.
- **IDE Sidebar & Browser Companion**: Native companion plugins in [`extensions/`](./extensions/).

### 6. Modular, Detachable & 5-Pillar Auditable Micro-Kernel
Every feature pack and external capability slot is declared in one immutable manifest ([`modules.json`](./modules.json)) with zero circular dependencies (`circular_count = 0`), `<= 400` LOC per kernel/pack module, and strict **Spec vs Status separation**:
- **One-Command Detach & Hot-Swap**: Run `node bin/collab-hub.mjs module disable|enable|swap` (or set `COLLAB_HUB_DISABLE_MODULES` / `COLLAB_SLOT_*` env overrides) without touching tracked `modules.json`; disabled modules degrade cleanly to `DETACHED` with zero false-positive red alerts.
- **5 Built-In Governance Pillars**: Tamper-evident RFC-8785 + Ed25519 `audit-ledger` (`Agent Trace v0.1.0`), 5-chapter topological `review-lens`, `node:sqlite` `setAuthorizer` + seeded DST `doctor-dst`, `VACUUM INTO` shadow `canary-upgrader` with stale `-wal` quarantine, and `CPVP / PCMA / TEFI` Token-ROI `perf-optimizer`.

---

## Fast and Lean by Design

Zero runtime npm dependencies in the server (`node:sqlite`, `node:http`, `node:zlib` native `zstd`/`br`, `node:crypto`), pure read-only dual-key SQLite snapshot caching on hot GET routes, and a 100% OSI-permissive frontend (`@dagrejs/dagre` Web Worker, HiDPI Canvas2D `d3-force`/`d3-quadtree`, `d3-sankey`, `d3-hierarchy`, curated `@pierre/diffs` Shiki themes).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/benchmarks-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/benchmarks-light.svg" />
    <img src="./docs/assets/benchmarks-light.svg" alt="CollabHub v6.0 Measured Speed and Bundle Benchmarks vs v5.0" width="100%" />
  </picture>
</p>

| Benchmark | Measured (`v6.0.0`) | Notes |
| :--- | :--- | :--- |
| `GET /api/overview` | **`0.19 ms`** warm `br` / **`0.13 ms`** `ETag 304` / **`25.1 ms`** cold | Dual-key SQLite cache, `46.4 KB` wire (`-90.7%` vs v5), `Cache-Control: no-store` |
| `GET /api/doctor` | **`0.23 ms`** warm | Parallel non-blocking SWR probes |
| Web bundle (`public/dist/`) | **`2.83 MiB`** raw / **`0.55 MiB`** Brotli (`37` files) | `-67.4%` vs v5 (`8.68 MiB`), zero `EPL-2.0` (`elkjs` removed) |
| CLI `--version` cold start | **`32.1 ms`** median | Lazy subcommand imports + `module.enableCompileCache()` |
| `3,000`-worker WAL batch | **`15.7–18.3 ms`** write / **`0.05–0.16 ms`** cluster rollup | Single `BEGIN IMMEDIATE` transaction + `O(clusters)` reads |
| Root runtime npm deps | **`0`** | Pure `Node >= 24.10.0` built-ins |

---

## How CollabHub Compares

| Capability | Plain Terminals / tmux | Single-IDE Agent | Cloud Agent Platforms | **CollabHub v6.0** |
| :--- | :---: | :---: | :---: | :---: |
| Keep local Claude Code / Codex / Cursor / Ollama accounts | Yes | Partial | No | **Yes (14 clients)** |
| Isolated Git worktree + line-level diff + merge pre-flight | Manual | Partial | Repo upload | **Built-in local** |
| Hard budget caps + local prompt cache flamegraph | No | Single tool | Cloud billed | **Cross-agent local** |
| Zero-secret MCP Hub + Skills/Rules sync | No | No | No | **Built-in (`.bak` safe)** |
| Progressive governance (`1-3` Fast Lane -> `3,000` Fleet) | No | No | Partial | **Built-in + CaMeL** |
| Runtime npm dependencies / external DB required | N/A | Heavy IDE | Cloud SaaS | **`0` deps / built-in SQLite** |

---

## Reference & Deep Technical Specs

<details>
<summary><strong>57 MCP Tools (4 Context-Saving Profiles: micro 6 / core 16 / cockpit 36 / full 57)</strong></summary>

Configure your client with `--profile micro` (6 ultra-lean tools + lazy discovery), `--profile core` (16 tools), `--profile cockpit` (36 tools, recommended default), or `--profile full` (57 tools) over stdio (`node bin/collab-hub.mjs mcp --profile cockpit`) or Streamable HTTP (`http://127.0.0.1:5290/mcp`).

| Domain | Tools |
| :--- | :--- |
| **Control & Routing** | `collab_cockpit`, `collab_roster`, `collab_plan`, `collab_dispatch`, `collab_poll`, `collab_poll_batch`, `collab_tasks`, `collab_cancel`, `collab_task_reconcile`, `collab_cooldown`, `collab_record_handoff`, `collab_agent_register`, `collab_agent_list`, `collab_agent_remove`, `collab_agent_discover` |
| **Worktrees, Diffs & Merge** | `collab_worktree_create`, `collab_worktree_review`, `collab_worktree_verify`, `collab_worktree_merge`, `collab_worktree_cleanup`, `collab_worktree_comments`, `collab_merge_queue` |
| **Dual-Graph, Quality & Memory** | `collab_graph` (`rank_assets`, `blast_radius`, `distill`, `arch_health`), `collab_evidence` (`quality_audit`, `scaffold_design_md`, `scaffold_vibe_spec`, `record`, `verify_finding`), `collab_memory_write`, `collab_memory_search`, `collab_memory_list`, `collab_session_search`, `collab_handoff_pack`, `collab_artifacts` |
| **Governance, Arena & Operations (v6)** | `collab_approvals` (gates, 1% escalation clusters, global fleet pause, charter, CaMeL taint, HMAC revision binding), `collab_consensus` (voting + Blind-Room Arena & Truth Ladder), `collab_triggers` (event rules, File-Handoff War Rooms, Budgeted Routines, Outcome Microapps), `collab_usage` (cost/tokens, Headroom compression, Cache Flamegraph, 3,000-worker fleet, 4-protocol status), `collab_evolve` (self-evolution, 3-tier institution compiler, rule-rot audit, dogfood) |
| **Ecosystem & Hub** | `collab_mcp_hub`, `collab_mcp_find_tools`, `collab_mcp_call_tool`, `collab_skills_hub`, `collab_room`, `collab_budget`, `collab_webhooks`, `collab_playbook_run`, `collab_workflow_run`, `collab_workflow_resume`, `collab_batch_report`, `collab_recipes`, `collab_metrics`, `collab_doctor`, `collab_self_check`, `collab_self_heal`, `collab_lessons`, `collab_repo_pack`, `collab_ast_search`, `collab_beads`, `collab_doc_to_md` |

</details>

<details>
<summary><strong>CLI Commands, Protocols & Local Security Guarantees</strong></summary>

To review uncommitted dependency changes, run `collab-hub arch-health --dir .` from the project. In MCP, `collab_graph` with `action="arch_health"` and `project_dir` reads the working tree. Supplying only `project` reads the stored asset graph. The report identifies the source in `dependency_graph_source` and flags results limited by the scan or query cap in `dependency_graph_truncated`.

- **Everyday CLI**: `dashboard` (`npm start`), `setup --confirm`, `module status|verify|enable|disable|swap|pack-bundle|review-lens|audit-verify|canary-upgrade|roi`, `tui`, `cockpit --dock`, `hud`, `glance`, `quality --strict`, `arch-health`, `dogfood`, `doctor`, `bootstrap`, `compress`, `mcp --profile micro|core|cockpit|full`.
- **v6/v7 Governance & Ops CLI**: `module`, `govern`, `fleet`, `war-room`, `routines`, `microapps`, `arena`, `acp`, `benchmark-v6` (runs isolated in `:memory:` SQLite).
- **4-Protocol Endpoints**:
  - MCP Streamable HTTP (`2026-07-28`): `http://127.0.0.1:5290/mcp`
  - ACP v1 (`JSON-RPC 2.0 NDJSON`): `POST http://127.0.0.1:5290/api/v6/acp/rpc` (requires `X-CollabHub-CSRF: 1` on HTTP)
  - AG-UI `1.0` (`RFC 6902` StateDelta SSE): `GET http://127.0.0.1:5290/api/v6/ag-ui/stream`
  - A2A `v1.0.1` Agent Card: `GET http://127.0.0.1:5290/.well-known/agent-card.json`
- **Local-First Security**: Loopback-only (`127.0.0.1`) binding, Host DNS-rebinding `421` guard, cross-origin `403` CSRF protection, strict CSP (`default-src 'self'`), workspace path jails, inline secret redaction, HMAC-SHA256 single-use revision-bound approvals, and zero telemetry phone-home.

</details>

### Provider CLI sessions

Use `collab-hub env create --dir . --role implement` to give a task its own working copy of a Git commit. The default role, `review`, mounts the source read-only. Use the returned ID with `env run --id UUID -- /bin/pwd`, or use `env ask --id UUID --prompt "Inspect the project entry point"` to give native Claude the task's command tool. Other stdio MCP clients can attach to `env mcp --id UUID`. Inspect changes with `env export --id UUID --output task.patch`. Use `env remove --id UUID` to release the environment.

Tasks have separate workspaces, homes and temporary directories. Each command gets its own Linux mount, PID and network namespaces. Windows invokes the backend through WSL2. Linux runs it directly. The backend needs Python 3.12+, Git, bubblewrap and unprivileged user namespaces. The guest has no external network or host account credentials. The model client authenticates on the host. Uncommitted edits stay in the source checkout.

To use a configured native Claude account, pass its name to `env ask`, for example `--provider review-team`. Register that Claude provider and its `profile_dir` in `integrations.json`. The receipt identifies the selected provider and task. Clients using `env mcp` manage their own tool approval.

For a desktop client that accepts a stdio MCP configuration, run `collab-hub env attach --id UUID` and use the returned `mcpServers.task_env` entry in that client. It pins the task instance and Linux store, and on Windows pins the WSL distribution. After removal, an old attachment cannot follow a new task created with the same UUID. The command prints the configuration without writing client settings. The desktop client continues to own its chat creation, login, and tool approvals.

For independent review, run `collab-hub env handoff --id IMPLEMENTATION_UUID` after the implementation turn. Use the returned ID with `env ask` to open a fresh session in a read-only copy of its final workspace. The reviewer gets fresh home and temporary directories. The receipt identifies the source task and exact workspace tree.

`collab-hub session providers` discovers local CLI providers. Use an explicit project directory and a stable request ID for each submitted turn. Keep the returned provider session ID for continuation.

```sh
collab-hub session create --provider codex --dir PROJECT --request-id turn-1 --prompt "Review this project"
collab-hub session list --dir PROJECT
collab-hub session get --provider codex --dir PROJECT --session-id ID
collab-hub session resume --provider codex --dir PROJECT --session-id ID --request-id turn-2 --prompt "Summarize the findings"
```

New turns default to `--intent review`. For implementation, use `--intent implement` with the path of the linked worktree and a provider that supports scoped writes. Every turn submitted through MCP needs operator approval for that project and turn. If a provider exits before returning a session ID, inspect the original request with `session get --provider ID --dir PROJECT --request-id REQUEST`.

For a persistent CLI conversation, pipe `{"stable":"Preserve the public API.","dynamic":"Review the current diff."}` into `session create` or `session resume` with `--context-stdin` alongside the usual `--prompt`. Supply both current strings on each structured turn. An empty string clears that section. Set `"reanchor":true` after provider compaction or an out-of-band change. MCP accepts the same object in `collab_dispatch.turn_context`. For an approved structured turn, resubmit the original object and prompt. The receipt reports `sent_bytes` and the size of the full reminder in `full_bytes`.

When a turn returns `APPROVAL_REQUIRED`, run `collab-hub approvals approve APPROVAL_ID`. Submit the original prompt or review packet again with both `--request-id REQUEST_ID` and `--approval APPROVAL_ID` from the receipt. A one-shot review needs the original packet because CollabHub stores only its approval hash and receipt.

If the receipt has `retryable_before_send: true`, fix the reported problem and repeat the local CLI command with `--retry-before-send`, the same request ID and the original approval, if present. For an uncertain turn, inspect its request ID. After confirming the provider stopped, a local operator can close the record with `collab-hub session reconcile --provider ID --dir PROJECT --request-id REQUEST_ID --outcome abandon --provider-stopped --note "How the stop was verified"`.

Use `--runtime wsl` for an installed WSL provider. All four MCP profiles support `collab_dispatch` with `session_action=providers|routes|handoff|list|get|create|resume|review`, using `member` for the provider and an absolute `project_dir`. The full profile also supports queries through `collab_agent_list`. For native sidebar chats, `session providers --surface desktop` lists each host's actions.

For an independent handoff, use `collab-hub session handoff --provider agy --dir . --request-id my-review --prompt "Review the current diff"` or `collab_dispatch` with `session_action: "handoff"`. The handoff checks the configured CLI's capabilities, account status where supported, cooldown and original request receipt. Run `session routes` to discover members and their execution routes. Codex and Claude can review and can implement in an approved linked worktree. AGY's ACP CLI runs reviews in sandboxed plan mode. DSH, Muse and other registered task workers use ordinary task dispatch. Select an explicit native surface for a Desktop task and use the original session ID to resume it.

- **Full Changelog**: [`CHANGELOG.md`](./CHANGELOG.md)
- **Open-Source Reuse & License Provenance**: [`docs/UPSTREAM-REUSE.md`](./docs/UPSTREAM-REUSE.md)
- **License**: [MIT](./LICENSE)
