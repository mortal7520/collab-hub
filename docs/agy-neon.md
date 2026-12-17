# AGY Native Neon High Implement Transport & Astra Review Opt-In

## Overview & Transport Separation

CollabHub keeps its fixed **11 engine IDs** (`agy` remains a single registered engine with no SQLite schema or durable migration changes) and separates AGY execution into two strict transports:

| Request | Selection | Transport | Effective Flags |
|---|---|---|---|
| `member: "auto"`, explicit `intent: "implement"` | AGY must be online. Require role `implementer`, both `coding` and `local_fs`, and no `local_command`. Normal availability checks and ranking still apply. | `drivers/agy-native.mjs` if selected | Same native flags as pinned implementation |
| `member: "agy"`, `intent: "review"` | Allowed (ACP plan-only) | `drivers/cli.mjs` (`runOfficialCliTurn`) | `--sandbox --mode plan acp --include-default-customizations=false` (replies `cancelled` to permission requests and rejects with `AGY_PERMISSION_DENIED` even if `end_turn` arrives) |
| Pinned `member: "agy"`, `intent: "implement"` | Allowed (derived `implementer` role + `coding`, `local_fs` capabilities) | `drivers/agy-native.mjs` (`runAgyNativeImplementTurn`) | `--sandbox --mode accept-edits --model gemini-4-neon-high --effort high --input-format stream-json --output-format stream-json` (+ validated `--conversation <id>` on resume; `600s` step / `660s` total / `180s` heartbeat defaults) |

- Pinning `member: "agy"` requires explicit `intent` of `"review"` or `"implement"` across CLI, MCP, HTTP and `createOrchestratedRun`. Missing or unknown intent fails with `AGY_INTENT_REQUIRED`. For `auto`, the default implementation intent does not opt AGY in. Explicit eligibility does not guarantee selection.
- Repeated offline failures, disabled status, and active rate-limit cooldowns are enforced with **no silent cross-family failover**.
- Prompts are delivered exclusively as a single newline-terminated JSON object on stdin (`{"event":"user","message":{"content":"..."}}`) — never via argv or shell.

## Upstream & Licensing Boundary

- **Upstream CLI documentation**: <https://antigravity.google/docs/cli/headless/>
- **Runtime target**: Official locally installed proprietary Antigravity CLI (`agy.exe` / `agy`) **v1.5.30**.
- **Zero redistributed binaries**: CollabHub ships no AGY executables or wrappers; it remains a zero-dependency **MIT-licensed** reusable orchestration control plane that invokes the operator's pre-installed official CLI via `shell: false`.

### Waiting for a read-only ACP response

An AGY review dispatched through the engine starts with a 180-second step and a 300-second total limit. The step timer can restart when a second distinct, nonblank message fragment arrives for the current session during its prompt. A caller-supplied step limit stays fixed. The total limit and heartbeat still apply. A stream of log messages or identical fragments never earns a renewal. Text progress is no guarantee of quality.

The driver ignores load history, other sessions and late fragments. Older notifications without a session identifier can contribute text during a prompt but cannot extend a step. Success still requires a complete turn, nonempty text, a clean exit and no denial. A timeout does not authorize resending a task or changing its member.

## Sample Pinned Invocation (Avoiding Shell Actions)

Keep prompts scoped to native file read/edit operations so the sandboxed headless session does not request shell execution:

```bash
# Pinned AGY Neon High implementation run (isolated git worktree, no shell actions requested)
collab-hub run \
  --member agy \
  --intent implement \
  --role implementer \
  --caps coding,local_fs \
  --sandbox implement \
  --cwd /path/to/repo \
  --prompt "Use native file read/edit tools only (do not run shell commands): update src/foo.mjs to validate inputs and add unit tests in test/foo.test.mjs." \
  --execute
```

Equivalent MCP `collab_run` payload:

```json
{
  "member": "agy",
  "intent": "implement",
  "role": "implementer",
  "required_capabilities": ["coding", "local_fs"],
  "sandbox_profile": "implement",
  "project_dir": "/path/to/repo",
  "prompt": "Use native file read/edit tools only (do not run shell commands): update src/foo.mjs and add unit tests.",
  "execute": true
}
```

### Optional Codex Astra XHigh Blind Review (`COLLAB_HUB_ASTRA_REVIEW=1`)

For cross-family blind review via official `codex`, operators may opt in via `COLLAB_HUB_ASTRA_REVIEW=1`:

```bash
COLLAB_HUB_ASTRA_REVIEW=1 collab-hub review --repo /path/to/repo --working --author agy --reviewer codex --execute
```

- When `COLLAB_HUB_ASTRA_REVIEW=1` (or `cfg.astraReview === true` without `COLLAB_HUB_ASTRA_REVIEW=0`) and `intent === "review"`, CollabHub adds `--model gpt-6.3-astra -c model_reasoning_effort="xhigh"` to official read-only `codex exec`.
- By default, when `COLLAB_HUB_ASTRA_REVIEW=0`, or when `intent === "implement"`, Codex keeps its default arguments with no forced model. `COLLAB_HUB_ASTRA_REVIEW` is not forwarded into the isolated child environment.

## Scope & Limits

- **Fail-closed stream & ACP parsing**:
  - AGY native parses the single final `{event:"result", result:{conversation_id, status:"SUCCESS", response, denied_actions}}` frame and fails closed even on exit code `0` for invalid JSON, missing/empty/duplicate results, stream/result errors, explicit denied results (`denied_actions`, `status: "DENIED"`, `denied: true`, `PERMISSION_DENIED`), conflicting session IDs or reported models across frames, or invalid `conversation_id`.
  - AGY ACP always replies `cancelled` to `session/request_permission` and rejects with `AGY_PERMISSION_DENIED` even if `end_turn` follows. Empty or incomplete AGY ACP and Codex review turns fail closed (`EMPTY_RESPONSE` / `INCOMPLETE_TURN`).
- **Rate-limit & secret hygiene**: Detects both text and structured `429`/rate-limit `code`/`status` errors (even when the error message is generic such as `"Busy"`), preserves `retry_after_s` for cooldown recording, and redacts bearer tokens, API keys, JWTs, and key-value credentials from surfaced error messages.
- **CLI exit status & recoverable receipts**: `collab-hub run --execute` and `collab-hub resume` always emit their JSON receipt to stdout, and for **AGY tasks only** exit nonzero (`1`) when any AGY worker ends in `failed`, `needs_human`, `ci_failed`, or `cancelled` (keeping exit `0` for completed AGY tasks and retaining prior JSON/exit behavior for all other engines). On recoverable native AGY failures (such as `RATE_LIMITED` or a timeout after a valid `init`), CollabHub preserves the validated, consistent `conversation_id` on `task.session_id` without auto-resuming; after inspecting the worktree and cooldown state, operators may explicitly run `collab-hub resume <task_id>` to continue that same conversation ID.
- **No bypasses or shell shims**: Never adds bypass flags, allow rules, or `shell: true`; refuses opaque Windows `.cmd`/`.bat` shell shims.
- **Steer vs orchestrated resume**: `steer` on AGY tasks always preserves `queued_note` behavior across active, paused, invalid-profile, and cooldown states with no direct native write path; file leases, `verify_cmd`, and the 2-round CI cap belong exclusively to the explicit orchestrated `resume` path. AGY tasks lacking persisted `constraints.intent` fail closed on `resume` with `AGY_INTENT_REQUIRED` instead of inferring `"implement"`.
- **Sandbox, diff & review policy**: Respects `runProcess` deadlines (`stepMs`/`totalMs`/`heartbeatMs`), `trackKey`/`onSpawn` PID tracking, AGY resume intent/sandbox locks, and `sandboxProfile`. AGY native writes reject read-only `sandboxProfile: "review"` before spawning (`SANDBOX_PROFILE_CONFLICT`), keep `strict` refusing silent downgrade for cloud CLIs (`SANDBOX_OS_UNAVAILABLE`), and reject unknown profiles (`INVALID_SANDBOX_PROFILE`); use `implement` for cloud CLIs and `strict` for `verify_cmd`. Cross-family blind review still forbids `google`-family engines (`agy`, `gemini`, `jules`) from reviewing `agy`-authored changes.
