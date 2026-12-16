# CollabHub v11.1.0 — WSL DSH Integration

DSH connects bidirectionally to CollabHub via `dsh-baton` (Windows -> WSL) and the `collab-hub` CLI (WSL -> Windows).

## Quick Verification
- Check fleet & OSS slots: `node <path-to-collab-hub>/bin/collab-hub.mjs doctor`
- Run ad-hoc cross-family blind review: `node <path-to-collab-hub>/bin/collab-hub.mjs review --working --author <claude|codex|gemini|agy>` *(DSH is multi-vendor, so specify the single-vendor model family that authored the diff)*
- Pre-execution shell & secret guard: `npx -y cc-safety-net@latest doctor` (supports `deepseek-harness`).

# CollabHub Tool & Multi-Agent Routing Guide

The lead owns planning, handoffs, correction and delivery. Leave direction, taste and consequential decisions to the person.

## Start from the goal

When advertised by the host, use `collab_run(goal=TEXT, project_dir=DIR, request_id=ID, execute=true)` for read-only collaboration. Supply no prompt or implementation options in this mode.

If a professional tool can check the work, specify its host-pinned name in `output_check` (CLI `--output-check`) and explain its numbered checks to contributors. Supply existing text in `draft` (CLI `--draft`) to check it before spending a model call. A failed draft gets one correction by the chosen member. Without a draft, only failed work goes to another family. A passing check is evidence, never personal approval. Reuse prior corrections only for the same project and check revision.

1. Define a usable deliverable and a real acceptance check. Reuse proven industry tools and verified lessons. Keep simple work local. Choose specialists by capability, recent results, cost and available capacity.
2. For decisions or writing, preview `collab-hub goal --cwd DIR --request-id ID --prompt TEXT`. Add `--execute` for two independent read-only contributions from distinct families and a synthesis by the first member. Use a dedicated directory and material allowed for both accounts. Pin via `--member` and `--reviewer` if needed. The lead generates the ID. Repeating the same request only inspects it.
3. Verify the candidate against sources and audience needs. Use run or delegate for actual actions and files. Validate the result, keep code review separate, and inspect uncertain receipts without resending. Deliver the work and explain which challenges changed it. Preserve evidence for the next comparable case.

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

## AGY native editing and local commands

- Pin `member="agy"` with `intent="implement"` for native file edits (`coding,local_fs`) within the sandbox. ACP remains plan-only. A prompt cannot grant command access.
- If a local tool must run, explicitly require `local_command` via CLI `--caps coding,local_fs,local_command` or MCP `required_capabilities: ["coding","local_fs","local_command"]`. Pinned AGY rejects this before dispatch with `ENGINE_UNAVAILABLE`, even if cached metadata claims support. Do not switch members or retry a permission denial automatically.
- For gflow, assign only manifest and asset preparation to AGY. Verify the executable, inputs and permissions on the intended host before a separately authorized production step. Stop on `AGY_PERMISSION_DENIED`. Never use CI to run production commands.
- The shell-free `verify_cmd` string guard rejects pipes, chaining, redirects and even quoted `>=`. Prefer `python check.py` with the comparison in a trusted script. For an inline comparison use `python -c "assert __import__('operator').ge(4, 3)"` without a semicolon.
