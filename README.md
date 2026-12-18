<picture><source media="(prefers-color-scheme: dark)" srcset="assets/masthead-dark.svg"><img src="assets/masthead-light.svg" alt="CollabHub"></picture>

<p align="center"><strong>The best idea is often one nobody brought to the table.</strong><br>An open-source system for coordinating AI agents, starting with software development.</p>

<p align="center"><a href="#quick-start">Start</a> · <a href="docs/goal-checks.md#connect-your-agents">CLI / MCP</a> · <a href="https://github.com/mortal7520/collab-hub/releases/latest">Releases</a> · <a href="LICENSE">MIT</a> · <a href="README.zh-CN.md">中文</a></p>

## Why CollabHub

I like to bring an idea to a team while it’s still taking shape. Someone questions an assumption I’ve made. Someone else follows that thought a little further, and suddenly we’re working on an idea none of us would have arrived at alone.

That’s the kind of collective intelligence I want to foster with CollabHub. I envision a team of AI agents that draws on expertise across fields, organizes its own work, and makes the most of the models, computing power, and tools at hand to see a project through.

I’d be free to set the direction, shape the character of the work, and make the decisions that matter most. And whatever we take on next, we’d bring along what we learned, especially from the things we got wrong.

## What the team can do

During a handoff we asked a simple question. If two files match byte for byte, does it matter which one you open?

One agent pointed out that the files might have passed different checks. Comparing their contents would miss that. CollabHub now lets the next person [pick up the exact copy](docs/goal-checks.md#handing-off-a-team-goal), down to the project, the request and the check it passed.

- **Explore a question.** A planner can ask another agent to test an assumption, follow up on a finding or keep a promising idea for later.
- **Work on a project.** Use the agents you already have, including Codex, Claude Code and Gemini CLI. Independent changes can run in separate Git worktrees. A reviewer from another model family gets the brief and the diff, without the author's conversation.
- **Finish across sessions.** Reopen a goal by its project and request ID. With a local service and an explicit check in place, a read-only team can keep working after you close the terminal.

## Quick start

In PowerShell or Bash with Git and Node.js 22.13 or later, preview how CollabHub would approach the question above. No package install or model call is needed.

```sh
git clone https://github.com/mortal7520/collab-hub.git
cd collab-hub
node bin/collab-hub.mjs goal --team --cwd "$PWD" --request-id handoff-01 --prompt "How can we tell which copy passed a check if both files are identical?"
```

Look for `"status": "preview"`. The preview names the planner and estimates how many independent answers it can request at once. To run it, [connect your agents](docs/goal-checks.md#connect-your-agents) and add `--execute` to the last command. Use a new request ID for a new question.

After execution starts, use the same project and local database to see the work, the version available and whether it reached the local recipient.

```sh
node bin/collab-hub.mjs poll goal:handoff-01 --cwd "$PWD" --handoff
```

## Where to go next

[Work from an MCP client](docs/goal-checks.md#connect-your-agents) · [Continue in the background](docs/goal-checks.md#letting-the-local-service-finish-a-checked-team-goal) · [Split a code change](docs/goal-checks.md#dividing-implementation-work) · [Read the architecture (中文)](docs/ARCHITECTURE.md)

[Contribute](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
