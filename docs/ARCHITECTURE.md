# CollabHub v11 Architecture (Zero-Overlap 4-Layer Control Plane)

CollabHub is a zero-dependency Node.js orchestration control plane organized into strictly separated layers with zero circular dependencies, enforced downward-only layer imports, and zero arbitrary hard LOC caps.

## 1. System-Wide Division of Labor (Zero Overlap)

| Layer | Responsibility | Authoritative Tools | Explicitly Out of Scope |
|---|---|---|---|
| **1. Isolated Bot & OS Sandbox Layer** | Persistent named bots, `@name` group chat, remote/mobile encrypted control, and OS-enforced filesystem/network isolation | `leepokai/Codync`, Windows `@anthropic-ai/sandbox-runtime` (`srt-win.exe` WFP+SID), WSL `bwrap`/`unshare` | No duplicate chatroom inside CollabHub; no fake env-var-only sandboxes |
| **2. Host Auto-Activation Layer** | Automatic hooks, safety guards, and read-only multi-vendor panels in every CLI/Desktop agent | `cc-safety-net`, `deliberation`, `openai/codex-plugin-cc`, unified `collab-hub` MCP + hooks | No duplicate MCP registrations or split dev/release versions per host |
| **3. CollabHub Control Plane** | Durable SQLite state machine, owner-PID-safe reconciler, real git worktree + mail-lease parallelism, bounded `<=2` CI loop, cross-family blind review, Tier-2 human approval gates | `core/`, `drivers/`, `adapters/`, `surface/`, `bin/` | No zero-sample Bandit black-box router; no proxy wrappers around native MCP tools |
| **4. Native Local Capability Organs** | GUI automation, logged-in browser, web search/crawl, writing/fact-lock, cloud notebooks | Direct host MCP/CLI: `CuaDriver`, `EgoLite`, `WebSearchCrawl`, `WriteHub`, `UltraToolkit`, plus bounded `muse-tools` | Never wrapped behind redundant CollabHub RPC proxies |

## 2. Repository Directory Map

```text
core/       Pure control-plane kernel (config, db, gates, proc, sandbox, tools, runtime, reconcile, workflow, import-v7)
drivers/    External engine transports (index dispatcher, cli, dsh, muse, cloud)
adapters/   Real OSS tool integrations (vcs, mail, diff, review)
surface/    Thin interfaces (mcp [6 tools], http, http-routes [10 routes], hooks, ui.html, ui.js)
bin/        CLI entrypoint (collab-hub.mjs, cli-commands.mjs, collab-hub-hud.cmd)
scripts/    Structural quality gate (check-budget.mjs) and single-source host manifest generator (sync-hosts.mjs)
```

## 3. Core Invariants (Six Hard Laws)

1. **Tier-2 Human Approvals Only:** `merge_worktree`, `delete_dirty_worktree`, `delete_branch`, and `external_send` require paired Web UI + Windows Hello consent (MCP/CLI self-approval is hard-blocked).
2. **Single-Agent Default, Real Parallelism on Disjoint `file_sets`:** Parallel execution creates isolated git worktrees and acquires/releases `mcp-agent-mail` file leases in `try/finally`.
3. **Bounded CI (`MAX_CI_ROUNDS = 2`):** Round 3 always stops in `needs_human`.
4. **Cross-Family Blind Review:** Author is derived server-side (`task_id` / branch / git metadata) and pinned members never silently fail over across model families.
5. **Owner-PID-Safe Durable Execution:** Tasks/steps stamp `owner_pid + owner_pid_start_time` so `:5290` reconciler never kills live sibling MCP/CLI children; remote `dispatched` tasks re-attach by `external_id` without tripping crash circuit breakers.
6. **Zero Consumer OAuth Proxying:** Official local CLIs and API-key-only Magpie gateway only.

## 4. Route receipts, blind review preference, memory caps, and delegate status

Official Codex CLI turns pin `gpt-6.3-astra` via `CODEX_PINNED_MODEL` on all fresh
turns and add `model_reasoning_effort="xhigh"` only for fresh `review` turns when
the [Astra review opt-in](agy-neon.md) is enabled. Resume turns (`sessionId` set)
never force `--model` or reasoning effort (`requested: { model: null, effort: null }`).
Codex responses expose `model_route` (`requested`, `observed`, `verification`) on
`steps[].output` and executed Codex blind reviews. `observed` records only
structured `turn.completed` metadata (`model`, `reasoning_effort` or
`model_reasoning_effort`); missing metadata yields `verification: "unknown"` with
no text or thread-default inference. An explicit model mismatch yields
`verification: "mismatch"` and fails closed with `MODEL_MISMATCH` without retries
or cross-engine failover. Large Codex receipts retain route metadata and session ID
with `_truncated` and a text excerpt.

For new tasks, `constraints.engine_input_version = 2` hashes the driver, resolved
Codex request (matching actual fresh vs resume argv, plus resume session ID when
present), full prompt digest, intent, round, and member. Changing the resolved
route invalidates that step's cache. A persisted output session from the same completed step does not convert it into a new resume request. Existing v1 tasks retain their original hash
scheme so upgrades never replay completed turns against a different engine or
backfill missing observations. Bound remote jobs still reattach.

**Auto blind review preference:** When `reviewerMember` is `"auto"`, blind review
prefers an available, eligible `codex` reviewer for non-`openai` authors only,
preserving explicit reviewers, cross-family separation, and standard availability
checks (cooldowns, `needs_auth`, offline streak, disabled, or non-reviewer role).

**Local parallel memory cap:** New `parallel_disjoint` plans with local workers
cap `max_concurrency` using `os.freemem()` (`< 2 GiB` -> `1`, `< 4 GiB` -> `2`,
otherwise the existing max) and expose the decision in `plan.memory_cap`. Remote-only
batches (including asynchronous DSH) preserve full capacity, lower requested caps are never raised, and existing
persisted batches, mail leases, and the 2-round CI loop remain unchanged.

**Delegate JSON compatibility:** callers that previously used `ok` to check only
worker completion must now read `implementation_completed`. `ok` requires all
workers complete *and* every requested review stage to finish (`prepared` by
default, `executed` with `--execute-review`). `review_status` may also be
`not_started`, `pending`, `failed`, or `partial` for mixed batches. Successful
review entries identify the task and the pinned base and head SHAs. `executed`
means text was returned, including a possible rejection; it is not approval.
`merge_ready` remains false: `merge_status` is `blocked` without a completed
review and `unverified` afterwards. Neither text nor a Weave preview grants
permission. Check findings and CI against the revisions before requesting the
existing separate Tier-2 merge approval.
