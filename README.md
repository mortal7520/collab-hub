# CollabHub v10 — Ultra-Lean Thin Shell (`< 5,000 LOC`)

CollabHub v10 replaces the legacy 53,000-line monolith (`legacy/v7-monolith` tag) with an auditable, zero-runtime-dependency **thin shell (`< 5,000 LOC`)** that delegates real work to maintained MIT / Apache-2.0 open-source tools instead of reimplementing them.

## Wired Open-Source Stack (`tools.json`)
- **Isolation & Semantic Merge**: `git worktree` + [Ataraxy-Labs/weave](https://github.com/Ataraxy-Labs/weave) (`MIT OR Apache-2.0`, configured as Git merge driver with standard 3-way fallback) + optional [jj-vcs/jj](https://github.com/jj-vcs/jj) (`Apache-2.0`, `jj op undo`).
- **Semantic Diff & Code Hygiene**: [Ataraxy-Labs/sem](https://github.com/Ataraxy-Labs/sem) (`Apache-2.0`) + [fallow-rs/fallow](https://github.com/fallow-rs/fallow) (`MIT`) + [ast-grep](https://github.com/ast-grep/ast-grep) (`MIT`).
- **Mailboxes & File Leases**: [mcp_agent_mail_rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) (`:5291`).
- **API-Key / Local Model Failover**: [yetone/magpie](https://github.com/yetone/magpie) (`MIT`) — strictly refuses consumer OAuth tokens; official CLIs (`codex`, `claude`, `agy`) run via native process supervision only.
- **Optional Read-Only Context Compression**: [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman) (`Apache-2.0`) — read-only code diffs only, never instructions or safety gates.

## 6 Engineering Invariants
1. **Code-Level Tier-2 Approval Gates** (`core/gates.mjs`): `merge_worktree`, `delete_dirty_worktree`, `delete_branch`, and `external_send` fail closed across CLI, HTTP, and MCP unless backed by a payload-hashed human approval.
2. **Single-Agent Default** (`core/runtime.mjs`): Defaults to 1 engine; parallelizes only when strictly disjoint `file_sets` and advisory leases are present.
3. **Hard 2-Round CI Cap**: Stops automatically in `needs_human` before round 3.
4. **Independent Cross-Family Blind Review** (`adapters/review.mjs`): Passes `(spec, git diff, sem diff)` with zero author transcript and rejects same-family reviewers.
5. **Durable Checkpoints & 15s Reconciler**: SQLite `steps` replay (`v10.db`, 7 tables), 4-timeout process runner (`core/proc.mjs`), and `pid + start_time` orphan detection.
6. **Zero OAuth Proxying**: Startup guard blocks Magpie if any consumer OAuth token pattern appears in its config.

## Quick Start
```bash
node scripts/check-budget.mjs        # Enforce <5,000 prod LOC, <=400/file, 0 npm deps
node bin/collab-hub.mjs tools --verify
node bin/collab-hub.mjs serve --port 5290
npm test
```
