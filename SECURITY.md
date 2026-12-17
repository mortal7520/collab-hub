# Security Policy

## Supported Versions

Only the current v10 thin-shell line on `main` receives security fixes. Legacy tag `legacy/v7-monolith` is archived for rollback only and is no longer maintained.

## Security Model & Threat Boundaries

CollabHub v10 runs strictly on loopback (`127.0.0.1` / `localhost` / `[::1]`) and assumes local coding agents may run under the same OS user account. Its controls are designed around that reality:

1. **Loopback & Browser CSRF Defense (`surface/http.mjs`)**:
   - Every HTTP request validates exact-port `Host` (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) to block DNS rebinding.
   - Every `POST` request (including `/mcp`) requires `Content-Type: application/json` (`415` otherwise), blocking cross-origin `text/plain` simple requests.
   - `/api/gate`, and `/api/review` strictly require exact-port `Origin`, `Sec-Fetch-Site: same-origin`, and `X-CollabHub-CSRF: 1`.
2. **Installed local delivery** (`core/gates.mjs`)
   - A dedicated local program acts with the operating system, repository and service account rights it already has. It must independently constrain the requested action and destination, verify the exact resource state and run only on explicit instructions covering that scope. A payload digest detects drift. It cannot establish intent.
   - A managed installation binds its database, release path, OS user, Node executable, direct entry file, action and dependency hashes in `local/delivery-hosts.json` under the application root. Provision this at install time outside the checkout. Keep code, configuration, native tools, manifests and audit storage inaccessible to untrusted writers. Never register the generic CLI, an HTTP server, MCP, a shell or an agent runner. No program is enrolled by default.
   - The host is the trust boundary. This cannot isolate arbitrary code running with the same account's full privileges. Use separate OS principals or sandbox access controls for untrusted programs. Never treat loopback, a task message, an actor string, an environment variable, a digest or an old ID as proof of authority.
   - Only merge, production change and external delivery are eligible. Use an audited, narrow adapter. Verify the target, base, final candidate and account before calling `localDelivery` with `validateOnly: true`. Recheck before reserving with the same digest. A reservation is atomic with its audit entry and is never transferable. A pre-execution withdrawal (`revoke: true`) closes that exact operation. Consumption records an attempt. Confirm the actual effect independently. On interruption inspect the original receipt. Never retry an uncertain send.
   - The previous installation controls upgrades until the supported switch has completed. Its existing records are historical only after migration. Browser and agent interfaces cannot create an operator or mint a grant. Unavailable authority ends the action with `DELIVERY_NOT_AUTHORIZED` or `UNTRUSTED_OPERATOR`. Native service denials still apply.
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
