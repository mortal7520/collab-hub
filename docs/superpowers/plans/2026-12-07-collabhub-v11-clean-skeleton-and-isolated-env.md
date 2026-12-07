# CollabHub v11 Clean Modular Skeleton, Root-Cause Fixes & Real Isolated Environment

**Goal:** Eliminate every P0/P1 production defect discovered in live `v10.db` forensics, refactor CollabHub into a crystal-clear 5-folder architecture (`core/`, `drivers/`, `adapters/`, `surface/`, `bin/`), deploy the real Grok-Bot-grade isolated environment (`leepokai/Codync v2.57.2` + Windows `srt-win.exe` WFP/SID + WSL `bwrap`/`unshare`), clean all host drift/duplicate registrations, and archive all 6 research tracks cleanly.

## Architectural Principles (Zero Overlap, Quality over Arbitrary Line Caps)

- **Structural Discipline (No Arbitrary Total-LOC Cap):** Enforce `<= 350` LOC per source file, low function cyclomatic complexity, `0` runtime npm dependencies, `0` dead exports / `0` circular dependencies (`fallow`), `0` `shell: true`, `0` personal paths/private IPs, MIT/Apache-2.0/BSD/ISC licenses only.
- **Zero-Overlap Division of Labor:**
  - **Codync (`v2.57.2`)** owns persistent named Bots, per-bot threads/worktrees, `@name` group chat, mobile/ChatGPT/Dots encrypted remote control & approvals (NO duplicate `core/swarm.mjs` inside CollabHub).
  - **Real OS Sandbox (`srt-win.exe` WFP+SID + WSL `bwrap`/`unshare`)** owns real filesystem/network boundaries (NO fake env-only security theater).
  - **Native Host Plugins & Local MCP Organs** (`cc-safety-net`, `deliberation`, `codex-plugin-cc`, `CuaDriver`, `EgoLite`, `WebSearchCrawl`, `WriteHub`, `UltraToolkit`) stay directly connected to each host (NO duplicate `drivers/organs.mjs` wrapper; NO zero-sample D-UCB1 Bandit / Shadow Queue).
  - **CollabHub** owns the single durable control-plane state machine (`v10.db`), 6 MCP tools, 10 HTTP routes, Tier-2 human approvals, real worktree + mail-lease parallel orchestration, bounded `<= 2` CI loop, cross-family blind review, and deterministic routing.

## Root-Cause Fixes Included

1. **P0-1 Multi-Process Friendly-Fire Assassination:** Persist `owner_pid` + `owner_pid_start_time` on tasks/steps; `reconcileOnce` ONLY reclaims a task when its owning process is dead (never kills another live MCP/CLI process's children); CAS DB state BEFORE killing; extract real tail error + exit/signal in `drivers/cli.mjs`.
2. **P0-2 Broken External Wire Protocols:** Fix `drivers/dsh.mjs` (`dsh_send` uses `{ cwd, message }`, not `prompt`); fix `drivers/muse.mjs` (`POST /publish` with exact `{ task_id, envelope }` + `GET /tasks/<task_id>` + unwrap `operator_client.py` `.result`, plus read-only/bounded `muse-tools` envelope bridge).
3. **P0-3 Unwired Orchestration Promises:** Wire `createWorktree`, `acquireMailFileLease`/`releaseMailFileLease`, parallel disjoint batch execution, `advanceCiRound` (`verify_cmd`, `MAX_CI_ROUNDS = 2`), `delegate` pipeline, `race` multi-engine worktree race, and `git-setup` into real production paths.
4. **P0-4 Explicit Member Pinning & Exact 429 Cooldowns:** Never silently failover pinned `member !== 'auto'` across model families; parse `try again at <date>` / `retry-after` into real cooldown timestamps.
5. **P1-1 Honest 3-State Health Probes & Dispatched Cloud Poller:** Report `online | needs_auth | offline` truthfully; stop counting `dispatched` cloud re-attach polls against `RESTART_BREAKER_TRIPPED`; safely poll `dispatched` remote tasks in reconciler.
6. **P1-2 Real OS Sandbox (`core/sandbox.mjs` + `sandbox.json`):** Enforce `readBoundary`, protect `.claude`/`.codex`/`.gemini`, enforce `network: deny` on review profiles, explicitly report `os_enforced` (`srt-win` / WSL `bwrap`) vs `process_only` with fail-closed enforcement on strict profiles.
7. **P1-3 Host & Repo Hygiene:** Fix `import-v7.mjs` (`task_id`/`approval_id`), remove duplicate Codex MCP & stale `--profile micro`, unify Gemini CLI extension onto `collab-hub-release.mjs`, update AGY plugin & remove `.bak.*` junk, archive `D:\Apps\OpenMausBot`, prune old `.collabhub-releases` (keeping `swarm-cortex-20261206` & `v10-1-universal-20261207`), export remaining 3 research transcripts.
