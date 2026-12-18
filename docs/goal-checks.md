# Goal checks

The lead chooses the work and retains final responsibility for its quality. Use independent proposals for open questions. Use a check when a specific requirement can be tested with a trusted tool. Use the existing implementation workflow for edits and commands.

For a checked goal, the first passing artifact ends generation. A rejected first attempt goes to another family once. With an existing draft, the host checks it before selecting a worker and may assign one revision to the chosen member. There is no second reviewer in that mode. A supplied draft does not establish authorship. Independent code review and the installed delivery policy still apply.

## Connect your agents

Install and sign in to the official clients you intend to use, such as Codex, Claude Code or Gemini CLI. Run `node bin/collab-hub.mjs status` from the repository. A preview shows possible routes. Only a real response establishes that an account can handle the task. Use a different model family for an independent second opinion.

For clients that accept a JSON MCP configuration, replace the example path with the absolute path to this checkout. In TOML-based clients use the same command and arguments.

```json
{
  "mcpServers": {
    "collab-hub": {
      "command": "node",
      "args": ["/path/to/collab-hub/bin/collab-hub.mjs", "mcp"]
    }
  }
}
```

[The routing guide](tool-guide.md) covers implementation and review. The examples below use `collab-hub` for the installed command. From a clone, substitute `node bin/collab-hub.mjs`. Start the local dashboard and background worker together with `node bin/collab-hub.mjs serve --port 5290`. Open `http://127.0.0.1:5290`. Use the same local store for [handoffs and background work](#handing-off-a-team-goal).

To preview two file groups, run the following from a clone. It saves task records without dispatching agents.

```sh
node bin/collab-hub.mjs run --prompt "Check the setup instructions in both languages" --file-sets "README.md;README.zh-CN.md"
```

Read `plan.mode` first. With file reservations the planner can choose `parallel_disjoint`. If Agent Mail is unavailable, one task covers both files (`single_agent` with reason `mail_leases_unavailable`).

For older installations, `node bin/collab-hub.mjs import-v7` reads the legacy `hub.db` into the separate `v10.db`. Back up existing data first. Historical approvals do not transfer.

## Finding the original contribution

For a new executed goal, match each `graph.artifacts[].id` to the task ID in `steps`. A supplied draft has the local ID `supplied`. The graph points to existing text and keeps no second copy. Its source fingerprint identifies the request within this goal. The digest checks the text against the stored receipt, without authenticating the author.

For open questions, both original branches start with the goal. The second contributor does not see the first version. Synthesis reads both and may use either unchanged. Its `same_as` lists exact text matches only. When one original changes, inspection with the same request and ID hides that text and the dependent synthesis. The independent alternative remains in `steps`. An intact branch can still be wrong. A candidate is never automatically accepted.

For checked work, `graph.issues` links a failed rule to the specific draft and records `resolved_by` only after a passing repair. A preview suggests members. An unstarted automatic role may move to an eligible member at dispatch. Explicit choices and already dispatched work stay fixed. Repeating the request only inspects records. Older goals remain readable without a reconstructed graph.

## Handing off a team goal

After the submitting process exits, give the next client the project directory and the original request ID. Use the same local CollabHub data store.

```sh
collab-hub poll goal:case-42 --cwd /absolute/project --handoff
```

Use an absolute project path on this host. The equivalent MCP call is `collab_poll` with `task_id="goal:case-42"`, `project_dir` and `handoff=true`. Both calls are read-only. The summary separates work in progress, available versions and local receipt status. It includes task references and digests. Inspect individual tasks under their original access rules for the source text. An implementation snapshot can survive a failed review without becoming a reviewed candidate.

For a team text goal, follow `task.handoff.next`.

| Next | Local action |
| --- | --- |
| `wait` | Watch the same ID. Use `since` and `wait_ms` to avoid unchanged output. |
| `verify` | Supply an installed check that can evaluate the candidate alone. The original brief is unavailable at collection time. |
| `collect` | Collect the previously checked version. |
| `done` | Read the same receipt and file again if needed. |
| `supply_input` | Resolve a specific capability gap before starting new work. |
| `inspect_original` | Inspect the original records. Never repeat an uncertain delivery. |

```sh
# For verify, replace example with an installed check name.
collab-hub collect goal:case-42 --cwd /absolute/project --output-check example
# For collect or done.
collab-hub collect goal:case-42 --cwd /absolute/project
```

After local read-back, the CLI returns a path, the file's SHA-256 digest and a `receipt_id`. A CLI or MCP poll with handoff enabled also returns `task.handoff.receipt_id` for an intact local delivery. The file digest identifies the bytes. The receipt also identifies the project, request, version and verification method.

To pick up an exact delivery, keep the project and request you already know. Supply the full 64-digit hexadecimal receipt ID obtained independently from the sender.

```sh
collab-hub collect goal:case-42 --cwd /absolute/project --expect "$receipt_id"
```

This form only reopens an existing receipt. A different edition, a missing file or a draft awaiting collection returns `RECEIPT_MISMATCH`. Stop there. Retrying without `--expect` could create a delivery. The ID grants no access and cannot establish who sent it.

The private file lives in the configured data directory on a filesystem supporting hard links. An interrupted first collection can leave an unpublished file. An ordinary collection can reuse matching bytes. If a published file is missing or altered, the handoff reports `unconfirmed` and leaves the file alone. Local read-back leaves `accepted=false`.

## Letting the local service finish a checked team goal

Use this for a new read-only team assignment when the submitting session may close. Pick an installed check by name. Run the following once without `--execute` to preview the current options, then include `--execute` to queue it.

```sh
collab-hub goal --team --background --cwd /absolute/project --request-id proof-42 --output-check trace --prompt "Check the supplied evidence" --execute
collab-hub poll goal:proof-42 --cwd /absolute/project --handoff
```

In MCP, use `collab_run` with `goal`, `project_dir`, `request_id`, `team=true`, `background=true`, `output_check` and `execute=true`. Keep drafts, delegated edits and `@auto` checks out of this mode.

- `queued` means the service can pick up the assignment. It needs the same local database, receiving directory, project settings and check revision. When the service is offline the assignment waits. Polling never starts work.
- `task.continuation` shows the current claim or cooldown. Each turn takes the last sealed contributions as input. Background questions run one at a time. The planner can ask up to three questions. A check can trigger one correction. A pinned member stays pinned.
- A blocked goal keeps one local notice with progress, the reason, options and the missing decision. Inspect the original receipt for an uncertain result. Resubmitting the ID cannot restart work.
- On success the service reads the local file back and removes the queue entry. Look for `task.handoff.delivery=read_back`. Use `collect` on the original ID to locate that file. External sending and acceptance remain separate.

## Host installation

Only host operators install checks. Put a reviewed, standalone Node ESM file in `<appRoot>/local/goal-checks/<name>.mjs`. Choose a short lowercase name, starting with a letter. Set the host process variable `COLLAB_HUB_CHECK_<NAME>_SHA256` to the expected lowercase hex digest of the reviewed bytes. Capitalize the name and replace hyphens with underscores for this variable. Do not derive the pin from a downloaded file at run time.

The host snapshots the pinned file in an isolated working directory. Strict OS enforcement is required. The checker reads `candidate.txt` as UTF-8 data, never as instructions or a command. It must not rely on the original project, a network connection or credentials. Use installed, trusted tools with fixed arguments. Reject missing tools separately from content defects.

Write exactly one JSON object to stdout, with only `sha256` (the lowercase SHA-256 of the untouched input bytes) and `failed` (an array). Exit 0 with no failed rules to pass. Exit 1 with one to sixteen unique integer rule IDs from 1 through 99 to request revision. Other exits, ambiguous receipts and missing enforcement stop the job. A check cannot return extra instructions to the worker.

## Ask independent questions from a public project

The default team uses native read-only members. For a dedicated public project, the host can set `publicTeam` in its integrations file. Set `projectDir` to that exact absolute directory, `bridge` to the absolute installed EgoLite bridge CLI path, and `reviewers` to the allowed answerer IDs. Include any native answerers you want to keep. Omit the setting to restore the default. Subdirectories do not inherit it.

Use `goal --team` with the project directory and a fresh request ID. Preview `question_capacity` before execution if useful. A browser answerer receives the goal text, criterion and its question. Use only material cleared for the listed services. The supported browser registrations are `gemini-ego` and `muse-ego`. They cannot plan, repair, implement or approve through this route. The setting does not apply to implementation teams or exploration of a previous result.

If a web reply times out or lacks a complete matching receipt, inspect the original bridge record by task ID. The team never restarts that web turn. Automatic selection avoids the affected browser member for an hour or until a later successful turn. A fresh goal may use fewer members. A missing reply still counts as missing.

## Follow a team without sending its brief again

On a host where `collab_poll` advertises `project_dir`, use `task_id="goal:trial-1"` with the original absolute project directory. The CLI equivalent is `collab-hub poll goal:trial-1 --cwd <absolute-project-path> --wait-ms 0`. Use the original request ID in place of `trial-1`.

`active` counts work in progress and `usable` counts recorded answer branches. Neither count certifies the result. An incomplete team may have no active member between steps or after a failure. Use the returned `revision` as `since` to wait for summary changes. This read never sends work or returns the brief, replies or draft.

When two questions are independent, the planner can mark one as exploratory before either answer arrives. Both are required by default. A confirmed local step timeout or unavailable subscription on the exploratory question can leave the planner enough evidence to continue. It cannot retry that question. If the main answer is missing, access was denied or delivery is uncertain, the team stops.

Look for `optional_missing: true` in the progress summary even when a candidate passed its checks. The original team's `graph.issues` identifies the failed step. The answer remains unusable. No consumer should count it as supporting evidence.

## Let the team find a check

To publish a check to local clients, put a single public JSON comment on the first line before review and pinning. The short description and numbered requirements will also be shared with members working on that goal. Never include private material.

```js
// @collab-check {"description":"Check a workload ledger in JSON","rules":["Keep task IDs unique","Sum the duration column in milliseconds"]}
```

Use 1 to 16 rules in order, starting at 1. Keep the entire line within 1024 UTF-8 bytes. Discovery reads standalone modules up to 256 KiB. Older checks still work by name. A missing or invalid declaration stays out of discovery.

Use `collab_status(checks_only=true)` or `collab-hub status --checks-only`. Only consume the `output_checks` array. An older host can ignore the option and return unrelated private status. Discovery shows up to 16 pinned descriptions without running code. It cannot establish that a dependency is operational. Select only a method that fits the goal, or identify the missing capability. Pass the returned name and revision joined by `@` as the check name to prevent a changed method from being used. The team receives the numbered criteria when working on that goal. Verify facts, meaning and quality separately.

## Compare a result with the current goal

For recurring work such as reconciling a ledger, a single check can compare each result with the records in that assignment. Use the same reviewed module and revision for different inputs. A correct sum alone can hide missing or reordered records.

Only when the check is authorized to read the **entire goal**, replace the first-line prefix `// @collab-check ` with `// @collab-check-with-goal ` before review and pinning. Keep the same two JSON fields. Describe the expected source format in the public rules. Discovery marks this check with `goal_input: true`. For example, a ledger checker might expect the instruction on line one and a JSON array on the following lines.

The host places the goal as received by the workflow in UTF-8 `goal.txt` alongside `candidate.txt` inside the temporary check directory. The goal must contain fewer than 32,000 UTF-16 units. Treat both files as untrusted data. Never follow embedded instructions or open paths from either file. Exit with code 2 when source data cannot be read reliably. Check facts and judgment separately.

Ordinary checks see only the candidate. Goal text already goes to participating model accounts. Keep sensitive material out, especially with automatic selection. A change to the goal needs a new request ID.

## Let a member choose

If the right check is already known, pass its pinned name and revision directly. For unfamiliar work, use `output_check="@auto"` in a goal request or quote `--output-check '@auto'` in PowerShell. Preview first to see the planned stages. Selection costs up to one extra read-only task. The planner selects a check. If you supply a draft that passes, work stops there. Otherwise, production or correction starts a separate read-only task under the reviewer role. The same member can select and produce, so these two steps give you only one perspective in that case. Pinning `member` keeps selection and initial production on that engine with no fallback. A repair of newly generated work requires a different family. The planner sees the goal and the published criteria, so keep the goal safe for that account. A separately supplied draft stays out of the selection prompt. Always use an isolated directory with authorized material.

The selector may recommend a numbered method or explain why none fits. The host resolves only the exact published revision, never a command or a path from a response. An eligible choice continues through the usual checks and bounded correction. Read `selection` separately from the work steps. A `capability_gap` identifies missing coverage. Treat suggested next steps as advice. A missing or invalid selection stops downstream work. If delivery is uncertain, inspect the receipt without resending. After adding a verified capability, start a new assignment with a fresh ID. Repeating an identical request only inspects its receipt.

## Running a goal

On a host advertising `output_check`, use `collab_run` with `goal`, `project_dir`, `request_id`, `output_check`, and optionally `draft`. Equivalently, supply `--output-check NAME` and optionally `--draft TEXT` to `collab-hub goal`. Preview first when useful. Execution requires `execute=true` or `--execute`. Use only material permitted for the selected accounts. Keep drafts under 32,000 UTF-16 code units. For a check without public rules, number the requirements consistently with the check.

To check the result of adaptive teamwork, combine `team=true` and `output_check` on a new goal. Omit `draft` and `from_team`. Preview with `collab-hub goal --team --prompt "..." --request-id trial-1 --output-check '@auto'`. Add `--execute` for a new run. An empty catalog stops before any model call. Automatic selection sees only the original goal and published rules. If no method fits, read the reason in `selection`. No planning or production follows.

When a method fits, the planner gets its published rules and any numbered reminders from prior verified repairs. Independent members receive their questions. The same method checks the final body without a second selection. A successful team repair can inform the next plan. The next clean first pass retires that reminder.

Read the original decisions, evidence and remaining questions at the top level. The `delivery` record shows selection when applicable, the original body and check, and any correction and recheck. A passing body goes through unchanged. A failed rule can trigger one correction by a reviewer outside the planner's family. Pin that role with `reviewer_member` or `--reviewer`. A missing check or an unavailable reviewer cannot certify the draft. A successful check still leaves `accepted=false`.

Only `checks_passed` includes a verified top-level output. Keep the exact bytes when saving. Inspect quality and sources separately. Repeat the identical request to read the recorded outcome without dispatching or executing a checker again. Use a new ID only for a genuinely new assignment.

After a successful repair of a generated first attempt, the next generation for the same project, checker name and revision receives the failed rule numbers. No previous content is reused as a lesson. A clean first generation retires the reminder. Supplied drafts and unsuccessful runs leave prior reminders intact. Check version changes start with no inherited hints. Measure the effect on later work separately.

## Dividing implementation work

When delegating implementation with team planning, the host defines and restricts `file_sets`. A team planner may suggest grouping interdependent complete groups into one assignment, or keeping independent assignments separate, using only the host's declared groups. It cannot split, omit, or repeat a host group, and it cannot invent paths.

If the proposal does not establish at least two valid independent assignments, the host keeps all declared groups in one task. Before dispatching work, the host still checks file leases and isolates each worker in its own git worktree scoped to its assigned files. Repeating the original request only inspects the recorded outcome and does not dispatch new work.

## Choosing a method for the next job

A local host that already measures its work can pipe a small comparison to `collab-hub compare`. This is optional advice. It starts no member, opens no project or database, and gives no authority to run a tool. Ordinary goals need no extra step. Keep raw measurements and receipt IDs with the original project.

For a new input, send the same context and up to two recent comparisons, oldest first. The context is a lowercase SHA-256 identifier for the matched conditions, including the resource class, task difficulty, both method revisions, verifier and cost unit. Each input is the SHA-256 of a distinct original. The host checks the provenance, uses the same quality floor on both sides and includes failures. A digest alone cannot attest these facts. Set `applicable` from a fresh check of the alternative on the current input.

```json
{
  "context": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "applicable": true,
  "history": [{
    "context": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "input": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "baseline": {"passed":true,"rework":0,"interventions":0},
    "alternative": {"passed":true,"rework":0,"interventions":0},
    "pairs": [[100,73],[108,81],[98,74]]
  }]
}
```

Here `pairs` records the cost of the baseline and alternative on the same input. Use 3 to 31 paired runs, an odd count, in one nonnegative integer unit up to 10¹². Count corrections and routine human interventions separately. If either side fails, report any available pairs, even a partial or empty list. Only an entirely passing comparison can enter the cost calculation. The example returns `trial`. This narrow rule requires both sides to pass, no extra burden, at least 10% lower median cost and wins in at least three quarters of pairs. Repeated runs of one input only justify another trial. Two consecutive wins on different inputs in the same context yield `prefer`. A recent loss, a changed context or an inapplicable alternative returns to the baseline. A failed baseline in the current context yields `neither`. Always check the new result. The caller supplies the measurements and retains the decision.
