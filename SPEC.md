# CollabHub v8.0 Engineering Specification (`SPEC.md`)

## 1. Goal & Scope
Upgrade CollabHub from an accreted monolith into a **Zero-Dependency Micro-Kernel + 16 Detachable Capability Packs** workbench governed by a single declarative manifest (`modules.json`), strict **Spec vs Status separation**, **manifest-governed upstream licensing** (including CC-BY-4.0 for the Agent Trace specification), and five built-in engineering pillars: **Auditable (`audit-ledger`)**, **Reviewable (`review-lens`)**, **Inspectable (`doctor-dst`)**, **Upgradable (`canary-upgrader`)**, and **Optimizable (`perf-optimizer`)**.

## 2. Hard Invariants
1. **Single Declarative Manifest (`modules.json`)**: Every capability pack and external provider slot is declared once in `modules.json` with explicit input/output contracts, table ownership, `verify_cmd`, `rollback_cmd`, upstream version/license metadata, and measurable `kill_switch` thresholds.
2. **Zero-Break Detach & Hot-Swap**: Any pack or provider slot can be disabled or swapped via CLI (`collab-hub module enable|disable|swap`), out-of-repo local overrides (`<APP_ROOT>/local/module-overrides.json`), or non-mutating env vars (`COLLAB_HUB_DISABLE_MODULES`, `COLLAB_HUB_PROVIDER_OVERRIDES`) with deterministic fallback and zero false-positive red alerts in `doctor`, `self-check`, `quality`, or `npm test`.
3. **Spec vs Status Separation**: Health probes, timestamps, `observed_generation`, and K8s-style conditions (`Ready`, `Detached`, `Degraded`, `Swapped`) are written exclusively to `<DATA_DIR>/status/module-status.json` and append-only `<DATA_DIR>/status/audit-changelog.jsonl` — never mutating tracked `modules.json`.
4. **Cognitive & Boundary Guardrails**:
   - Zero cycles in the static imports reported by the source graph (`circular_count === 0`). Lazy imports have a separate runtime graph. The ephemeral dogfood check loads the dashboard, whose routes can call the MCP dogfood handler.
   - Every file under `src/kernel/` and `src/packs/` is strictly `<= 400` lines with zero direct cross-pack internal imports (`src/packs/<a>` never imports `src/packs/<b>`).
   - Zero `U+00B7` or `U+30FB` middle-dot separators; zero `GPL`/`AGPL` dependencies; zero runtime npm dependencies in root `package.json`.
   - Full backward compatibility with existing MCP profiles (`micro=6`, `core=16`, `cockpit=36`, `full=57`), HTTP routes, and SQLite base `PRAGMA user_version = 320` (with per-pack `_pack_migrations`).

## 3. Acceptance & Verification Gates
- `npm test`: 100% pass across all legacy v1–v6 suites plus `test/v7-modular-detachable-governance.test.mjs` on Windows and WSL Ubuntu-24.04.
- `node bin/collab-hub.mjs module verify`: 16/16 modules & 11/11 slots pass contract, SQL `setAuthorizer` boundary, `<= 400 LOC`, and zero-GPL checks.
- `node bin/collab-hub.mjs quality --strict --dir .`: Grade A (`0` critical/high/medium, `0` silent `catch {}`, `0` middle dots).
- `collab_graph(action="arch_health")`: `circular_count === 0`.

Repeated blast-radius and indexed architecture-health queries may reuse results while the SQLite connection observes the same data and schema versions. Each caller receives its own result. Transactions and active SQL authorization guards read the graph directly. Architecture checks with a project directory always inspect the working tree.

## 4. Interrupted SQLite restore

The manifest lists the local recovery CLI in the canary pack's optional `required_files` inventory. Archive verification checks the manifest digest and generation, declared files, and statically named local imports. Pack files come from the archive and kernel dependencies come from the installed kernel. Computed runtime filenames require a declaration when the file is mandatory.

When rollback would remove a published database that another process may have opened, automatic recovery preserves its live name, WAL and recovery journal. The caller receives an incomplete recovery result with local maintenance instructions. Running recovery requires the database path.

Stop all writers and keep them stopped throughout maintenance. From the package root, use `node src/packs/canary-upgrader/recover.mjs --db PATH --after-writers-stopped rollback` for an unchanged publication without live sidecars. On an originally empty target, `--after-writers-stopped keep_publication` accepts a healthy database whose identity matches the publication record. The operator confirms that writers have stopped. If the live files have uncertain ownership, `--export-original` can create a separate copy from identifiable originals while preserving the live files.

If the original database has a quarantined WAL, run `node src/packs/canary-upgrader/recover.mjs --db PATH --export-original`. Verify the exported database before switching to it while writers are stopped. In-place rollback requires an original that can be restored on its own. Both explicit maintenance decisions require a pending recovery journal.

## 5. JavaScript semantic merge

For TypeScript, TSX and JSX, the merger parses each branch in the file's dialect. It can combine independent literal declarations, unused type imports and unrelated component edits. It copies source slices to keep template text, JSX, comments and line endings intact. Cross-branch binding dependencies that require a type or runtime decision return a conflict. Project type checking remains the caller's responsibility.

For overlapping branch histories, the semantic merger checks eager reads during module initialization. It follows local constant aliases and nested data fields. A read of a known own data property can merge automatically when earlier operations that could change that object are independent of the other branch's edit. Function bodies remain lazy until an eager call or accessor can reach them.

A missing own property can be inherited. A factory return value, computed key conversion or getter can involve objects shared across bindings. For these cases the merger considers the earlier operations that could run user code, including changes reached through local helpers. It requests manual review when it cannot establish independence between the edits, or when their combination can read a lexical binding before initialization. Cases flagged for review return `clean: false`, a conflict reason and `merged_text: null`. The check inspects source without importing the candidate module.


## Provider sessions and independent review

### Isolated task environments

`env handoff --id UUID` takes a snapshot of a finished implementation turn while holding the source task lease. The new environment mounts this snapshot read-only and starts with an empty home and temporary directory. The task receipt records its source task ID and snapshot tree. Later changes to the implementation workspace cannot change what the reviewer sees.

A bound MCP command has a five-minute default deadline. Cancellation targets the active request in its task. If the client disconnects, the guest command stops and releases its task lease. Closing the input stream after a complete request still allows the client to read the response. Operator commands launched directly through `env run` inherit the operator's stdin.

`env create` imports one committed Git archive into private Linux storage. A task ID binds its revision, source, home, temporary files and immutable review or implementation role. Each guest command gets new mount, user, network, IPC, UTS and PID namespaces. It sees the mounted task workspace and a read-only system toolchain. A review command may write to its task home and temporary files. Its source mount is read-only. Independent task IDs can run concurrently. The original checkout changes only if an operator applies an exported patch.

On Windows the coordinator invokes the guest through WSL2. A native Claude task turn authenticates in the host and receives one stdio MCP tool bound to the assigned environment. `env ask --provider ID` selects a Claude entry from the native session registry, including its configured account profile. Its receipt records the provider, task ID, observed tool names, argument vectors and exit codes. Other desktop clients may attach that same single-environment MCP server. Each host controls the other tools and approvals it exposes. A missing guest backend causes a failed command. Regular provider sessions below continue to use the selected provider's own execution policy.

The CLI and MCP share one turn dispatcher. A request ID identifies one attempted turn. A provider session ID identifies an ongoing conversation. Repeating a request with identical inputs returns its existing receipt. Resuming requires the original project, provider, runtime and intent. A producer writes in its assigned linked Git worktree. Each live CLI turn uses its own temporary directory. The provider continues to use the operator's existing login.

Read-only review may allocate its private TEMP on a different volume from the project. Implementation and generic CLI turns keep their TEMP inside the project and need host-private staging on the same volume. Windows WSL registrations receive translated TEMP, TMP and TMPDIR. During cleanup CollabHub moves the original scratch directory outside the project, then checks the directory identity and ownership marker. It uses app data, an operator-selected `COLLAB_HUB_TURN_STAGING_ROOT`, or the host user's private CollabHub directory. Host Windows ACLs or POSIX ownership and modes protect staging. A process with unrestricted host-user permissions can access the same files as its operator.

Provider sessions and generic CLI turns register the launcher in the private scratch ledger. A provider session registers its child PID before writing its prompt. When an app's registry would sit inside a read-only review's project, its receipt lives beside the scratch in private staging outside that project. A launcher's stdout/stderr may remain open after exit. Generic turns allow a 1.5-second drain and then return `GENERIC_CLI_OUTPUT_OPEN`. A provider session reports its own deadline or protocol error. POSIX cleanup waits until the original process group disappears. Normal Windows cleanup requires launcher exit and natural closure of its output handles. A forced stream closure, coordinator crash or busy cleanup on Windows preserves the scratch evidence. A program that deliberately detaches and closes all inherited handles manages its own persistent storage. Restart and periodic sweeps consult the host's `data/cli-turn-leases` registry. An inspection receipt names the original path, the retained copy in `recovery_path` and the reason. The operator can recover that copy after checking all writers have stopped. When a concurrent replacement was moved, an exclusive directory link restores access under its original name if available. An already occupied name is preserved.

An independent review starts a fresh, read-only provider session with a stable review rubric followed by a JSON packet containing the specification, diff and verification evidence. The reviewer's output identifies a defect with its location or records its approval and checks. Capabilities come from the installed provider. A worktree and a temporary directory separate job files. OS-enforced filesystem and network restrictions depend on the provider and host.

A task environment publishes its directory only after its Git archive process exits successfully. `env attach --id UUID` verifies the task and returns a stdio MCP descriptor that pins its instance, store, and Windows WSL distribution. The CLI also pins these values when opening a native Claude turn. The guest checks the attached instance under the existing lease before starting each command, including on a connection opened before the task was removed. Reusing a UUID does not restore an old client's access. The descriptor contains the task location and command, while authentication and approval remain with the desktop client.

Persistent CLI turns optionally accept a versioned pair of user-level context sections. The caller supplies the complete stable and dynamic strings on each structured turn. A new session, a changed stable section, an intervening ordinary turn or explicit `reanchor` sends a full frame. Subsequent turns send only a replacement dynamic section, an explicit clear, or the original task. The provider receives the stable section's exact UTF-8 bytes. The context receipt records SHA-256 hashes, frame mode and byte counts when the provider completes. Normal provider response retention still applies. The execution gate sees the full text and binds the wire frame to the previous request. Resubmission needs the original context, task and request ID. Independent one-shot review has its own contract. The byte counts describe text submitted to the native provider, whose history compaction, model tokenization and cache behavior remain provider-specific.
