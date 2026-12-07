# Security Policy

## Supported Versions

Only the current v10 thin-shell line on `main` receives security fixes. Legacy tag `legacy/v7-monolith` is archived for rollback only and is no longer maintained.

## Security Model & Threat Boundaries

CollabHub v10 runs strictly on loopback (`127.0.0.1` / `localhost` / `[::1]`) and assumes local coding agents may run under the same OS user account. Its controls are designed around that reality:

1. **Loopback & Browser CSRF Defense (`surface/http.mjs`)**:
   - Every HTTP request validates exact-port `Host` (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) to block DNS rebinding.
   - Every `POST` request (including `/mcp`) requires `Content-Type: application/json` (`415` otherwise), blocking cross-origin `text/plain` simple requests.
   - `/api/pair`, `/api/approvals`, `/api/gate`, and `/api/review` strictly require exact-port `Origin`, `Sec-Fetch-Site: same-origin`, and `X-CollabHub-CSRF: 1`.
2. **Tier-2 Human Approval Isolation (`core/gates.mjs`, `surface/http.mjs`, `bin/collab-hub.mjs`)**:
   - Tier-2 actions (`merge_worktree`, `delete_dirty_worktree`, `delete_branch`, `external_send`) fail closed across MCP, HTTP, and CLI without a payload-hashed approval consumed atomically alongside the SHA-256 hash-chained audit row.
   - MCP `collab_approve` blocks `decide` (`MCP_SELF_APPROVAL_FORBIDDEN`). CLI approval decisions are removed (`CLI_APPROVAL_REMOVED`) so PTY-capable agents cannot self-approve.
   - `GET /` sets no auth cookies and writes no token files. Pairing requires either a one-time console code (printed only on interactive TTY, never to redirected log files) or OS-level Windows Hello (`UserConsentVerifier`).
   - On Windows, approval decisions require live Windows Hello physical presence verification (`UserConsentVerifier`), failing closed on any unexpected error, timeout, or non-allowlisted availability state.
   - **Same-user OS boundary note**: On non-Windows hosts without hardware/OS user-verification, any process with direct write access to `v10.db` under the same OS user can mutate local SQLite files directly. Run untrusted agents inside separate OS users, containers, or sandboxes when full OS isolation is required.
3. **Cross-Family Blind Review Integrity (`adapters/review.mjs`)**:
   - Commit authors are derived exclusively from server/git state (`task_id` matched against `tasks.branch_name^{commit}` SHA, `collab/<member>/...` branch, or unambiguous git author/trailer fields). Caller declarations cannot override server provenance.
   - `git diff` runs with `--no-ext-diff --no-textconv` so untrusted repository `.gitattributes` diff drivers cannot execute during review.
4. **No Consumer OAuth Proxying (`core/tools.mjs`, `core/engines.mjs`)**:
   - Official CLIs (`claude`, `codex`, `agy`) execute via native process supervision with `shell: false`.
   - `magpie-cli` refuses startup if consumer OAuth token fields are present in its configuration and only connects to loopback URLs.
5. **Supply-Chain & License Firewall (`tools.json`, `scripts/check-budget.mjs`)**:
   - `collab-hub tools --verify` verifies SHA-256 digests and rejects copyleft licenses (`GPL`, `AGPL`, `LGPL`, `SSPL`, `BUSL`, `EPL`).
   - `check-budget.mjs` rejects `shell: true`, personal user paths, and private tailnet IP literals across production code and tests.

## Reporting a Vulnerability

Please report security vulnerabilities via [GitHub Security Advisories](https://github.com/mortal7520/collab-hub/security/advisories/new) instead of opening a public issue. Include reproduction steps, affected file and line numbers, and impact.
