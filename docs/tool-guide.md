# CollabHub Tool & Multi-Agent Routing Guide

CollabHub is a modular, local-first orchestration control plane wiring real MIT/Apache-2.0 open-source tools across local and cloud coding agents without overlapping native capabilities.

## Division of Labor (Zero Overlap)

1. **Isolated persistent bots & OS sandbox (`Codync` + `sandbox-runtime` / WSL `bwrap`)**: Use Codync for long-lived named bots, `@name` group chats, and encrypted mobile/ChatGPT/Dots remote sessions; verify OS isolation with `collab-hub sandbox-check`.
2. **Pre-execution command & secret guard (`cc-safety-net`)**: Intercepts destructive shell commands (`git reset --hard`, force push) and secret reads before execution across Antigravity, Claude Code, Codex, Gemini CLI, and WSL DSH.
3. **Read-only multi-vendor debate (`deliberation`)**: Use `/consensus` or `/ask-all` when you want an architecture second opinion across model vendors (official CLI/API keys only).
4. **Lightweight Claude ↔ Codex checks (`openai/codex-plugin-cc`)**: Inside Claude Code, use `/codex:review`, `/codex:adversarial-review`, or `/codex:rescue` for quick single-turn Codex checks.
5. **Durable execution, worktree isolation, blind review & safe merge (`CollabHub`)**: Use the 6 CollabHub MCP tools (`collab_status`, `collab_run`, `collab_poll`, `collab_steer`, `collab_approve`, `collab_review`) whenever you:
   - Delegate work to another local or cloud engine (`codex`, `claude`, `gemini`, `dsh`, `codync`, `agy`, `codex-cloud`, `jules`, `muse`, `dots`, `magpie`) with pinned-family safety (explicit `member` never silently swaps families on 429).
   - Run single or parallel disjoint `file_sets` edits (automatically creates isolated `git worktree` branches, acquires/releases `mcp-agent-mail` leases, and runs `verify_cmd` up to `MAX_CI_ROUNDS = 2`).
   - Run one-shot `collab-hub delegate`, multi-engine `collab-hub race`, or configure repo `weave` merge via `collab-hub git-setup --repo <dir>`.
   - Run cross-family blind code review (`collab_review` with `working_tree=true` for uncommitted edits, or bound to `task_id` for tracked worktree branches).
   - Preview/merge branches via `weave` semantic merge with Tier-2 human approval (paired Web UI + Windows Hello; agents never self-approve).

## Core Safety Rules

- Single-agent execution is the default; parallelize only with disjoint `file_sets`.
- Hard cap `MAX_CI_ROUNDS = 2` (round 3 stops in `needs_human`).
- Remote cloud tasks (`dsh`, `muse`, `codex-cloud`, `jules`, `dots`) persist `external_id` checkpoints; resume via `collab_run(resume_task_id=...)` without re-sending or tripping restart breakers.
- Outbound external writes (including GitHub bus handoffs for OpenAI Dots) and destructive worktree/branch merges require explicit Tier-2 human approval.
- Kill switches: `COLLAB_HUB_AUTO_ROUTE=0` disables prompt routing; `COLLAB_HUB_STOP_GATE=remind|block|off` configures end-of-turn review reminders; `COLLAB_HUB_DISABLE_TOOLS=<name>` detaches any OSS slot cleanly.

## AGY Native Implement Preflight & Safe `verify_cmd`

- **File edits vs `local_command`**: Pinned `agy` with explicit `intent="implement"` runs AGY native implement (`--mode accept-edits`), which supports local file edits (`coding`, `local_fs`) only and does not guarantee `local_command` execution (even if stale agent metadata advertises `local_command`). Permissions are never inferred from prompt text.
- **Explicit capability declaration (CLI & MCP)**: When a task requires shell or local tool execution, declare `local_command` explicitly—CLI `--caps local_command` or MCP `collab_run` `required_capabilities: ["local_command"]`. Combining `local_command` with pinned `member="agy"` fails pre-dispatch with `ENGINE_UNAVAILABLE` (zero tasks or processes launched); either remove `local_command` when AGY only edits files, or route to a command-capable engine (`codex`, `claude`, `gemini`, `dsh`, or `member="auto"`).
- **External CLI / `gflow` workflow**: Use AGY (`intent="implement"`) to edit and prepare manifests, prompts, configs, and assets; execute production `gflow` or other CLI invocations in a separately authorized host step after verifying tool availability (for example via `collab_status(verify_tools=true)`, `collab-hub doctor`, or host binary checks).
- **No auto-retry on permission denied**: `AGY_PERMISSION_DENIED` is never auto-retried and never escalates sandbox, ACP, or approval settings; split file preparation from host command execution instead.
- **Safe `verify_cmd` examples**: `verify_cmd` strings are validated shell-free and reject `|`, `&`, `;`, `<`, `>`, backticks, `$`, and newlines—including `<`/`>` inside quoted Python `-c` expressions such as `>=` (which fails with `UNSAFE_VERIFY_CMD` without echoing raw command text). Use `operator.ge` without `;` or move checks into a script:
  - `python -c "assert __import__('operator').ge(2, 1)"`
  - `python check.py`
