# CollabHub Architecture (`v8.0.0` Modular Micro-Kernel)

## Layered Topology

- **L0 Surfaces (`bin/`, `src/dashboard.mjs`, `src/mcp-server.mjs`, `src/tui.mjs`, `web/`)**:
  - Web Workbench (`:5290`), SEP-1865 MCP App Cockpit (`ui://collab-hub/cockpit.html`), 24-bit TUI, `<3 ms` HUD shim, and 4-tier MCP Gateway (`micro=6` KV-cache-safe frozen prefix | `core=16` | `cockpit=36` | `full=57`).
- **L1 Micro-Kernel (`src/kernel/`, `<= 400` LOC per file, zero circular deps)**:
  - `contracts.mjs`: Canonical RFC-8785 JSON serialization, module/slot schema validation, license firewall (blocks GPL/AGPL), and local overlay loader (`<APP_ROOT>/local/`).
  - `capability-bus.mjs`: Decoupled sync/async capability registry (`registerCapability`, `callCapability`, `callCapabilitySync`) with automatic graceful fallback (`{ status: "detached" }`) when a pack is disabled or removed.
  - `registry-loader.mjs`: Reads immutable `modules.json`, merges non-mutating env/local overrides, and writes K8s-style `observed_generation` status conditions + append-only changelogs to `<DATA_DIR>/status/`.
  - `sql-authorizer.mjs`: Wraps Node.js `node:sqlite` `db.setAuthorizer()` + `EXPLAIN QUERY PLAN` for compile-time SQL table/column verification, bipartite table liveness proofs, and per-pack table write sandboxing.
  - `pack-archive.mjs`: Deterministic `.chpack` JSON/ZIP-manifest bundler and SHA-256 integrity verifier (zero `U+00B7`/`U+30FB`, fixed timestamps).
- **L2 Core Engine Packs (`src/packs/<id>/`, 11 Detachable Packs)**:
  - `git-plumbing`, `duplex-mux`, `workspace-vcs`, `semantic-merge`, `code-graph`, `cache-context`, `ifc-sandbox`, `mutation-gate`, `temporal-memory`, `bandit-finops`, `repo-contracts`.
- **L3 Governance & Evolution Packs (`src/packs/<id>/`, 5 Engineering Pillars)**:
  - `audit-ledger` (RFC-8785 SHA-256 hash chain + Ed25519 signatures + SQLite `RAISE(ABORT)` immutability triggers + `Agent Trace v0.1.0`).
  - `review-lens` (5-Chapter Call-Graph Topological Diff Slicer + `<= 400 LOC` & pack-boundary fitness checks).
  - `doctor-dst` (Compile-time SQL/EQP verifier + dead-wiring check + seeded `db.serialize()` Deterministic Simulation Testing).
  - `canary-upgrader` (Per-pack `_pack_migrations` Expand/Contract linter + `contracts.lock.json` + `VACUUM INTO` shadow canary & stale `-wal`/`-shm` quarantine rollback).
  - `perf-optimizer` (Native `perf_hooks` `burnRate(0.99)` + `statement.stat` + **CPVP / PCMA / TEFI** Token-ROI ledger + domain-partitioned dirty epochs).
- **L4 Private Local Overlay (`<APP_ROOT>/local/`)**:
  - Stores machine-specific workspace allowlists (`config.json`), runtime module/slot overrides (`module-overrides.json`), and custom probes outside the tracked MIT repository.

## Dashboard and MCP entry points

- `src/dashboard.mjs` owns startup and background workers. The HTTP server composes the request policy, exact route table, versioned routes and per-listener state. Asset negotiation, overview probes, event replay and committed database reads each own their associated state. Versioned routes run after exact and task-detail routes.
- MCP stdio in `src/mcp-server.mjs` and Dashboard's Streamable HTTP route share one JSON-RPC dispatcher. `src/mcp-catalog.mjs` owns discovery and profile scopes. Tool invocation owns session cancellation, accounting and result envelopes. Named domain handlers own the tool implementations. Every HTTP listener owns its session table and tool cancellation controllers. Closing one listener releases its sessions without affecting peers that share its database.
- Dashboard and MCP share worktree comment and merge-queue operations. The transport adapters retain their own input aliases, status codes and authorization. Existing CLI signatures and Desktop MCP resource URIs are stable.
- Legacy Ops and Graph studios route tabs to renderers. The browser asset registry supplies the imported modules to both the HTTP server and the Pages build.
- Task environments, the desktop bridge and provider authentication keep their existing boundaries. The dashboard router and MCP dispatcher do not launch new automations as part of discovery.
- Task environments keep catalog and task leases in the backend entry point, Git archive and snapshot operations in `src/task_env_snapshot.py`, and namespace launch and cancellation in `src/task_env_guest.py`. The bound task MCP and provider launcher share the process-tree helper with the dispatch drivers.

## CLI commands, playbooks and task execution

- `src/cli-full.mjs` resolves arguments, aliases and SQLite access mode before loading the selected command domain. The domain owns command behavior and output. `bin/collab-hub.mjs` serves help and package-only commands.
- Playbooks keep their task-specific dependencies together. The trigger scheduler owns timing, re-entrancy and persisted results. Trigger action modules own maintenance and analysis operations.

- `routes-v3.mjs` matches method and exact path. Its route groups own wire parameters and domain calls, and share the existing response helpers. Dashboard's version precedence and bounded body reader remain in the parent HTTP boundary.
- `executors.mjs` exports the stable task API. Dispatch prepares a request, commits the reservation, acquires external leases and verifies ownership before handing it to the delivery coordinator. Polling reads receipts and reconciles state. The task store owns task reads and compare-and-set updates, and the live-state module owns process-local cancellation and send ownership.
- `public/studios.js` coordinates the legacy workbench. The overview, MCP, skills, merge queue and comments studios own their UI behavior. Local HTTP and the GitHub Pages build share the studio module file list.

## Deploying changes to capability packs

The installed pack archive caches the source and manifest hashes. For a release that changes a packaged source or manifest, build a fresh archive from the candidate with `collab-hub module pack-bundle --out STAGED_ARCHIVE`. Verify that staged archive against the candidate, retain the previously installed archive as the rollback copy, and replace the installed file as part of the same rollout. Run module verification against the installed archive before declaring the release healthy.
