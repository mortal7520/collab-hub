<picture><source media="(prefers-color-scheme: dark)" srcset="assets/masthead-dark.svg"><img src="assets/masthead-light.svg" alt="CollabHub"></picture>

<p align="center"><strong>The best idea is often one nobody brought to the table.</strong><br>An open-source system for coordinating AI agents, starting with software development.</p>

<p align="center"><a href="#quick-start">Start</a> · <a href="#mcp--cli-reference">CLI / MCP</a> · <a href="https://github.com/mortal7520/collab-hub/releases/latest">Releases</a> · <a href="LICENSE">MIT</a> · <a href="README.zh-CN.md">中文</a></p>

## Why CollabHub

I like to bring an idea to a team while it’s still taking shape. Someone questions an assumption I’ve made. Someone else follows that thought a little further, and suddenly we’re working on an idea none of us would have arrived at alone.

That’s the kind of collective intelligence I want to foster with CollabHub. I envision a team of AI agents that draws on expertise across fields, organizes its own work, and makes the most of the models, computing power, and tools at hand to see a project through.

I’d be free to set the direction, shape the character of the work, and make the decisions that matter most. And whatever we take on next, we’d bring along what we learned, especially from the things we got wrong.

## What CollabHub does today

- **Choose the right agent**. Assign work directly to agents like Codex, Claude Code, and Gemini CLI, or let CollabHub choose based on skills and availability.

- **Divide the work**. Each agent works in a separate Git worktree with its own reserved files. Available memory limits how many agents run locally at once.

- **Try different approaches**. Let two or three agents tackle the same problem independently. Run the same checks against each solution.

- **Pick up where you left off**. Review the changes and test results for each task. Resume interrupted work from a saved checkpoint when available.

- **Get a fresh review**. A model from a different family sees the brief and the diff, but none of the original conversation. You decide what to merge.

## Get started

Start with Node.js 22.13+ and Git. Connect your coding agents and set up file reservations for parallel work.

[Start](#quick-start) · [Full documentation](#why-v10-deleted-53000-lines)

<details><summary>Try it · Preview a plan for two files</summary>

From the cloned repository, run the planner. This creates two task records without dispatching any agent.

```sh
node bin/collab-hub.mjs run --prompt "Update docs" --file-sets "README.md;FAQ.md"
```

Selected fields from a run at [61b523d](https://github.com/mortal7520/collab-hub/tree/61b523ddfd79f549e58ebe34bdffe10505260d41)

```json
{
  "plan": {
    "mode": "parallel_disjoint"
  },
  "tasks": [
    {
      "status": "created"
    },
    {
      "status": "created"
    }
  ]
}
```

</details>

---

## Why v10 Deleted 53,000 Lines

Previous versions (archived intact at tag [`legacy/v7-monolith`](https://github.com/mortal7520/collab-hub/tree/legacy/v7-monolith)) accumulated custom reimplementations of AST parsers, graph engines, a 2.25 MiB React bundle, 59 SQLite tables, and 57 MCP tools. Version 10+ tore all of that down and rebuilt around a clean layered zero-dependency architecture enforced in CI by [`scripts/check-budget.mjs`](scripts/check-budget.mjs) and `fallow@3.54.0`:

| Metric | Legacy Monolith (`legacy/v7-monolith`) | CollabHub v11 (`main`) | Change |
|---|---:|---:|---|
| Production structure | 53,155 LOC (238 tangled files) | **29 modular files** (downward-only layer gate, no hard LOC cap) | **~-86%** |
| Runtime npm dependencies | Bundled React / Vite / Shiki (2.25 MiB `public/dist/`) | **0** (native Node.js 22+ ESM + zero-build UI) | **-100%** |
| SQLite schema | 59 tables (`hub.db`) | **7 tables** (`v10.db`, read-only migration from `hub.db`) | **-88.1%** |
| MCP surface | 57 tools across 4 profiles | **6 tools** | **-89.5%** |
| HTTP API | 215 routes | **10 routes** | **-95.3%** |
| Static hygiene (`fallow`) | Custom scripts | **0 dead code, 0 clone groups** | CI-checked |

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Direct-Chat Hosts & Human Surfaces"]
    CLI["CLI / Prompt-Route & Anti-Loop Stop Hooks / HUD"]
    MCPClients["Claude Code / Codex / Gemini CLI / Antigravity / WSL DSH"]
    Browser["Web UI (Needs You / Runs)"]
  end

  subgraph Shell["CollabHub v11 Modular Control Plane (layered, 0 npm deps)"]
    Surface["surface/ (6 MCP tools, 10 HTTP routes, hooks, 2-view UI)"]
    Core["core/ (gates, sandbox, runtime, owner_pid reconcile, workflow)"]
    Drivers["drivers/ (cli, dsh, muse, cloud + Codync)"]
    Adapters["adapters/ (vcs + weave, mail leases, diff/sem/fallow, blind review)"]
  end

  subgraph OSS["Wired MIT / Apache-2.0 Upstream Tools (tools.json)"]
    VCS["git worktree + weave 0.7.1 (+ git-setup & 3-way fallback) + jj"]
    Review["sem 0.30.1 + fallow 3.54.0 + ast-grep + caveman"]
    Plugins["cc-safety-net 2.9.1 + codex-plugin-cc + deliberation 4.7.1"]
    Sandbox["Codync 2.57.2 + sandbox-runtime 0.0.83 (Windows srt-win WFP/SID)"]
  end

  CLI --> Surface
  MCPClients --> Surface
  Browser -->|"POST /api/pair + HttpOnly cookie"| Surface
  Surface --> Core
  Core --> Drivers
  Core --> Adapters
  Adapters --> VCS
  Adapters --> Review
  Surface --> Plugins
  Drivers --> Sandbox
```

---

## Wired Open-Source Toolchain

Every external binary is declared in [`tools.json`](tools.json) and checked at runtime with `collab-hub tools --verify` (SHA-256 verification, version probe, copyleft denylist blocking GPL/AGPL/LGPL/SSPL/BUSL/EPL, and Magpie OAuth config guard).

| Tool | Role | Version | License | Purpose in CollabHub |
|---|---|---:|---|---|
| [`Ataraxy-Labs/weave`](https://github.com/Ataraxy-Labs/weave) (`weave`, `weave-driver`) | Core | `0.7.1` | MIT / Apache-2.0 | Transient code-scoped Git semantic merge driver + `weave preview`, with automatic revert to standard `git merge` 3-way fallback on driver error |
| [`Ataraxy-Labs/sem`](https://github.com/Ataraxy-Labs/sem) | Core | `0.30.1` | Apache-2.0 | 28-language tree-sitter semantic diff (`sem diff`), review certificate (`sem certify`), and affected test discovery (`sem impact --tests`) |
| [`mcp_agent_mail_rust`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) | Core | `0.3.41` | MIT | Local mailbox server (`:5291`) providing advisory file leases before parallel disjoint worktree execution |
| [`yetone/magpie`](https://github.com/yetone/magpie) | Core | `0.1.5859` | MIT | Loopback API-key / local model router with 429 failover; refuses execution if any consumer OAuth token pattern appears in config |
| [`fallow-rs/fallow`](https://github.com/fallow-rs/fallow) | CI | `3.54.0` | MIT | Incremental review audit (`fallow audit --changed-since`) plus repo-wide dead-code and clone checks |
| [`ast-grep`](https://github.com/ast-grep/ast-grep) | CI | `0.51.3` | MIT | Structural AST code search and lint rules |
| [`jj-vcs/jj`](https://github.com/jj-vcs/jj) | Optional | `0.48.0` | Apache-2.0 | Operator-facing atomic undo (`jj op log` / `jj op undo`) |
| [`cass`](https://github.com/Dicklesworthstone/coding_agent_session_search) | Optional | `0.11.0` | MIT | Read-only cross-client coding session history search |
| [`JuliusBrussee/caveman`](https://github.com/JuliusBrussee/caveman) | Optional | `5.1.0` | Apache-2.0 | Opt-in read-only diff compression with lossless `retrieve <handle>` recovery (never compresses specs, instructions, or gates) |
| [`LongHorizon-Harness`](https://github.com/AMAP-ML/LongHorizon-Harness) | Optional | `0.1.8` | MIT | Manager/Executor/Auditor runner for multi-hour tasks (`collab-hub long-horizon`) |
| [`kenryu42/cc-safety-net`](https://github.com/kenryu42/cc-safety-net) | Optional | `2.9.1` | MIT | Pre-execution destructive-command and secret-read guard across Antigravity, Claude Code, Codex, Gemini CLI, and WSL DSH |
| [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) | Optional | `1.0.x` | Apache-2.0 | Native Claude Code plugin for `/codex:review`, `/codex:adversarial-review`, and `/codex:rescue` using local Codex auth |
| [`antonbabenko/deliberation`](https://github.com/antonbabenko/deliberation) | Optional | `4.7.1` | MIT | Read-only cross-vendor `/consensus` & `/ask-all` architectural deliberation panel (official CLI/API keys only) |
| [`leepokai/Codync`](https://github.com/leepokai/Codync) | Optional | `2.57.2` | Apache-2.0 | Local-first persistent ACP bot host, `@name` group chat, and encrypted remote assistant bridge (`codync-host send`) |
| [`anthropics/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime) (`srt`, `srt-win`) | Optional | `0.0.83` | Apache-2.0 | OS-level filesystem and network egress isolation (Windows `srt-win` WFP + `srt-sandbox` SID / Linux `bwrap`) |

---

## Six Engineering Laws

1. **Fail-Closed Tier-2 Human Approvals** — `merge_worktree`, `delete_dirty_worktree`, `delete_branch`, and `external_send` require an explicit, payload-hashed approval consumed atomically in the same SQLite transaction as the SHA-256 hash-chained audit row.
   - **Zero agent self-approval**: MCP `collab_approve` exposes listing and gated execution only (calling `decide` returns `MCP_SELF_APPROVAL_FORBIDDEN`). CLI approval decisions are removed (`CLI_APPROVAL_REMOVED`), blocking PTY agent bypasses.
   - **Browser pairing + OS presence**: `GET /` sets no cookies and writes no token files. Humans pair the Web UI via `POST /api/pair` (one-time TTY console code or Windows Hello `UserConsentVerifier`), receiving an `HttpOnly; SameSite=Strict` cookie. `/api/pair`, `/api/approvals`, `/api/gate`, and `/api/review` enforce exact-port `Host`, exact-port `Origin`, `Sec-Fetch-Site: same-origin`, `X-CollabHub-CSRF: 1`, and `Content-Type: application/json`. On Windows, approvals verify live physical presence via `UserConsentVerifier` with a strict unavailable-enum allowlist (all unexpected errors fail closed).
   - **TOCTOU head pinning**: `merge_worktree` validates `refs/heads/<baseRef>` before consuming approval, hashes the exact `head_sha`, and merges that exact SHA (`git merge --no-ff <headSha>`). Pushing a commit after approval invalidates the approval immediately.
2. **Single-Agent Default** — `planExecution` defaults to 1 engine. Parallel worktrees are allowed only when declared `file_sets` are strictly disjoint and `mcp-agent-mail` leases are available. Original `required_capabilities` are frozen in SQLite so failover never drops capability requirements.
3. **Hard 2-Round CI Cap** — `MAX_CI_ROUNDS = 2`. Round 3 never executes; the task stops in `needs_human`.
4. **Server-Derived Cross-Family Blind Review** — `collab_review` derives the commit author strictly from server state (`task_id` verified against `tasks.branch_name^{commit}` SHA, `collab/<member>/...` branch, or unambiguous git author/trailer metadata), rejects caller spoofing and multi-vendor ambiguous families (`dsh`/`magpie`), passes `(spec, git diff --no-ext-diff --no-textconv, sem diff, fallow audit)` with zero author transcript, and blocks same-family reviewers.
5. **Durable Checkpoints and 15-Second Async Reconciler** — Completed steps replay from SQLite without re-running. On restart (`boot_id` mismatch), surviving local child trees are terminated asynchronously via `killProcessTreeAsync` and marked `orphaned`; remote async tasks (`dsh-baton`, `muse-tailnet`) persist `external_id` immediately upon dispatch and re-attach via cursor/poll on `resume` without resending.
6. **Zero Consumer OAuth Proxying** — Official CLIs (`claude`, `codex`, `agy` ACP plan-only) run under native process supervision only. `magpie-cli` refuses to start if consumer OAuth token fields are detected in its config.

---

## Quick Start

Requires **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`, zero `npm install` needed) and `git`.

```bash
git clone https://github.com/mortal7520/collab-hub.git
cd collab-hub

# 1. Verify layer boundaries, zero runtime deps, license policy, and host manifest sync
npm run check:budget
npm run sync:hosts:check

# 2. Run test suite
npm test

# 3. Inspect all 5 local hosts, 4 cloud lanes, and verified OSS tools
npm run doctor
npm run tools:verify

# 4. Start loopback Web UI + HTTP API + Streamable HTTP MCP on 127.0.0.1:5290
node bin/collab-hub.mjs serve --port 5290
```

When started in an interactive terminal, `serve` prints a single-use pairing code to the console (never written to disk or non-TTY service logs). Open `http://127.0.0.1:5290` to pair with the code or Windows Hello.

### Upgrading from Legacy v7 (`hub.db`)

CollabHub v10 uses a fresh `v10.db` and never writes to legacy `hub.db`. To copy active tasks, cooldowns, and verified memory notes read-only (marking legacy approvals `expired_legacy` so stale approvals cannot be replayed):

```bash
node bin/collab-hub.mjs import-v7
```

---

## MCP & CLI Reference

### 6 MCP Tools (`node bin/collab-hub.mjs mcp` or `POST http://127.0.0.1:5290/mcp`)

| Tool | Purpose |
|---|---|
| `collab_status` | Live engine health, active cooldowns, pending approvals, recent tasks, SHA-256 audit chain status, and optional `reconcile` / `verify_tools` |
| `collab_run` | Plan or execute a task (single-agent default; disjoint `file_sets` for parallel) or resume an interrupted task via `resume_task_id` |
| `collab_poll` | Inspect one task with step checkpoints (`task_id`) or list recent tasks |
| `collab_steer` | Send steering guidance (persisted in `steps`) or cancel a running task |
| `collab_approve` | List approvals or execute a Tier-2 gated action (`merge_worktree`, `delete_dirty_worktree`, `delete_branch`, `external_send`) with an existing human `approval_id`; deciding approvals via MCP is blocked |
| `collab_review` | Build or run an independent cross-family blind review packet (`repo_dir`, optional `task_id` / `base_ref` / `head_ref` / `spec`) |

Example MCP client config (Claude Code, Codex, or Antigravity):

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

### Key CLI Commands

```bash
collab-hub serve [--port 5290]                 # Run loopback HTTP + Web UI + /mcp + 15s reconciler
collab-hub mcp                                 # Run stdio MCP server (6 tools)
collab-hub status                              # Print engines, cooldowns, approvals, tasks, audit chain
collab-hub doctor                              # Audit all 5 local hosts, 4 cloud lanes, and OSS plugin slots
collab-hub sync-hosts [--check]                # Generate or drift-check Claude/Codex/Gemini/AGY/DSH manifests
collab-hub tools --verify                      # Verify tools.json binaries, plugins, SHA-256, SPDX, OAuth guard
collab-hub review --working --execute          # Ad-hoc cross-family blind review of uncommitted working tree
collab-hub run --prompt "..." [--execute]      # Plan or run a task (single-agent default)
collab-hub resume <task_id>                    # Replay checkpoints or re-attach remote DSH/Muse run
collab-hub review --repo . --task <task_id>    # Build/run server-verified cross-family blind review
collab-hub preview --repo . --branch <branch>  # Preview merge via weave before requesting approval
collab-hub affected-tests --repo .             # List affected tests via sem impact --tests
collab-hub approve list                        # Read-only pending approval list (decisions require Web UI)
collab-hub reconcile                           # Run one async orphan/cooldown/expiry pass
collab-hub hud --format statusline             # Sub-second read-only statusline HUD
```

---

## Project Layout

```text
collab-hub/
├── tools.json              # Declarative OSS binary manifest (versions, SHA-256, SPDX)
├── bin/collab-hub.mjs      # CLI entrypoint
├── core/
│   ├── config.mjs          # Runtime paths, safe ref/ID validators, hashing
│   ├── db.mjs              # 7-table SQLite schema (v10.db) + SHA-256 audit chain
│   ├── import-v7.mjs       # Read-only, idempotent importer from legacy hub.db
│   ├── tools.mjs           # Binary resolution, SHA-256/SPDX check, Magpie OAuth guard
│   ├── proc.mjs            # 4-timeout process runner + async PID/start_time & tree kill
│   ├── cli-drivers.mjs     # Official CLI drivers (claude, codex, agy ACP) + 429 detection
│   ├── engines.mjs         # Engine priority router, warm DSH pool, Muse poll, Magpie gateway
│   ├── gates.mjs           # Tier-2 fail-closed gates + Windows Hello UserConsentVerifier
│   ├── runtime.mjs         # CAS task state machine, step checkpoints, MAX_CI_ROUNDS = 2
│   └── reconcile.mjs       # 15s async reconciler (kills prior-boot orphans, preserves remote)
├── adapters/
│   ├── vcs.mjs             # git worktree, transient weave driver + 3-way fallback, mail leases
│   └── review.mjs          # Server-derived cross-family blind review (sem, fallow, caveman)
├── surface/
│   ├── mcp.mjs             # 6-tool JSON-RPC MCP server (stdio + Streamable HTTP)
│   ├── http.mjs            # 10-route loopback HTTP server, pairing, strict browser CSRF guards
│   ├── hooks.mjs           # <1.5s read-only fail-open host hooks & statusline HUD
│   ├── ui.html             # Zero-build 2-view Web UI (Needs You / Runs)
│   └── ui.js               # Same-origin SSE + pairing & approval controls
├── scripts/check-budget.mjs # CI gate: layer boundaries, 0 runtime deps, 0 shell:true, 0 copyleft
└── test/                   # Gates, crash-recovery, host-surface, and real-OSS-binary tests
```

---

## Security & Contributing

- Threat model, loopback hardening, and vulnerability reporting: see [`SECURITY.md`](SECURITY.md).
- Contribution rules and hard code-budget gates: see [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Release history: see [`CHANGELOG.md`](CHANGELOG.md).
- License: [MIT](LICENSE).
