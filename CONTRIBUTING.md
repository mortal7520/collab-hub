# Contributing to CollabHub

CollabHub v10 stays small on purpose. Before proposing a new feature or helper, check whether a maintained MIT / Apache-2.0 CLI or upstream tool already solves it and can be wired cleanly through `tools.json`.

## Hard Engineering Gates (Enforced in CI)

Every pull request must pass all of the following:

1. **Line-count & dependency budget (`npm run check:budget`)**:
   - Total production code (`bin/`, `core/`, `adapters/`, `surface/`, `scripts/`): **`<= 5,000` LOC**
   - Any single production file: **`<= 400` LOC**
   - Runtime npm dependencies in `package.json`: **`0`**
   - Zero `shell: true`, zero personal machine paths, zero private tailnet IPs
   - Zero copyleft entries in `tools.json` (no GPL / AGPL / LGPL / SSPL / BUSL / EPL)
2. **Test suite (`npm test`)**:
   - All tests in `test/*.test.mjs` must pass on both Linux and Windows (`node >= 22.13.0`).
   - Security or state-machine changes must include a negative regression test proving the failure path fails closed.
3. **Static hygiene (`fallow`, if installed)**:
   - `fallow dead-code` -> 0 issues
   - `fallow dupes` -> 0 clone groups
4. **Core invariants (see [`AGENTS.md`](AGENTS.md))**:
   - Never expose approval decisions over MCP or non-verified CLI channels.
   - Never proxy consumer OAuth credentials through third-party gateways.
   - Keep external tool integration optional or fail-safe where binaries are absent on CI runners.

## Development Workflow

```bash
node scripts/check-budget.mjs
node --test test/*.test.mjs
node bin/collab-hub.mjs tools --verify
```

Keep commits focused and include the exact verification commands you ran in your PR description.
