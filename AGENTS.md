# CollabHub v11 — Modular Multi-Agent Control Plane Index

CollabHub v11 is a zero-runtime-dependency, modular orchestration control plane (downward-only layer boundaries, soft 450 LOC advisory without arbitrary hard LOC ceilings, 0 dead exports, 0 clones) wiring real MIT/Apache-2.0 open-source tools across **11 local and cloud engines** (`codex`, `claude`, `gemini`, `dsh`, `codync`, `agy`, `codex-cloud`, `muse`, `jules`, `magpie`, `dots`). See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the zero-overlap 4-layer division of labor.

## Hard Rules
1. **Structural Quality**: Downward-only layer boundaries (`core/`/`drivers/`/`adapters/` must not import `surface/` or `bin/`), no arbitrary hard LOC cap (450 LOC soft advisory), `0` runtime npm deps, `0` dead exports / `0` circular deps (`fallow`), `0` `shell: true`, MIT/Apache-2.0/BSD/ISC only (`npm run check:budget`).
2. **Tier-2 Gates**: `merge_worktree`, `delete_dirty_worktree`, `delete_branch`, `modify_production`, and `external_send` MUST pass `core/gates.mjs` (`requireApproval`) across native operators, CLI, HTTP, and MCP. Only installed scoped operators can reserve an authorized delivery. Preserve active native permissions until a supported upgrade.
3. **Real Parallelism**: Single-agent default; disjoint `file_sets` automatically spawn isolated `git worktree` batches + `mcp-agent-mail` file leases (released in `finally`) + optional `verify_cmd`.
4. **CI Cap**: Hard cap `MAX_CI_ROUNDS = 2`; round 3 always halts in `needs_human`.
5. **Cross-Family Integrity**: `adapters/review.mjs` omits author transcripts and rejects same-family reviewers; explicit pinned `member` refuses silent cross-family failover on 429.
6. **Owner-PID Safety & Zero OAuth Proxying**: Tasks/steps record `owner_pid + owner_pid_start_time` so reconciler never kills live sibling MCP/CLI children; consumer OAuth accounts use official CLIs only (`magpie-cli` refuses OAuth tokens).

## Layout
- `core/` — `config`, `db`, `gates`, `proc`, `sandbox` (`sandbox.json`), `tools`, `runtime`, `reconcile`, `workflow` (`runOrchestratedTask`, `delegate`, `race`), `import-v7`.
- `drivers/` — `index` (dispatcher + 3-state probes), `cli` (`codex`/`claude`/`gemini`/`agy`), `dsh` (`{ cwd, message }`), `muse` (`POST /publish`, `GET /tasks/<id>`, `muse-tools`), `cloud` (`codex-cloud`/`jules`/`dots`/`codync`/`magpie`).
- `adapters/` — `vcs` (`worktree`, `weave`, `git-setup`), `mail` (`mcp-agent-mail`), `diff` (`sem`, `fallow`, `caveman`, WriteHub fact-lock), `review` (cross-family blind review).
- `surface/` — `mcp` (6 tools), `http` + `http-routes`, `hooks` (intent routing + anti-loop Stop), `ui.html` + `ui.js`.
- `bin/` — `collab-hub.mjs` + `cli-commands.mjs` + `collab-hub-hud.cmd`.
- `scripts/` — `check-budget.mjs`, `sync-hosts.mjs` (canonical 5-host manifest generator + CI drift gate).
- `test/` — Behavioral, multi-process owner-PID, wire-protocol, workflow, gate-matrix, and real-OSS tests (`npm test`).
