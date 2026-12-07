# Changelog

## v11.0.0 (2026-12-07)

Clean 4-layer zero-overlap modular architecture (`core/`, `drivers/`, `adapters/`, `surface/`, `bin/` — 29 files, `<= 350` LOC/file, `0` runtime npm deps, `0` fallow dead-code/clones), forensic root-cause fixes for every P0/P1 production defect discovered in live `v10.db` runs, real OS-level isolation (`Codync 2.57.2` + Windows `srt-win.exe` WFP/SID + WSL `unshare`), and real production wiring for worktrees, mail leases, CI rounds, `delegate`, `race`, and `git-setup`.

### Forensic P0/P1 Root-Cause Fixes
- **P0-1 Multi-process `owner_pid` anti-assassination (`core/runtime.mjs`, `core/reconcile.mjs`, `drivers/cli.mjs`)**: Stamped `owner_pid + owner_pid_start_time` on tasks and steps so the `:5290` background reconciler never kills live child workers spawned by sibling MCP/CLI processes sharing `v10.db`; CAS-updates DB state before killing dead owners' survivors; extracts real error tails + exit/signal instead of line-1 stream `init` JSON.
- **P0-2 External wire protocols fixed (`drivers/dsh.mjs`, `drivers/muse.mjs`)**: Aligned `dsh_send` / `steer` to the real `{ cwd, message }` schema (`dsh-baton`) and aligned Muse to real `POST /publish` (`{ task_id, envelope }`) + `GET /tasks/<task_id>` + `.result` unwrapping + read-only `muse-tools` `extract-tincan` helper (`collab-hub muse-extract`).
- **P0-3 Production orchestration wired (`core/workflow.mjs`, `surface/mcp.mjs`, `surface/http-routes.mjs`, `bin/cli-commands.mjs`)**: Wired `createWorktree`, `acquireMailFileLease`/`releaseMailFileLease` (`try/finally`), parallel disjoint batch execution, bounded `<= 2` `verify_cmd` CI rounds, `collab-hub delegate`, `collab-hub race`, and `collab-hub git-setup --repo <dir> [--remove]`.
- **P0-4 Pinned-member safety & exact 429 cooldowns (`core/runtime.mjs`, `core/config.mjs`)**: Explicit `member !== 'auto'` refuses silent cross-family failover on 429 unless `allow_failover=true`; parses `try again at <date>` / `retry-after` into exact cooldown expiry.
- **P1-1 Honest 3-state health & remote re-attach (`drivers/index.mjs`, `drivers/cloud.mjs`, `core/reconcile.mjs`)**: Probes report `online | needs_auth | offline` truthfully; `dispatched` cloud polls no longer trip `RESTART_BREAKER_TRIPPED`; reconciler safely polls `dispatched` remote tasks read-only.
- **P1-2 Real OS sandbox & Codync (`core/sandbox.mjs`, `sandbox.json`, `tools.json`)**: Added `sandbox.json` + `collab-hub sandbox-check` validating path/ADS/config escapes, wired `leepokai/Codync 2.57.2` (`codync-host send --file - --wait --json`) and native Windows `srt-win.exe` (WFP egress fence + `srt-sandbox` SID).
- **P1-3 Legacy importer & host hygiene (`core/import-v7.mjs`, `scripts/sync-hosts.mjs`)**: Fixed `task_id`/`approval_id` legacy import (recovering all 10 legacy tasks with zero `legacy_undefined`), unified `gemini-extension.json` onto `collab-hub mcp`, and replaced arbitrary total-LOC hard caps with per-file `<= 350` LOC & static hygiene gates.

---

## v10.1.0 (2026-12-07)

Universal direct-chat auto-activation and deep MIT / Apache-2.0 open-source ecosystem unification across all 5 local hosts and 4 cloud lanes (`4,740 / 5,000` prod LOC, 21 files, max `397` LOC/file, `0` runtime npm deps, `0` fallow issues/clones).

### Multi-Host Auto-Activation & OSS Slots
- **Canonical 5-host generator (`scripts/sync-hosts.mjs` + CI drift gate)**: Generates native manifests from one source (`docs/tool-guide.md`) for Claude Code (`.claude-plugin/`), Codex CLI (`.agents/plugins/marketplace.json` + strict subdirectory `plugins/collab-hub/.codex-plugin/` obeying `openai/codex#17066`), Gemini CLI (`gemini-extension.json`), Antigravity (`.agents/skills/` + `.gemini/skills/` + `.agents/mcp.json`), and WSL DSH (`docs/dsh-integration.md`).
- **Declarative OSS ecosystem (`tools.json` v2 + `collab-hub doctor`)**: Added `COMMONS-CLAUSE` to the license denylist and registered non-overlapping optional slots for `kenryu42/cc-safety-net` (`2.9.1`, MIT), `openai/codex-plugin-cc` (Apache-2.0), `antonbabenko/deliberation` (`4.7.1`, MIT), and optional `leepokai/Codync` (Apache-2.0).
- **Direct-chat hooks (`surface/hooks.mjs`)**: Added `<20ms` bilingual `UserPromptSubmit`/`BeforeAgent` intent routing (with `COLLAB_HUB_AUTO_ROUTE=0` kill switch) and anti-loop diff-hash-deduped `Stop`/`AfterAgent` cross-family review reminders (`COLLAB_HUB_STOP_GATE=remind|block|off`).

### Full-Fleet Cloud Drivers & Zero-Friction Blind Review
- **10 seeded engines (`core/cloud-drivers.mjs`, `core/db.mjs`, `core/reconcile.mjs`)**: Added `gemini` (`gemini-cli`), `codex-cloud` (`codex cloud exec/status/diff`), `jules` (`@google/jules` / `gemini-cli-jules`), and `dots` (`dots-github` async GitHub bus gated by Tier-2 `external_send` approval), all protected from false orphaning on restart.
- **Ad-hoc working-tree blind review (`adapters/review.mjs`)**: Added `--working` / `working_tree: true` cross-family blind review for uncommitted changes (transparently marked `verified_commit_author: false`, still enforcing cross-family & non-ambiguous family checks, and forbidding combination with tracked `task_id` verification).

---

## v10.0.0 (2026-12-06)

Radical thin-shell rebuild cutting production code by 92.4% (`53,155 -> 4,022 LOC`, 19 files, max 332 LOC/file, 0 runtime npm dependencies) while wiring maintained MIT / Apache-2.0 upstream binaries in [`tools.json`](tools.json). The legacy monolith remains archived intact at Git tag `legacy/v7-monolith`.

### Architecture & Open-Source Stack
- **Thin-shell control plane**: Replaced 59 SQLite tables, 215 HTTP routes, 57 MCP tools, and the 2.25 MiB React bundle with 7 SQLite tables (`v10.db`), 10 loopback HTTP routes, 6 MCP tools (`collab_status`, `collab_run`, `collab_poll`, `collab_steer`, `collab_approve`, `collab_review`), and a zero-build 2-view Web UI (`Needs You` / `Runs`).
- **Real OSS binary adapters (`tools.json` + `collab-hub tools --verify`)**: Wired `Ataraxy-Labs/weave` `0.7.1` (transient code-scoped Git merge driver + `weave preview` + true standard Git 3-way fallback), `Ataraxy-Labs/sem` `0.30.1` (`sem diff` / `sem certify` / `sem impact --tests`, ignoring GNU Parallel `/usr/bin/sem`), `fallow-rs/fallow` `3.54.0` (`dead-code`, `dupes`, `audit --changed-since`), `ast-grep` `0.51.3`, `mcp-agent-mail` `0.3.41` (`:5291` live advisory file leases), `yetone/magpie` `0.1.5859` (loopback API-key gateway with consumer OAuth refusal guard), `jj` `0.48.0`, `cass` `0.11.0`, `caveman-engine` `5.1.0` (opt-in read-only diff compression + lossless `retrieve`), and `lh-harness` `0.1.8`.
- **Safe read-only migration**: Added idempotent `collab-hub import-v7` that copies legacy tasks, cooldowns, and verified memory notes from `hub.db` without mutating a single byte of `hub.db`, marking historical pending approvals `expired_legacy`.

### Security & Reliability Hardening
- **Fail-closed Tier-2 human approvals**: Blocked self-approval across MCP (`MCP_SELF_APPROVAL_FORBIDDEN`) and CLI (`CLI_APPROVAL_REMOVED`, closing PTY bypasses). Removed cookie minting from `GET /`, removed token files on disk, and added one-time TTY console pairing plus OS-level Windows Hello (`UserConsentVerifier`, strict unavailable-enum allowlist) via `POST /api/pair` -> `HttpOnly; SameSite=Strict` cookie. Enforced exact-port `Host`, exact-port `Origin`, `Sec-Fetch-Site: same-origin`, `X-CollabHub-CSRF: 1`, and `application/json` on browser mutations, plus `refs/heads/<baseRef>` check and `head_sha` TOCTOU pinning on `merge_worktree`.
- **Server-derived cross-family blind review**: Bound `task_id` to `tasks.branch_name^{commit}` SHA, rejected caller-declared author spoofing and ambiguous multi-vendor families (`dsh`/`magpie`), enforced `--no-ext-diff --no-textconv` on `git diff`, and omitted author transcripts from review packets.
- **Durable recovery & async reconciliation**: Added CAS state guards, SQLite step checkpoint replay, `MAX_CI_ROUNDS = 2`, 4-timeout process supervision (`core/proc.mjs`), non-blocking 15s reconciler with `killProcessTreeAsync`, and immediate `external_id` persistence + cursor/poll re-attach for remote `dsh-baton` and `muse-tailnet` tasks across hub restarts.

---

## v8.0.0 (2026-12-04)

- Start and resume provider-native CLI sessions from the command line or an existing Desktop MCP connection. Dispatch receipts track retries and the original provider session.
- Run independent reviews with a specification, diff and test evidence. Implementation turns are scoped to linked worktrees. Each live CLI receives private scratch storage.
- Preserve original source ranges when merging TypeScript and JSX. Improve database recovery, pack verification, bridge initialization and indexed temporal search.
- Reuse graph query results across reads. On a Windows fixture of 511 nodes and 1,292 edges, 60 interleaved samples of the CLI blast-radius query had a median of 4.00 ms on the baseline and 0.030 ms on a warm handle. A larger result improved from 4.20 ms to 0.102 ms. Run `node bench/graph-read.mjs` from a checkout to compare fresh and warm handles on the same data. Supply `--baseline PATH` to include another checkout.
- Register the `approval_policy` capability slot (`manual_compat`, `auto_safe`, `auto_dev`, `strict_manual`; `COLLAB_SLOT_APPROVAL_POLICY`) and fail-closed `approvalPolicy` configuration defaults.

## v7.0.0 (2026-12-02)

**Modular, Detachable & 5-Pillar Auditable Micro-Kernel (`modules.json`), 16 Hot-Swappable Capability Packs, 11 External Provider Slots, Zero Circular Dependencies (`circular_count = 0`), Deterministic `.chpack.json` Archive, Spec-vs-Status Out-of-Tree Receipts, 6-Tool `micro` MCP Profile & Forensic Core Hardening (`SCHEMA_VERSION = 320` + `_pack_migrations`, `57` MCP Tools, `0` Root Runtime npm Deps, `0` GPL/AGPL).**

### Wave 1 — Single Declarative Registry, Capability Bus & Spec-vs-Status Separation
- **Declarative Manifest & Contracts (`modules.json`, `SPEC.md`, `ARCHITECTURE.md`, `WORKFLOW.md`, `AGENTS.md`, `src/kernel/*`)**: Registered 16 detachable modules (`11` engine packs + `5` governance packs) and 11 external capability slots (`llm_backend`, `ui_craft`, `copy_docs`, `ops_test`, `research_critique`, `vcs_backend`, `merge_driver`, `ast_engine`, `session_archive`, `mail_broker`, `sandbox_runner`) with automatic reverse `UsedBy` derivation, license policy blocking GPL/AGPL/LGPL/SSPL/BUSL/EPL, `verify_cmd`, `upgrade_policy`, `kill_switch`, and `tombstones`.
- **Zero-Break Detach, Hot-Swap & Out-of-Tree Status (`src/kernel/registry-loader.mjs`, `src/kernel/capability-bus.mjs`, `src/cli-module.mjs`, `src/routes-v7.mjs`)**: Added `node bin/collab-hub.mjs module status|verify|enable|disable|swap|allow-root|pack-bundle|review-lens|audit-verify|canary-upgrade|roi|sync-clients` and `/api/v7/*` HTTP routes. Disabling or swapping any module/slot via `<APP_ROOT>/local/module-overrides.json` or `COLLAB_HUB_DISABLE_MODULES` / `COLLAB_SLOT_*` env vars never mutates tracked `modules.json` and degrades cleanly (`DETACHED` / `SKIPPED`); live K8s-style status receipts (`observed_generation`, SHA-256 fingerprints, conditions) and append-only changelogs persist strictly in `<APP_ROOT>/data/status/`.

### Wave 2 — 5-Pillar Governance Readiness (Audit, Review, Inspect, Upgrade, Optimize)
- **Pillar 1 — Audit (`src/packs/audit-ledger/index.mjs`)**: RFC-8785 JCS canonicalization + Ed25519 signature + SHA-256 tamper-evident hash chain, SQLite `BEFORE UPDATE / DELETE` `RAISE(ABORT)` immutability triggers, and `Agent Trace v0.1.0` attribution builder.
- **Pillar 2 — Review (`src/packs/review-lens/index.mjs`)**: 5-chapter topological diff slicer (`1. Contracts/Schemas -> 2. Core Domain -> 3. Adapters/Routes -> 4. UI -> 5. Tests/Docs`) and boundary fitness auditor enforcing `<= 400` LOC per file, zero cross-pack internal imports, zero silent `catch {}`, and zero `U+00B7`/`U+30FB` middle dots across `src/kernel/` and `src/packs/`.
- **Pillar 3 — Inspect (`src/packs/doctor-dst/index.mjs`, `src/kernel/sql-authorizer.mjs`)**: Compile-time & runtime SQLite table-ownership guard via `node:sqlite` `db.setAuthorizer` + `EXPLAIN QUERY PLAN` / `EXPLAIN` lineage extraction, plus deterministic seeded Mulberry32 simulation testing (DST) producing identical SHA-256 state across Windows and WSL Linux.
- **Pillar 4 — Upgrade (`src/packs/canary-upgrader/index.mjs`)**: Expand/Contract destructive DDL linter, per-pack `_pack_migrations` tracking, `VACUUM INTO` shadow canary verification, and safe snapshot restore that quarantines stale `-wal` and `-shm` files before atomic restore.
- **Pillar 5 — Optimize (`src/packs/perf-optimizer/index.mjs`)**: Native `perf_hooks` route latency & SLO burn-rate tracker, domain-partitioned dirty epochs, and `CPVP` (Cost per Verified Patch), `PCMA` (Parallelism Collision-Adjusted Multiplier), and `TEFI` (Token Efficiency Frontier Index) FinOps calculators.

### Wave 3 — 11 Engine Capability Packs & Forensic Core Fixes
- **Zero Circular Dependencies (`circular_count = 0`)**: Broke all 4 circular import cycles across `db.mjs <-> recipes.mjs / registry.mjs` (`emitAuditEvent` on `event-bus.mjs`), `executors.mjs / worktree.mjs / merge-queue.mjs <-> self-evolution.mjs` (`capability-bus.mjs`), `collab-v4.mjs <-> executors.mjs` (`evaluateBatchBudget` in `budget.mjs`), and `dashboard.mjs <-> dogfood.mjs` (lazy dynamic import).
- **11 Clean-Room MIT Engine Packs (`src/packs/*`)**: `git-plumbing`, `duplex-mux` (NDJSON JSON-RPC multiplexer), `workspace-vcs` (Git worktree + Jujutsu `jj` backend probes), `semantic-merge` (entity/import/JSON 3-way merge), `code-graph` (hybrid RRF `k=60` localization), `cache-context` (prefix-stable context & observation masker), `ifc-sandbox` (CaMeL/Progent deterministic IFC policy & Windows Job/AppContainer spec), `mutation-gate` (AST oracle auditor + diff micro-mutants), `temporal-memory` (bi-temporal `valid_at`/`invalid_at` + sleep-time episodic consolidation), `bandit-finops` (discounted UCB1 router), and `repo-contracts` (`WORKFLOW.md` frontmatter parser).
- **Forensic Bug Remediations**: Fixed `detectWorktreeCollisions` (`LEFT JOIN collab_rooms`, `room_dir`, `owner_agent AS member`, `path_glob AS zone_glob`), `buildV5Topology` (`FROM task_steering`), `dispatchBackgroundTask` global fleet pause enforcement (`v6_governance_state`), read-only `searchMemoryNotes` zero disk side-effects, normalized `self-evolution` volatile error counters, `512 KiB` single-transaction polyglot `dual-graph` scanning (`./foo.js -> foo.ts`), per-file `diff-guards` assertion balance & `{ skip: true }` detection, multi-label `classifyTaskIntent` scoring, non-blocking SWR `/api/health`, `MCP_PROFILES.micro` (6 tools), `collab_room` `project_dir`/`agent` support, and `<APP_ROOT>/local/config.json` `extraAllowedRoots`.

---

## v6.0.0 (2026-12-02)

**100x Hot-Path Speedup, `-68.2%` Frontend Bundle Reduction (`8.68 MiB -> 2.76 MiB` raw / `0.53 MiB` Brotli), Zero-Feature-Loss Invariants (`57` MCP Tools, `20` Recipes, `SCHEMA_VERSION = 320`, `0` Root Runtime npm Deps), AI Management Science 3-to-3,000 Governance Core, Zero-Trust Defense, Grok Bot / Paperclip / Hermes Primitives & 4-Protocol Convergence.**

### Wave 1 — 100x Backend Speed Engine, Zero-Lock SQLite & Lazy CLI
- **Pure Read-Only `/api/overview` + Dual-Key Snapshot Cache (`src/db.mjs`, `src/dashboard.mjs`, `src/approval-gates.mjs`)**: Removed write-lock sweeps (`checkExpiredCooldowns`, `expireStaleApprovals`) from HTTP GET paths onto a 30s background timer; paired SQLite native `SELECT total_changes()` with `PRAGMA data_version` for O(1) snapshot invalidation; added compact JSON, slim task projection (`?full=1` opt-in), native `node:zlib` **`zstd-3` / `br-4` / `gzip-6`** negotiation, `ETag` `304 Not Modified`, and non-blocking RFC 5861 SWR + Singleflight background refresh for `mail` and `cass` probes.
- **Parallel SWR `/api/doctor` & `fs.watch` Preflight Short-Circuit (`src/doctor.mjs`, `src/routes-v5.mjs`, `src/worktree-watcher.mjs`, `src/git-plumbing.mjs`)**: Parallelized external doctor probes via `Promise.all` with 15s SWR caching; added `dirtyEpoch` short-circuit caching on `GET /api/v5/worktrees/preflight`; added persistent `git cat-file --batch-command` session pooling and Tier A physical Windows NTFS worktree pool ceiling (`default 8`, max `16`).
- **SQLite WAL Micro-Batcher & Lazy CLI (`src/db.mjs`, `bin/collab-hub.mjs`, `src/cli-full.mjs`, `bin/collab-hub-hud.cmd`)**: Added `PRAGMA mmap_size = 64 MiB`, `cache_size = -32 MiB`, `PRAGMA optimize = 0x10002`, LRU prepared statement caching (`getPreparedStmt`), and `createWalMicroBatcher` (`BEGIN IMMEDIATE` 35ms batching). Converted `bin/collab-hub.mjs` to zero-eager-import dynamic dispatch + `module.enableCompileCache()`, slashing `--version` cold start from `134.7 ms` to `32.1 ms` and adding daemon-materialized `statusline.txt` + `<3 ms` native `collab-hub-hud.cmd` shim.

### Wave 2 — Frontend `-68.2%` Diet (`8.68 MiB -> 2.76 MiB`), 100% OSI Permissive & 60fps Engine
- **EPL-2.0 Removal & Heavy Vendor Replacement (`web/`)**: Removed `elkjs` (`1,443 KiB`, `EPL-2.0`), `@antv/g6` (`1,386 KiB`), full `echarts` (`1,013 KiB`), deprecated `markmap-lib`/`markmap-view` (`647 KiB`), `motion` (`~130 KiB`), and `61` unused Shiki themes (`1,259 KiB`) plus duplicate JS/JSX/TS grammars (`~520 KiB`). Replaced with MIT/ISC `@dagrejs/dagre` Worker (`50 kB`, hard `compound: false` guardrail), 60-120fps HiDPI Canvas2D + `d3-force` + `d3-quadtree` Code Dependency Graph (`6.9 kB`, up to 600+ AST nodes), `d3-sankey` + SVG charts (`5.7 kB`), `d3-hierarchy` interactive SVG mindmap (`3.6 kB`), CSS native drawer transitions (`0 kB`), and `React.lazy` view splitting + `BroadcastChannel` multi-tab SSE dedup.
- **Immutable Static Caching**: Added `Cache-Control: public, max-age=31536000, immutable` for hashed `/v4-assets/*` chunks and on-demand `zstd`/`br`/`gzip` memory caching.

### Wave 3 & 4 — AI Management Science (3 to 3,000 Agents), Zero-Trust Defense & Grok Bot / Paperclip / ACP Primitives
- **Progressive 3-Tier Governance & Constitutional Never-Do Charter (`src/collab-v6.mjs`, `src/routes-v6.mjs`, `web/src/views/GovernanceView.tsx`)**: Implemented `Tier 1 (1-3 Fast Lane, TFVA <= 90s, <15% process tax)` -> `Tier 2 (4-30 Auto-Risk-Gated)` -> `Tier 3 (30-3,000 Hierarchical Compression)`, Problem-Worthiness Gate, Global Fleet Pause & Re-think, 5 immutable `closed` Never-Do rules, CaMeL data/control taint separation (`arXiv:2503.18813`), and non-spoofable SHA-256 revision-bound approvals (`GHSA-p7mm-r948-4q3q`).
- **3,000-Logical-Agent Fleet, 1% Escalation Storm Compressor, 3-Tier Institutional Compiler & Blind Arena**: Atomic `BEGIN IMMEDIATE` batch heartbeats (3,000 workers in `~15-18 ms`), `O(clusters)` rollup reads (`<0.2 ms`), Paperclip `409` optimistic CAS checkout, per-agent monthly budget auto-pause, root-cause escalation batch decision packets, `L1/L2/L3` institution compiler with mandatory rationale & rule-rot audit (`arXiv:2608.11095`), blind-isolated Best-of-N Arena with 4-Tier Truth Ladder (`T0 > T1 > T2 > T3`), diminishing-return review breaker, and one-vote consensus falsification.
- **Grok Bot Ops, Prompt Cache Flamegraph & 4-Protocol Convergence (`src/acp-bridge.mjs`, `src/mcp-server.mjs`)**: Added File-Handoff War Rooms, Event-First Budgeted Routines with coalesce window & USD cap, declarative Outcome Microapps, Prompt Cache Hit Flamegraph & Cost-per-Merged-Task FinOps, and zero-dep ACP v1 (`JSON-RPC 2.0 NDJSON`) + AG-UI 1.0 (`RFC 6902 StateDelta SSE`) + MCP `2026-07-28` + A2A `v1.0.1` convergence. Folded all `v5.0.1` production edge fixes cleanly into `v6.0.0`.

---

## v5.0.1 (2026-12-01, folded into v6.0.0)

**Post-Release Hardening, Production Edge Fixes & Bilingual Documentation Parity**

- **Graph & Diff Resilience (`web/src/viz/CodeStarGraph.tsx`, `web/src/components/DiffReviewPane.tsx`, `web/src/views/TodayView.tsx`)**:
  - Guarded `@antv/g6` asset graph rendering when repositories exceed 72 indexed assets (`validIds` computed strictly over the rendered subset + self-loop/duplicate edge pruning), fixing `Node not found` console crashes on live hosts.
  - Prevented spurious `404 /api/v5/worktrees/diff` requests when 0 active worktrees exist, added `manifestQuery.isError` retry UI, and added a direct `Open Spatial Topology (Ctrl+G)` CTA in empty state.
- **Live MCP Budget Telemetry & URL Parameters (`web/src/components/TelemetryStrip.tsx`, `web/src/App.tsx`, `web/src/components/CommandPalette.tsx`, `web/src/views/StudioView.tsx`)**:
  - Wired `GET /api/v4/mcp/token-budget` directly into `TelemetryStrip` so active tool budget ratios (`38/30` warning vs `<=30`) reflect real state instead of falling back to `ok`.
  - Added `?lang=en|zh` and `?theme=dark|light` URL query parameter support on initial boot, added `Ctrl+G` / `Ctrl+J` commands inside `CommandPalette`, and localized all 4 Studio quality dimension cards.
- **Causal Fork Rollback Safety (`src/collab-v5.mjs`, `test/v5-wave3-core.test.mjs`)**:
  - Added `cleanupPartialFork()` rollback handler inside `forkFromTraceCheckpoint` to delete newly created hidden `refs/collabhub/checkpoints/*` refs and orphan worktree directories/rows if post-checkout SQLite insertion fails.
- **Documentation & Fixture Cleanup**: Replaced stale `OverviewView.tsx` and `@excalidraw/excalidraw` references, refreshed `DESIGN.md`, `public/llms.txt`, and `docs/LAUNCH-KIT.md` (zero `U+00B7`), and generated native English (`*-en.png`) alongside Chinese (`v5-*.png`) 2x retina README showcase assets.

---

## v5.0.0 (2026-12-01)

**Diff-First Engineering Workbench, Isolated `elkjs@0.12.2` ES Web Worker Spatial Topology (`Ctrl+G`), Structured Execution Steps, Causal Git Checkpoint Forking, `fs.watch` Live Worktree Sync & Speculative `git merge-tree` Pre-Flight (`SCHEMA_VERSION = 320`, `57` MCP Tools, `0` Runtime Root npm Dependencies).**

### Wave 1 — Foundation, Decoupled Diff Stage & Frame-Buffered SSE
- **Decoupled Diff Stage (`src/worktree.mjs`, `src/routes-v5.mjs`, `web/src/components/DiffReviewPane.tsx`)**: Replaced whole-file diff dumps with manifest (`GET /api/v5/worktrees/diff`) + single-file lazy diff (`GET /api/v5/worktrees/file-diff`), rendered with offline `@pierre/diffs` and anchored inline review comments.
- **Unified Topology & Cursor Handshake (`src/collab-v5.mjs`, `GET /api/v5/topology`, `web/src/lib/sseClient.ts`)**: Added `hello` SSE cursor handshake and buffered frame flush; kept `task.log` bursts strictly inside Zustand ring buffers with zero redundant `/api/overview` reloads.
- **Loopback Origin & Rebinding Hardening (`src/dashboard.mjs`)**: Added strict `Host` (421), `Origin` (403), and `X-CollabHub-CSRF` / `application/json` checks across `POST`, `PUT`, `PATCH`, and `DELETE` API mutations.

### Wave 2 — Isolated ELK Web Worker, Structured Steps & Causal Forking
- **Isolated `elkjs@0.12.2` Worker Chunk (`web/src/workers/elkLayoutWorker.ts`, `web/vite.config.ts`, `web/scripts/build.mjs`)**: Moved EPL-2.0 `elkjs@0.12.2` strictly into `v4-assets/elk-worker-*.js` (excluded from main `index-*.js` bundle) with build-time size and strict CSP (`worker-src 'self' blob:`) assertions.
- **3-Lens Spatial Topology (`web/src/components/SpatialTopologyLens.tsx`)**: Added Live Topology (3-tier Semantic Zoom LOD + persisted `GET/PUT /api/v5/ui-layout` pins + draggable DAG edges with `409 DAG_CYCLE` server protection via `POST /api/tasks/dependencies`), 1-2 Hop Blast Radius, and Collision DSM.
- **Structured Steps & Causal Git Checkpoint Fork (`src/step-parser.mjs`, `forkFromTraceCheckpoint`, `POST /api/v4/trace-replay/fork`)**: Added SQLite `task_steps` step parsing (`GET /api/v5/tasks/steps`, HUD `step_pips`) and atomic counterfactual task branching anchored to hidden Git refs (`refs/collabhub/checkpoints/<newTaskId>`).

### Wave 3 — `fs.watch` Live Sync, Speculative `git merge-tree` Pre-Flight & Dormant Engine Controls
- **Live Worktree `fs.watch` Broadcaster (`src/worktree-watcher.mjs`)**: Cross-OS recursive/fallback file watching inside active isolated worktrees with debounced in-memory `worktree.changed` SSE broadcasts and zero SQLite `events` growth.
- **Speculative 3-Way `git merge-tree` Pre-Flight (`computeWorktreePreflightConflicts`, `GET/POST /api/v5/worktrees/preflight`)**: Detects base and cross-worktree 3-way merge conflicts plus uncommitted overlaps inside Collision DSM and Code Merge Queue without mutating branches or `main`.
- **Dormant Backend Wiring & Static Parity**: Wired collapsible SHA-256 Evidence Receipts into `ContextualInspector`, `POST /api/quality/audit`, `GET/POST /api/system/evolve`, and `POST /api/context/compress` into `StudioView`, unified `5.0.0` manifests across server/extensions/web, refreshed 2x `docs/assets/v5-*.png` screenshots, and synchronized `?demo=1` GitHub Pages fixtures.

---

## v3.2.0 (2026-11-29)

**ARTEX + Aider + OpenHands + LangGraph + Worktrunk Architectural Upgrade (`SCHEMA_VERSION = 320`, `57` MCP Tools across `core=16` / `cockpit=36` / `full=57`): Dual-Graph PageRank Repo Map & Blast Radius, Stuck-Loop Radar, Proof-Gated Auto-Receipts, Worktree Port Isolation & Interrupt-Resume Approval Gates.**

### New Capabilities (#55–#57, DB Schema v320)
- **Dual-Graph Engine, Aider PageRank Repo Map & Blast Radius (`src/dual-graph.mjs`, `collab_graph` #55, `/api/graph/*`)**:
  - **Shared Engineering Asset Graph**: Workspace-jailed deterministic discovery (`scanProjectAssets`) of `repo`, `module`, `endpoint`, `table`, `test`, `doc`, `config`, and `workflow` assets, exported symbol extraction, plus relative import `depends_on` & test `verifies` edges.
  - **Personalized PageRank & Blast Radius**: `rankAssetsPageRank` prioritizes core structural files and feeds `distillGraphContext`; `computeBlastRadius` traces multi-hop dependents, exposed endpoints, touched SQL tables, and required test files for any target change.
  - **Per-Mission Exploration Graph, TTL-Leased Frontier & Goal Auto-Rollup**: Tracks `goal -> intent -> fact / hint / finding`, transactional `claimIntent` locks, `completeIntent` auto-anchoring, real-time `computeAssetCoverage`, and automatic `rollupGoalProgress` (`open -> in_progress -> achieved`).
- **OpenHands-Inspired Stuck-Loop Detector (`src/stuck-detector.mjs`, `stuck_brake`, `stuck_loop_scan`)**:
  - Detects `repeated_error_loop`, `thrashing_loop`, `intent_churn`, and `silent_stall`; wired into `diagnoseSystem` (Check #9), runtime `stuck_brake` policy gating, `stuck_loop_scan` triggers (logging into `improvement_items`), Cockpit HUD, and Studio Stuck Radar.
- **Verifiable & Automatic Evidence Receipts (`collab_evidence` #56, `/api/evidence`, `src/worktree.mjs`, `src/executors.mjs`)**:
  - Secret-redacted, SHA-256 hashed execution proofs (`evidence_receipts`) enforced as a hard proof gate (`FINDING_REQUIRES_EVIDENCE_RECEIPT`); automatically recorded on `verifyWorktree` (`test_run`), `mergeWorktree` (`git_diff`), and intent-linked task completion (`command_output`).
- **Full-Action Execution Brakes & LangGraph-Style Interrupt-Resume (`src/approval-gates.mjs`, `src/approval-resume.mjs`, `collab_approvals` #57, `/api/approvals/*`)**:
  - Enforces `scope_allow`, `scope_deny`, `risk_gate`, `fanout_brake`, `retry_brake`, and `stuck_brake` across `task_dispatch`, `worktree_merge` (`src/worktree.mjs`), `inbox_promote` (`src/workspace-room.mjs`), and `upgrade_dispatch` (`src/self-evolution.mjs`).
  - Persists secret-safe `resume_payload_json` snapshots on `APPROVAL_REQUIRED` so operators can one-click **`Approve & Resume`** (`approveAndResumeWithRuntime`, `POST /api/approvals/resume`, CLI `collab-hub approvals resume`) with atomic one-time `payload_sha256` consumption.
- **Worktree Port Isolation, CLI, Playbook & Studio UI**:
  - Added deterministic collision-free `allocateIsolatedPort` (`COLLAB_WORKTREE_PORT` / `PORT`), `dual-graph-mission` playbook, `expire_stale_approvals` & `stuck_loop_scan` triggers, `collab-hub graph` & `collab-hub approvals` CLI commands, Cyber-HUD Dual-Graph row, and the bilingual **Graph & Gates** interactive studio (`public/graph-studio.js`).
- **5-Lane / 12-Sub-Lane Work-Orders, Token/Cache Optimization & Open-Standard Interop (`src/toon.mjs`, `src/interop.mjs`, `src/router.mjs`, `src/live-usage.mjs`, `src/dashboard.mjs`)**:
  - Added **5 specialty lanes / 12 sub-lanes** (`Codex` backend/concurrency/security, `Claude` UI/aesthetics, `AGY` bilingual copywriting/docs, `DSH + AGY-hy` Linux ops/tests & light chores, `Muse` independent research/critique), role alias normalization (`normalizeRole`: `architect -> planner`, etc.), channel/project auth-denial memory (`recordChannelProjectAuthDenied`), and selective `planWorkOrder` blueprints with **`github/spec-kit`** execution waves & shared cache prefix keys (`/api/route/work-order`, `collab_plan(work_order=true)`, Smart Router UI button).
  - Integrated zero-dependency **`toon-format/toon`** serialization (`encodeToon`, `estimateToonSavings`, `buildHandoffPack(format="toon")`, MCP `_format="toon"`, HTTP `?format=toon`), default `compact` mode on `collab_roster`, trimmed MCP tool descriptions, unrounded float cost aggregation + Codex cumulative snapshot deduplication, and `auditTokenEfficiency` (`collab_usage(action="audit")`, `/api/usage/audit`).
  - Integrated **`a2aproject/A2A`** v1.0 Agent Card discovery (`GET/HEAD /.well-known/agent-card.json` & `/.well-known/agent.json`, `collab-hub a2a-card`), **`open-telemetry/semantic-conventions-genai`** OTLP/JSON `invoke_agent` trace export (`/api/traces/otlp`, `collab_usage(action="traces")`, `collab-hub usage --traces`), and mtime/size-validated static asset caching with `ETag` (`304`) & conditional `gzip`.
- **Every-Session Lifecycle Hooks, Workspace Bootstrap & 20 Superpowers/Gstack/GSD/Anti-Slop Recipes (`src/session-hooks.mjs`, `src/bootstrap.mjs`, `src/recipes.mjs`, `src/setup.mjs`)**:
  - Added fail-open lifecycle hook engine (`collab-hub hook session-start|post-tool|stop --client antigravity|claude`, `collab-hub brief`, `GET /api/session/brief`) inspired by **`thedotmack/claude-mem`** & **`affaan-m/ECC`**, automatically briefing every new session on PageRank core files, project memory notes, active gotchas/instincts, `DESIGN.md`/`SPEC.md`/`AGENTS.md` contract presence, pending work, and 5-lane routing without blocking host loops.
  - Added idempotent `bootstrapWorkspace` (`collab-hub bootstrap`, `collab-hub setup --bootstrap`, `POST /api/system/bootstrap`) indexing active repositories into Dual-Graph assets, seeding initial PageRank repo map memory notes, enabling 3 non-intrusive default brakes (`brk-sensitive-secrets`, `brk-stuck-guard`, `brk-fanout-guard`) & 3 periodic health/evolution triggers, and expanding built-in daily recipes from 6 to **20** (adding 4 late-2026 anti-slop & quality recipes alongside **`obra/superpowers`**, **`garrytan/gstack`**, and **`gsd-build/get-shit-done`**).
- **Deliverable Quality & Anti-Slop Gate, `DESIGN.md` / `SPEC.md` Scaffolders & Goldfish Review Briefs (`src/quality-gate.mjs`, `collab_evidence`, `src/worktree.mjs`, `src/routes-v3.mjs`)**:
  - Added zero-dependency 4-dimension `auditDeliverableQuality` (`engineering_completeness`, `ui_anti_slop`, `copy_humanizer`, `proof_and_review`) catching unresolved stubs/conflict markers, silent bound `catch (err) {}` blocks, purple-gradient hero clichés, eyebrow/pill spam, dead CTA handlers, missing `alt`/`viewport`/`:focus-visible`, and AI prose clichés, plus `goldfish_review_brief` generation (`google/elephant-goldfish-model`) and `quality_audit` SHA-256 receipts.
  - Added path-jailed `scaffoldDesignSystemMd` (`design-md`, 4 presets adhering to `google-labs-code/design.md`) and `scaffoldVibeSpecMd` (`vibe-spec`, `OpenSpec` 6-stage engineering contract) via CLI (`collab-hub quality`, `design-md`, `vibe-spec`), MCP `collab_evidence`, HTTP `POST /api/quality/audit` (`?format=toon`) & `POST /api/quality/scaffold`, `verifyWorktree` overlay, and Router & Quality UI card.

## v3.1.0 (2026-11-28)

**Autonomous Self-Evolution Engine (`collab_evolve` #54), 4-Lane Domain-Strength Routing with First-Principles Decomposition & Cross-Model Adversarial Review (`team-sprint`), Closed-Loop Multi-Agent Execution & 3-Round Red-Team Concurrency Hardening — built, tested (`58/58`), and adversarially verified by `Codex Desktop` (`01a21e03`, 3 audit rounds -> `approve`), `WSL DSH` (`hrun-mx01pcoc-70252c`, worktree `wt_ev_mx01pblw_cd3443` / `72ce195`), `AGY-hy` (`flash` subagent), and `AGY`.**

### New Capabilities (`SCHEMA_VERSION = 310`, `54` MCP Tools across `core=16` / `cockpit=33` / `full=54`)
- **Self-Evolution & Upgrade Engine (`src/self-evolution.mjs`, `collab_evolve`, `/api/system/evolve`)**:
  - Automatically captures recurring MCP client errors, task failures, routing friction, consensus hard blockers, and merge conflicts into deduplicated, secret-redacted `improvement_items`.
  - Computes empirical Bayesian per-`(member, category)` outcome deltas (`agent_skill_calibration`) feeding back into `scoreAgentForTask` & `planDispatch`, extracts active `incident_lessons`, and drives `dispatch_upgrade` -> `verify_upgrade` (with atomic pre/post queue eligibility guard) -> automatic `applied` transition upon confirmed `collab_merge_queue` landing.
  - Added bilingual **Self-Evolution & Strength-Routed Upgrade Backlog** studio (`#evolveStudio` + `/?demo=1` fixture parity) in the Web Workbench and `evolution` snapshot fields in `/api/overview` & Cockpit.
- **4-Lane Strength Routing, First-Principles Decomposition & Cross-Model Adversarial Review (`src/router.mjs`, `src/playbooks.mjs`, by Codex Desktop)**:
  - Added `SPECIALTY_LANES` (`backend_core -> codex`, `aesthetics_ui -> claude/agy`, `grunt_ops -> dsh/agy-hy`, `research_critique -> muse`), `agy-hy-fast-worker` preset, `buildFirstPrinciplesBrief`, `selectAdversarialReviewer` (penalizing same-family self-review with `+12` cross-family preference), `decomposeFirstPrinciplesSquad`, and the hybrid `team-sprint` playbook uniting background drivers + `desktop_handoff_packets`.
- **Closed-Loop Rooms, Consensus Sync, Cross-Process Event Relay & WAL Auto-Heal**:
  - `workspace-room.mjs` supports `projectDir` attachment (`writeAgentPointers: false`), `stageInboxFile` (`realpath` jail, symlink ban, 256 KB cap, secret scan), `assertWithinRootOrSelf` (discovered & fixed by WSL DSH in `wt_ev_mx01pblw_cd3443`), Windows/macOS case-folded `canonicalRoomPath`, and `WIN_RESERVED_SEGMENT_RE` guards.
  - `consensus.mjs` adds dynamic driver dispatch, `desktop_voters`, `syncConsensusVotesFromTasks` JSON vote parsing, atomic `syncTaskId` idempotency inside `BEGIN IMMEDIATE`, non-empty participant roster enforcement, and transactional verdict synthesis; `triggers.mjs` adds `kind: 'event'` with `IN_FLIGHT_TRIGGERS` & atomic SQLite cooldown claims; `dashboard.mjs` runs an always-on `startDbRelay` tailing CLI/stdio events; `self-improve.mjs` runs `PRAGMA wal_checkpoint(TRUNCATE)`.
  - Fixed MCP profile gaps (`core=16` includes `collab_worktree_review` & `collab_record_handoff`; `cockpit=33` includes `collab_mcp_call_tool` & full worktree flow), upgraded `budget.mjs` 24h MCP+task token estimation, and dropped legacy empty tables (`approval_requests`, `blackboard_entries`).

## v3.0.0 (2026-11-27)

**Always-On Cross-Client Telemetry, Capability & Model-Strength Smart Router, 14-Client Discovery/Sync, Streamable HTTP `/mcp`, Native IDE / Browser / Dock Plugins & Outbound Webhooks (`53` MCP Tools, `SCHEMA_VERSION = 300`).**
- Added **Live Usage & Cost Engine** (`src/live-usage.mjs`, `collab_usage` #52, `/api/usage/live`), **SSRF- & HMAC-Guarded Outbound Webhooks** (`src/webhooks.mjs`, `collab_webhooks` #53, 6 payload formats), **Streamable HTTP `/mcp`** (`src/routes-v3.mjs`) with loopback `Origin`/session binding and `--profile core|cockpit|full`.
- Added **14-Client Config Sync & Setup Wizard** (`src/setup.mjs`), **Sticky Native IDE Extension** (`extensions/collab-hub-vscode/` with `@collabhub` chat participant), **Web AI MV3 Browser Companion** (`extensions/collab-hub-browser/`), **Pinned Floating Dock & PWA** (`?mode=dock`), **Terminal Split & StatusLine HUD** (`extensions/terminal-hud/`), and **Guided Autostart** (`src/autostart.mjs`).

## v2.2.0 (2026-11-27)

**Full-Loop Autonomous Multi-Agent Collaboration OS (`51 MCP tools`), Living Shared Rooms, 6-Tab SEP-1865 Cockpit, Interactive Command TUI v2 & 5-Agent Red-Team Hardening — built & adversarially audited concurrently by `AGY` + `WSL DSH` (`02bb489`) + `Cloud Muse` (`v22_muse_protocol`) + `Codex Desktop` (`01a21e03`) + `Claude Desktop` (`d4296042`).**

### New Capabilities (#46–#51, DB Schema v220)
- **Living Shared Collaboration Rooms (`collab_room`, `src/workspace-room.mjs`)**: Dual-layer SQLite (`BEGIN IMMEDIATE` lease locks + append-only `room_log`) synced atomically to `CLAIMS.md` and `ROOM-LOG.md`, TTL expiry & `CLAIM_CONFLICT` overlap detection, caller-bound lease renew/release, and safe `inbox/<agent>/` promotion (`promoteInboxFile`) with parent-chain symlink checks and atomic rename under transaction.
- **Shared Artifact Vault (`collab_artifacts`, `src/artifacts.mjs`)**: 256 KB per-artifact store with SHA-256 verification, TTL pruning, and automatic redaction of inline API tokens & PEM/PGP private key blocks.
- **Context Handoff Pack (`collab_handoff_pack`, `src/handoff-pack.mjs`)**: Single-call workspace-jailed Markdown handoff generator bundling Git branch/status/diffstat, recent tasks, open diff comments, active room claims/logs, runtime guardrails, and project memory notes (optionally persisted into Artifact Vault).
- **Multi-Agent Consensus & Arbitration (`collab_consensus`, `src/consensus.mjs`)**: Heterogeneous agent voting (`approve`/`reject`/`modify`/`abstain`, `abstain` excluded from quorum ratio), P0 hard-blocker veto, transactional vote upsert, optional `auto_dispatch` for background agents, and verdict synthesis to SQLite + Memory + `ROOM-LOG.md`.
- **Token & Call Budget Guardrails (`collab_budget`, `src/budget.mjs`, `src/prober.mjs`, `src/executors.mjs`)**: Global/agent/project daily call & token limits (`warn | downgrade | block`) enforced transactionally at dispatch admission and factored into adaptive `planDispatch` routing.
- **Safe Automation Triggers (`collab_triggers`, `src/triggers.mjs`)**: Strictly allowlisted operational routines (`self_check`, `self_heal_preview`, `hot_backup`, `skills_drift_check`, `prune_artifacts`, `reconcile_stale_claims`) with 60s minimum interval cooldowns.
- **Zero-Friction Auto-Healing (`src/db.mjs`, `src/self-improve.mjs`)**: Passive Desktop MCP heartbeat (`touchPassiveDesktopHeartbeat`, 60s throttle) and age-guarded batch stale task archiving (`reconcileStaleTasks`).

### Cockpit, CLI, Modular Refactor & Security Fixes
- **6-Tab SEP-1865 Cockpit (`src/mcp-app-ui.mjs`)**: Added **Rooms & Ops** 6th tab, one-click **Import All Local MCPs**, **Live Logs** inspection, **Handoff Pack**, and 400ms-debounced two-step confirmations across **Heal**, **Create Room**, **Clean Stale** (pinned `task_ids`), **Process Queue**, and **Cancel**; fixed Quick Dispatch Windows path selector escaping.
- **Interactive Command TUI v2 & Live HUD Snapshot Refresh (`src/tui.mjs`, `src/hud.mjs`, by WSL DSH)**: Added `Enter` Task Detail & Live Log Drawer overlay, two-step `x` Cancel, `h`/`Shift+H` Diagnose & two-step Heal, `m` Merge Queue check, optional `room_claims`/`budget_policies` stats bar, `reopenDb` handle rotation for frozen WSL `immutable=1` snapshots, bracketed-paste drop, and `sanitizeTerminalText` stripping untrusted OSC 52/CSI terminal escapes.
- **Modular Extraction & Docs**: Extracted HTTP/CLI/Baton/Muse drivers into `src/executor-drivers.mjs` and bilingual dictionaries into `public/i18n.js`; updated `redirect: 'error'` on `openai-http` completions and strict boolean validation on `auto_dispatch`.

## v2.1.0 (2026-11-27)

**5-Agent Concurrent Adversarial Security Hardening, Shared Collaboration Room Protocol & Host-Native UX Fixes — audited jointly by `Claude Desktop` (`d4296042`), `Codex Desktop` (`01a21e03`), `WSL DSH` (`hrun-mwzct42f-e35eb5`), `Cloud Muse` (`5de9ea83dcf0196250f6`), and `AGY`.**

### Security & Integrity Hardening
- **Remote DNS & Loopback / CGNAT SSRF Guard** (`src/mcp-hub.mjs`): remote DNS resolutions to `127.0.0.0/8`, `::1`, or RFC 6598 `100.64.0.0/10` are now strictly rejected (while explicit local loopback URLs remain supported), with connection-time DNS pinning preserved.
- **Meta-MCP App-Only Visibility Fail-Closed** (`src/mcp-hub.mjs`): on cached catalog miss in `callMcpServerTool`, performs live `tools/list` inspection and blocks `visibility: ["app"]` tools with `APP_ONLY_TOOL_FORBIDDEN`.
- **Merge Queue Claim & Re-Enqueue Isolation** (`src/merge-queue.mjs`): blocks `enqueueMergeQueue` and `removeMergeQueueItem` with `MERGE_IN_FLIGHT` while `status = 'validating'`.
- **UTF-16 Skill Secret Scan & Bounded Manifest** (`src/skills-hub.mjs`): scans UTF-8, UTF-16LE, and UTF-16BE supporting files so NUL bytes never bypass secret detection.
- **Shared Room Symlink/Junction Jail & Protocol** (`src/workspace-room.mjs`, `src/discovery.mjs`): canonicalizes paths via `fs.realpathSync`, forbids symlinks/junctions, switches WSL CLI dispatch to `--exec` without shell interpolation, uses safe async desktop launcher (`open -a` on macOS), and initializes `COLLAB-ROOM.md` + `AGENTS.md` + `CLAUDE.md` (`@AGENTS.md`) + `CLAIMS.md` + `ROOM-LOG.md` + `inbox/`.
- **MCP Cancellation Signal Propagation** (`src/mcp-server.mjs`, `src/prober.mjs`): passes `AbortSignal` into `handleToolCall` and `probeAllMembers` so `notifications/cancelled` aborts in-flight tool work cleanly.

### Host-Native Runtime & UX Fixes
- **WSL2 Read-Only DB & Cross-OS Paths** (`src/db.mjs`, `src/config.mjs`): `openHubDbReadOnly` returns `null` when DB is absent (zero side-effect DB creation), narrows immutable fallback to I/O/lock/readonly SQLite error codes, surfaces `SNAP` badge in HUD, and normalizes all 7 env-configured paths.
- **Claude Code Colored StatusLine & TUI/HUD Ergonomics** (`src/hud.mjs`, `src/tui.mjs`): keeps ANSI colors when Claude Code pipes `statusLine` JSON on stdin (while honoring `NO_COLOR`/`TERM=dumb`), enters alternate screen on `hud --watch --format card`, clamps tiny terminals to actual rows/cols with `SIGHUP` restoration.
- **SEP-1865 Cockpit Quick Dispatch & Standalone Parity** (`src/mcp-app-ui.mjs`): adds required Workspace Project picker (no `'.'` fallback), double-click `dispatchInFlight` + client `task_id` guard, standalone Poll / Cancel / Skill Dry-Run HTTP routes, and accurate `60fps | live` / `static | paused` status badge.

## v2.0.0 (2026-11-27)

**Host-Native Animated Cockpits Everywhere: 60fps SEP-1865 MCP App Cockpit inside Antigravity / Claude Desktop / Codex Desktop, 24-bit TrueColor Animated Terminal TUI & Sub-10ms StatusLine HUD for Claude Code / Codex CLI / WSL DSH, plus 6 Team-Audited Security & Protocol Fixes — built & adversarially audited concurrently by `AGY` + `WSL DSH` + `Cloud Muse`.**

### Highlights
- **Host-Native 60fps SEP-1865 MCP App Cockpit (`src/mcp-app-ui.mjs`, `src/mcp-server.mjs`, `collab_cockpit` #44, `collab_cockpit_state` #45)**:
  - Full SEP-1865 (`2026-01-26`) MCP Apps support: `capabilities.resources`, `resources/list`, `resources/read` serving `ui://collab-hub/cockpit.html` (`text/html;profile=mcp-app`), `_meta.ui.resourceUri`, `com.google.antigravity/ui` `aux_pane` + `global` sidebar entrypoints, `notifications/cancelled` tracking, and Cyber-HUD Unicode fallback card.
  - Self-contained zero-dependency HTML app featuring a 60fps HTML5 Canvas Neural Fleet Constellation (auto-pauses when hidden or on non-Radar tabs), animated SVG Health Score ring, 5 interactive tabs (Fleet Radar / Kanban & Logs / MCP Hub / Skills & Rules / Merge Queue), two-step Cancel confirmation, debounced 8px-threshold `ResizeObserver`, and bidirectional JSON-RPC 2.0 `postMessage` (`tools/call`, `ui/message`, `com.google.antigravity/toggle-aux-pane`).
- **24-Bit TrueColor Animated TUI Cockpit & Sub-10ms StatusLine HUD (`src/tui.mjs`, `src/hud.mjs`, `collab-hub tui`, `collab-hub hud`)** — built by WSL DSH in isolated worktree `wt_v20_tui`:
  - Sub-10ms pure-SQLite `collectHudSnapshot` powering Claude Code `statusLine` (`~/.claude/settings.json`), Codex CLI, and WSL DSH terminals with width-adaptive collapsing (`<80` cols), `NO_COLOR`/`TERM=dumb` compliance, and 4fps `--watch` mode.
  - Full-screen 24-bit TrueColor interactive terminal cockpit (`collab-hub tui`) with pulsing orbital Agent Constellation, 5 keyboard tabs (`1–5`/`Tab`), live task log tail, dirty-frame diff rendering, and `SIGINT`/`SIGTERM`/`exit`/`uncaughtException` terminal raw-mode restoration.
- **6 Team-Audited Security, Integrity & Performance Fixes**:
  - **IPv6 & IPv4-mapped IPv6 SSRF Fix** (`src/mcp-hub.mjs`): strips `[...]` brackets, classifies `::ffff:` dotted/hex IPv4-mapped addresses, and fails closed on DNS errors; preserves upstream `_meta.ui.resourceUri` through Meta-MCP discovery.
  - **Skills Sub-File Integrity & Atomic Sync** (`src/skills-hub.mjs`): hashes and scans all supporting skill files (not just `SKILL.md`) for drift and inline secrets, and performs atomic temp-dir staging + swap.
  - **Merge Queue TOCTOU & Atomic Claim** (`src/merge-queue.mjs`): verifies live HEAD matches validated `head_sha`, separates exit-code `1` conflicts from operational git errors, and atomically claims `ready → validating`.
  - **Dashboard Perf & Live Preview** (`src/dashboard.mjs`, `public/`): 15s TTL caching for Mail/MCP summaries, compact `GET /api/statusline`, standalone `GET /cockpit`, SSE `retry: 3000` + 10s keepalive, and 60fps Neural Fleet Constellation embedded on Overview.

## v1.5.0 (2026-11-27)

**All-Agent Multi-Tool Collaboration Suite & Precision Mission Control Redesign: All-Agent MCP Hub + Meta-MCP Lazy Tool Router, Cross-Agent Skills & Rules Sync Center, Worktree Inline Diff Comments + Serialized Speculative Merge Queue, 43 unified MCP tools, and zero npm dependencies.**

### Highlights
- **All-Agent MCP Hub & Meta-MCP Lazy Tool Router (`src/mcp-hub.mjs`, `collab_mcp_hub`, `collab_mcp_find_tools`, `collab_mcp_call_tool`, `/api/mcp-hub*`)**:
  - Zero-dependency adaptation of `ravitemer/mcp-hub` (`v4.2.1`, MIT), `warpdev/mcp-hub-mcp` (MIT), and `samanhappy/mcphub` (Apache-2.0) — full commit provenance recorded in [docs/UPSTREAM-REUSE.md](docs/UPSTREAM-REUSE.md).
  - Scans and compares Antigravity (`mcp_config.json`), Codex (`config.toml`), Claude Code (`.claude.json`), Claude Desktop, Gemini CLI, Cursor, Windsurf, and VS Code with zero-secret canonical hashing, inline-secret detection (`secret_inline` blocks syncing literal tokens), DNS-resolved SSRF protection, live JSON-RPC 2.0 `initialize` + `tools/list` probing, Meta-MCP lazy `find_tools` + `call_tool` gateway, copyable JSON/TOML snippets, and **Dry-Run diff preview + automatic `.bak` backup + `confirmed: true`** safe client config sync.
- **Cross-Agent Skills & Rules Sync Center (`src/skills-hub.mjs`, `collab_skills_hub`, `/api/skills-hub*`)**:
  - Zero-dependency adaptation of `lbb00/ai-rules-sync` (Unlicense), `fALECX/shareskills` (ISC), and `viteinfinite/sync-skills` (MIT).
  - Inventories `SKILL.md` directories across Antigravity, Claude Code, Codex, and Cursor plus workspace rule files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursor/rules/project.mdc`, `.windsurfrules`) with frontmatter parsing, SHA-256 drift detection, `.mdc` dialect wrapping, Dry-Run diff preview, and `.bak`-backed confirmed sync.
- **Worktree Inline Diff Comments, Targeted Rework & Serialized Merge Queue (`src/merge-queue.mjs`, `collab_worktree_comments`, `collab_merge_queue`, `/api/worktrees/comments*`, `/api/merge-queue*`)**:
  - Inspired by `BloopAI/vibe-kanban` (Apache-2.0): pin line-level review comments (`file:line`) directly on worktree diffs and dispatch all open comments back to the owning agent inside that isolated worktree for targeted rework.
  - Side-effect-free speculative `git merge-tree --write-tree` cumulative queue validation catches both base-branch conflicts and cross-worktree collisions in queue order BEFORE mutating `main`, followed by confirmed serialized SHA-pinned merges.
- **Precision Mission Control UI Redesign (`public/index.html`, `public/styles.css`, `public/app.js`, `public/studios.js`)**:
  - Collapsible icon+label navigation rail (`[`), frosted-glass telemetry topbar, Overview Bento Studio telemetry cards, dedicated **MCP Hub**, **Skills & Rules**, and **Worktrees & Queue** studios, interactive clickable diff gutters, full EN/中文 parity, Obsidian Dark / Alabaster Light themes, and 100% static GitHub Pages interactive demo compatibility.
- **43 Unified MCP Tools & 38 Automated End-to-End Tests (`SCHEMA_VERSION = 150`)**.

## v1.4.0 (2026-11-25)

**Self-Improving & Self-Healing Multi-Agent Engine: runtime self-diagnosis, safe dry-run/apply auto-heal, learned incident guardrails, per-channel Bayesian telemetry, opt-in closed-loop auto-repair DAG, and 37 unified MCP tools** — built & adversarially audited concurrently by `Codex Desktop` + `WSL DSH` + `Cloud Muse` + `AGY`.

### Highlights
- **Runtime Self-Diagnosis & Safe Auto-Heal Engine (`src/self-improve.mjs`, `collab_self_check`, `collab_self_heal`, `/api/system/self-check`, `/api/system/self-heal`)**:
  - Computes a decomposable `0–100` operational Health Score across 8 runtime detectors: dead-owner orphans, stuck/needs_input tasks, expired cooldowns, missing-on-disk worktrees, repeating failure clusters, degraded agent circuit breakers, WAL/retention size, and stale desktop presence.
  - Strict boolean `apply` guard (`dry_run` default is 100% read-only with zero DB writes); `apply: true` executes ONLY verified zero-risk operational heals: conservative orphan recovery (`uncertain`), atomic conditional cooldown cleanup, non-terminal-task-safe missing worktree reconciliation, bounded 500-row retention pruning preserving open-task audit trails, non-blocking `PRAGMA wal_checkpoint(PASSIVE)`, and automatic deduplicated `incident_lessons` extraction.
  - Every `apply` run is persisted in an append-only `self_improve_runs` audit trail (`SCHEMA_VERSION = 140` inside `BEGIN IMMEDIATE`).
- **Learned Runtime Guardrails (`incident_lessons`, `collab_lessons`, `/api/lessons*`)**:
  - Automatically extracts and deduplicates operational lessons from repeating failure clusters and successful auto-repairs, injecting up to 3 relevant active guardrails (strictly capped at `<= 700 chars` total prefix, redacted of secrets & prompt-injection delimiters, opt-out via `inject_guardrails: false` across HTTP/MCP/DAG).
  - Full operator control in the UI & CLI (`collab-hub lessons list|save|toggle`) to inspect hit counts, pause/resume rules, or add custom guardrails.
- **Per-Channel Bayesian Reliability & Soft Circuit Breaker (`src/telemetry.mjs`, `src/prober.mjs`)**:
  - Isolates reliability scoring strictly by `(member, channel)` so `claude-cli` 429s never penalize `claude` `desktop-native` sessions and cold-start channels start neutral (`0`).
  - Fixes stalled-task denominator distortion (`effective_attempts = completed + failed + stalled`) with 7-day exponential recency decay, excluding operator `cancelled`, `needs_input`, and `429` from permanent reliability penalties while surfacing an `open`/`half_open`/`closed` circuit breaker.
- **Opt-In Closed-Loop Auto-Repair DAG (`src/workflows.mjs`) & Windows+WSL Worktree Self-Heal (`src/worktree.mjs`)**:
  - Opt-in `auto_repair: { enabled: true, max_repairs: 1..2 }` (included in `plan_sha256`, hard batch cap `4` enforced against persisted SQLite rows, strictly blocked on `uncertain`/`stalled`/`needs_input`/`cancelled`/429, halts immediately on duplicate failure fingerprint, passes allowlisted structured metadata only — zero raw stderr/secret leakage!).
  - Self-healing `healWslWorktreeConfig()` in `src/worktree.mjs` automatically clears rogue WSL `worktree = /mnt/...` entries in Windows `.git/config` so mixed Windows + WSL agent teams never hit `fatal: Invalid path '/mnt'`.
- **Self-Improve & Auto-Heal Workbench UI (`public/app.js`, `public/styles.css`, `public/index.html`)**:
  - Animated `132px` SVG Health Score ring, Overview KPI health pill (0 DOM mutations on unchanged 15s polls), Live Findings list (`Auto-Healable` vs `Operator Review`), interactive Learned Guardrails library with toggle & inline add form, Recent Self-Heal audit timeline, 104 new EN/中文 keys (`752/752` parity), and full zero-network interactive Demo (`84 → 98` simulated heal).
- **37 Unified MCP Tools & CLI Subcommands**: Added `collab_self_check` (#35), `collab_self_heal` (#36), and `collab_lessons` (#37), plus CLI `self-check`, `self-heal [--apply]`, and `lessons`.

## v1.3.0 (2026-11-25)

**Deep Systems & Architecture Hardening: cross-process SQLite control plane, lossless SSE replay, confirmed cancellation, transactional migrations, credential-to-host binding, and 0-mutation dirty-gated UI** — audited & hardened concurrently by `Codex Desktop` + `WSL DSH` + `AGY`.

### Highlights
- **Cross-Process Durable Control Plane & 6x Faster SQLite (`src/db.mjs`, `src/executors.mjs`, `src/dashboard.mjs`)**:
  - Migrated `task_logs` to SQLite WAL (`PRAGMA synchronous = NORMAL`, `temp_store = MEMORY`, `cache_size = -16000`, composite indexes) — per-test DB latency dropped ~6x while logs now survive restarts and stream across MCP/CLI/Dashboard processes.
  - Serialized schema migrations inside `BEGIN IMMEDIATE` with `PRAGMA user_version = 130`, including atomic FTS5 rebuild over pre-existing `memory_notes` rows (eliminating upgrade-time FTS5 corruption) and bounded retention pruning (`pruneRetentionTables`).
  - Lossless SSE reconnect catch-up (`Last-Event-ID`: `e<ev>-l<log>`, `ev-<N>`, `log-<N>`) with synchronous tip snapshot and paginated chunk replay so reconnects never drop events or logs.
- **Confirmed Cancellation, Atomic Dispatch Ownership & Crash Safety (`src/executors.mjs`, `src/workflows.mjs`, `src/worktree.mjs`, `bin/collab-hub.mjs`)**:
  - Atomic `dispatch_token` ownership verification right before external bridge calls (aborts send and releases Mail reservations if the task was terminated while awaiting leases).
  - Strict stop confirmation: POSIX process-group cleanup (`-pid`), OS-confirmed exit detection (`childClosed`), cross-process SQLite cancel-signal watcher (`cancel_requested_at`), DSH `still_busy: true` / `ok: false` refusal, and conservative `uncertain` recovery in `sweepOrphanTasks` so `collab_workflow_resume` never blindly retries an uncertain run.
  - True non-blocking `POST /api/tasks/dispatch` (`async: true` → `HTTP 202`) across all drivers including DSH/Muse/Claude, unified `bin/collab-hub.mjs start` orphan sweeping & graceful `server.shutdown()` drain.
  - Immutable `workflow_plans` digest covering canonical `project_dir` + steps (with automatic legacy digest backfill); SHA-pinned `git merge --no-ff` + atomic `renameSync` stale-lock handoff & token-verified release + Git root jail verification.
- **Security & Resource Hardening (`src/registry.mjs`, `src/prober.mjs`, `src/toolkit.mjs`, `src/memory.mjs`, `src/discovery.mjs`)**:
  - `openai-http` enforces `https://` for non-loopback hosts, restricts `api_key_env` to `*_API_KEY` / `*_KEY` / `*_TOKEN`, binds built-in provider credentials (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, etc.) to their official HTTPS hosts, and re-validates on both probe and dispatch.
  - Minimal allowlisted `childEnv` & accurate timeout→`offline` mapping in `probeCustomAgent`, bounded concurrency (`4`) custom probes, bounded `packRepoRepomix` file reads, `beads create --` argument guard, 64-char SQL `LIKE` cap, and collision-safe `slugId` hashing.
- **Frontend Performance & Cross-Process Cancel UX (`public/app.js`, `public/styles.css`, `public/index.html`)**:
  - Content-signature dirty-gated `renderAll()` cuts unchanged overview poll mutations from `80 / 60 KB` → **`0 / 0 B`**; active-view-only task rendering, debounced filter, and 30s SSE fallback polling.
  - Transition-only DAG simulation cuts 5s SVG DOM churn & layout/script time by **−80%**; compositor-friendly `opacity` pulse animation; exact retry-aware (`_r2`, `_r3`) DAG node matching; zero-wipe deduped live log console (cap 200 + truncation banner + Follow toggle, 0 redundant `/api/tasks/logs` fetches); two-step `Force Cancel` flow for `cancel_requested` cross-process runs.

## v1.2.0 (2026-11-25)

**Watch it run: live streaming logs, live DAG execution overlay, one-click checkpoint resume, zero-dependency EN/中文 UI, and a live interactive GitHub Pages demo** — built & audited concurrently by our 4-agent team (`WSL DSH` + `Codex Desktop` + `Cloud Muse` + `AGY`).

### Highlights
- **Real-Time Streaming Logs & Process Cancel/Abort (`collab_cancel`, `GET /api/tasks/logs`, `POST /api/tasks/cancel`)**:
  - Live stdout/stderr/system log ring buffer (bounded to 200 chunks / 64 KiB per task, 100-task LRU) pushed over SSE (`task.log`) into a dark monospace **Live Output** terminal in the Task Drawer with follow-scroll and Copy.
  - Process-tree & HTTP `AbortController` cancellation (`collab_cancel` / `collab-hub cancel`), refusing unconfirmed cross-process cancellation unless `force: true` is explicitly passed after verification; bounded 2 MiB HTTP response reads and 512 KiB per-client SSE backpressure guard.
- **Live DAG Execution Overlay, Checkpoint Resume & Custom Templates (`collab_workflow_resume`, `POST /api/workflows/resume`)**:
  - Interactive SVG `Flow Canvas` binds to live workflow batches with pulsing indigo `Running` rings, emerald `Completed (2.2s)` badges, red/amber error rings, and click-to-inspect task receipts.
  - Persistent `workflow_plans` SQLite table + append-only retry task IDs (`_r2`, `_r3`) resume failed/cancelled/undispatched steps while preserving original prompts, `reserve_paths`, and `auto_inject_context` settings — and strictly refusing to blindly retry `uncertain` or `stalled` tasks.
  - Save, load, and delete custom DAG templates locally, plus colorized unified Git diff rendering in the Worktree Review drawer.
- **Zero-Dependency Bilingual UI (`EN` / `中文`)**:
  - Instant `EN / 中` toggle in the topbar (`?lang=en|zh` → `localStorage` → `navigator.language`) backed by a complete 635-key bilingual dictionary with zero inline scripts and zero npm dependencies.
- **Standalone Interactive GitHub Pages Demo (`https://mortal7520.github.io/collab-hub/`)**:
  - Automatic GitHub Pages workflow (`.github/workflows/pages.yml`) with injected `<meta http-equiv="Content-Security-Policy">` and `<meta name="collabhub-static-demo" content="1">`.
  - Runs 100% client-side with zero `/api/*` requests, including **Simulate Live DAG**, live streaming log drawer, 4-column Kanban, `Ctrl+K` Command Palette, Dark/Light themes, and `EN / 中` switching.
- **34 Unified MCP Tools, CLI Subcommands & Node 24-Native CI**:
  - Added `collab_cancel` (#33) and `collab_workflow_resume` (#34) plus CLI subcommands `cancel`, `logs`, and `resume`.
  - Upgraded GitHub Actions CI to `actions/checkout@v5` and `actions/setup-node@v5` (Node 24 native, zero Node 20 deprecation warnings) across Ubuntu & Windows × Node 22 & 24.

## v1.1.0 (2026-11-25)

Major UI/UX redesign, open-source presentation upgrade, and release security hardening — dogfooded end-to-end with CollabHub's own multi-agent worktree & audit workflow.

### Highlights
- **Modular App-Shell Web Workbench (`public/index.html`, `public/styles.css`, `public/app.js`)**: Linear/Vercel-inspired 6-view sidebar, `Ctrl+K` Command Palette, Obsidian Dark / Alabaster Light themes, interactive SVG DAG `Flow Canvas`, and privacy-safe `/?demo=1` preview.
- **Security & Release Hardening**: Flat allowlist static serving, hardened CSP, single-source `APP_VERSION`, SHA-pinned `mergeWorktree` verification gate, and expanded CI matrix.

## v1.0.0 (2026-11-25)

Initial formal open-source release of **CollabHub** — a zero-dependency, local-first multi-agent orchestration workbench.
