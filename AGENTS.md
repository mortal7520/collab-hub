# CollabHub v10 — Thin Shell Index

CollabHub v10 is a zero-runtime-dependency (< 5,000 LOC) orchestration thin shell wiring real MIT/Apache-2.0 open-source tools (`git worktree`, `weave`, `sem`, `fallow`, `ast-grep`, `mcp-agent-mail`, `magpie`, `jj`, `caveman`).

## Hard Rules
1. **Budget**: Total production LOC `<= 5,000`, every file `<= 400` LOC, `0` npm runtime deps (`npm run check:budget`).
2. **Tier-2 Gates**: `merge_worktree`, `delete_dirty_worktree`, `delete_branch`, and `external_send` MUST pass `core/gates.mjs` (`requireApproval`) across CLI, HTTP, and MCP.
3. **Single-Agent Default**: `planExecution` defaults to 1 engine; parallel fan-out requires strictly disjoint `file_sets` and available `mcp-agent-mail` leases.
4. **CI Cap**: Hard cap `MAX_CI_ROUNDS = 2`; round 3 always halts in `needs_human`.
5. **Cross-Family Blind Review**: `adapters/review.mjs` passes `(spec, git diff, sem diff)` with zero author transcript and rejects same-family reviewers.
6. **Zero OAuth Proxying**: Consumer OAuth accounts use official CLIs only; `magpie-cli` refuses to start if OAuth tokens appear in its config.

## Layout
- `tools.json` — Declarative OSS binary manifest (`collab-hub tools --verify`).
- `core/` — `config`, `db` (7 tables in `v10.db`), `import-v7`, `tools`, `proc`, `cli-drivers`, `engines`, `gates`, `runtime`, `reconcile`.
- `adapters/` — `vcs` (`git worktree` + `weave` + `jj`), `review` (`sem` + `fallow` + optional read-only `caveman`).
- `surface/` — `mcp` (6 tools), `http` (10 routes), `hooks` (<1.5s fail-open), `ui.html` + `ui.js` (2 views).
- `test/` — Behavioral, crash-recovery, gate-matrix, and real-OSS-binary tests (`npm test`).
