# CollabHub v10.1.0 — WSL DSH Integration

DSH connects bidirectionally to CollabHub via `dsh-baton` (Windows -> WSL) and the `collab-hub` CLI (WSL -> Windows).

## Quick Verification
- Check fleet & OSS slots: `node <path-to-collab-hub>/bin/collab-hub.mjs doctor`
- Run ad-hoc cross-family blind review: `node <path-to-collab-hub>/bin/collab-hub.mjs review --working --author <claude|codex|gemini|agy>` *(DSH is multi-vendor, so specify the single-vendor model family that authored the diff)*
- Pre-execution shell & secret guard: `npx -y cc-safety-net@latest doctor` (supports `deepseek-harness`).

# CollabHub Tool & Multi-Agent Routing Guide

CollabHub is a thin, local-first orchestration control plane wiring real MIT/Apache-2.0 open-source tools across local and cloud coding agents without overlapping native capabilities.

## Division of Labor (Zero Overlap)

1. **Pre-execution command & secret guard (`cc-safety-net`)**: Intercepts destructive shell commands (`git reset --hard`, force push) and secret reads before execution across Antigravity, Claude Code, Codex, Gemini CLI, and WSL DSH.
2. **Read-only multi-vendor debate (`deliberation`)**: Use `/consensus` or `/ask-all` when you want an architecture second opinion across model vendors (official CLI/API keys only).
3. **Lightweight Claude ↔ Codex checks (`openai/codex-plugin-cc`)**: Inside Claude Code, use `/codex:review`, `/codex:adversarial-review`, or `/codex:rescue` for quick single-turn Codex checks.
4. **Durable execution, isolation, blind code review & safe merge (`CollabHub`)**: Use the 6 CollabHub MCP tools (`collab_status`, `collab_run`, `collab_poll`, `collab_steer`, `collab_approve`, `collab_review`) whenever you:
   - Delegate work to another local or cloud engine (`codex`, `claude`, `gemini`, `dsh`, `agy`, `codex-cloud`, `jules`, `muse`, `dots`, `magpie`).
   - Run parallel edits on strictly disjoint `file_sets` (backed by `git worktree` + `mcp-agent-mail` file leases).
   - Run cross-family blind code review (`collab_review` with `working_tree=true` for uncommitted edits, or bound to `task_id` for tracked worktree branches).
   - Preview/merge branches via `weave` semantic merge with Tier-2 human approval (paired Web UI + Windows Hello; agents never self-approve).

## Core Safety Rules

- Single-agent execution is the default; parallelize only with disjoint `file_sets`.
- Hard cap `MAX_CI_ROUNDS = 2` (round 3 stops in `needs_human`).
- Remote cloud tasks (`dsh`, `muse`, `codex-cloud`, `jules`, `dots`) persist `external_id` checkpoints; resume via `collab_run(resume_task_id=...)` instead of resending uncertain requests.
- Outbound external writes (including GitHub bus handoffs for OpenAI Dots) and destructive worktree/branch merges require explicit Tier-2 human approval.
- Kill switches: `COLLAB_HUB_AUTO_ROUTE=0` disables prompt routing; `COLLAB_HUB_STOP_GATE=remind|block|off` configures end-of-turn review reminders; `COLLAB_HUB_DISABLE_TOOLS=<name>` detaches any OSS slot cleanly.
