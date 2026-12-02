# CollabHub v6.0 Launch Kit (Show HN, X/Twitter, Reddit, GitHub Release & Distribution)

All claims below are verified against `v6.0.0` (`package.json`, `web/scripts/build.mjs`, `test/v6-core.test.mjs`, 4/4 cross-platform GitHub Actions CI, and live benchmarks on `127.0.0.1:5290`).

- **Repository**: `https://github.com/mortal7520/collab-hub`
- **Live Interactive Demo (EN)**: `https://mortal7520.github.io/collab-hub/?lang=en`
- **Live Interactive Demo (ZH)**: `https://mortal7520.github.io/collab-hub/?lang=zh`
- **Standalone SEP-1865 Cockpit**: `https://mortal7520.github.io/collab-hub/cockpit.html?lang=en`
- **Zero-Clone Instant Try**: `npx -y github:mortal7520/collab-hub dashboard`
- **Verified Visual Assets**:
  - `docs/assets/v6-hero-workbench-en.png` (Light Diff-First Workbench, EN)
  - `docs/assets/v6-hero-workbench-dark-en.png` (Dark Diff-First Workbench, EN)
  - `docs/assets/v6-hero-workbench-zh.png` (Light Diff-First Workbench, ZH)
  - `docs/assets/v6-governance-en.png` (Progressive 3-Tier AI Governance, EN)
  - `docs/assets/v6-fleet-dark.png` (3,000-Agent Canvas2D Fleet & 4-Protocol Bus, Dark)
  - `docs/assets/v6-studio-en.png` (Token Flow Sankey, Cache Saved & Budget Caps, EN)
  - `docs/assets/benchmarks-light.svg` / `docs/assets/benchmarks-dark.svg`
  - `docs/assets/social-preview.svg`

---

## 1. Show HN Post

**Title:**
`Show HN: CollabHub v6 – Local-first workbench to run Claude Code, Codex, and Cursor side by side (0 npm deps)`

**Body:**
Hi HN,

If you run Claude Code, Codex, Gemini, Cursor, or Ollama in parallel across terminals, four things break quickly: you lose track of which agent is waiting for approval, two agents edit the same file and clobber each other, a retry loop burns tokens while you step away, and your MCP/skills configs drift across tools.

I built **CollabHub** (`v6.0.0`, MIT, Node `>= 22.13`, zero runtime npm dependencies) to solve those locally without migrating any API keys or uploading code to a cloud platform:

- **Diff-first worktree review**: Every agent works in an isolated Git worktree. Changes land directly in an offline syntax-highlighted diff stage (`@pierre/diffs`), with line-anchored review notes, test-tamper checks, causal checkpoint forking, and read-only `git merge-tree` conflict pre-flight before merge.
- **Local cost & prompt-cache visibility**: Tracks token burn, prompt cache hit rates, and hard per-batch / monthly USD budget caps from local metadata only (zero prompt uploads).
- **14-client zero-secret MCP & rules hub**: Syncs MCP servers, `SKILL.md` directories, and `AGENTS.md`/`CLAUDE.md`/Cursor rules with Dry-Run diffs and `.bak` rollbacks.
- **Scales from 3 to 3,000 logical workers**: Stays in a zero-ceremony Fast Lane for 1-3 daily agents, and scales up to cluster-compressed approvals, immutable never-do rules, CaMeL taint scanning, HMAC-SHA256 revision-bound approvals, and blind cross-family model arenas.
- **Fast & lean**: `0.19 ms` warm `/api/overview` (`46.4 KB` Brotli, dual-key SQLite cache), `2.83 MiB` raw / `0.55 MiB` Brotli pure-MIT frontend (`elkjs` / `@antv/g6` / `echarts` removed), and `32 ms` lazy CLI cold start.

Try the interactive browser sandbox (no install, real in-memory state transitions):
https://mortal7520.github.io/collab-hub/?lang=en

Run locally without cloning:
```bash
npx -y github:mortal7520/collab-hub dashboard
```

Repo: https://github.com/mortal7520/collab-hub

Would love blunt feedback from anyone running multiple coding agents daily.

---

## 2. X / Twitter Launch Thread (4 Short Posts)

**Tweet 1 (Attach `docs/assets/v6-hero-workbench-en.png`):**
Running Claude Code, Codex, Gemini, and Cursor in parallel turns into tab chaos fast.

We built CollabHub v6 — a local-first workbench with isolated Git worktrees, line-level diff review, hard budget caps, and 0 runtime npm dependencies.

Try the live sandbox right in your browser:
https://mortal7520.github.io/collab-hub/?lang=en

**Tweet 2 (Attach `docs/assets/benchmarks-dark.svg`):**
We cut the frontend bundle by 67% (8.68 MiB -> 2.83 MiB raw, 0.55 MiB Brotli, 100% MIT/ISC — zero EPL-2.0) and dropped warm `/api/overview` latency from 2,215 ms to 0.19 ms via dual-key SQLite snapshot caching + native zstd/br.

**Tweet 3 (Attach `docs/assets/v6-fleet-dark.png`):**
Stay in zero-ceremony Fast Lane for 1-3 daily agents. When you scale to 30 or 3,000 logical workers, CollabHub compresses 1% escalation storms into batch decisions, enforces immutable never-do rules + HMAC revision-bound approvals, and speaks MCP + ACP v1 + AG-UI + A2A out of the box.

**Tweet 4 (Attach `docs/assets/v6-studio-en.png`):**
Zero account lock-in. Zero npm runtime deps. Runs in Web, IDE sidebars, Desktop MCP App Cockpit, or a 24-bit TUI.

Try without cloning:
`npx -y github:mortal7520/collab-hub dashboard`

GitHub (MIT): https://github.com/mortal7520/collab-hub

---

## 3. Reddit Post (`r/ClaudeAI`, `r/LocalLLaMA`, `r/vibecoding`)

**Title:**
`I got tired of juggling 6 Claude Code / Codex / Cursor terminals and silent merge conflicts, so I built a zero-dependency local workbench (MIT, live browser sandbox)`

**Body:**
When I started running Claude Code on UI, Codex on backend tests, and local Ollama for quick tasks at the same time, I kept hitting the same four annoyances:
1. Forgetting which tab was paused waiting for approval or OAuth.
2. Two agents modifying the same module without realizing it.
3. Runaway retry loops burning quota when I wasn't watching.
4. Keeping MCP configs and `CLAUDE.md`/`AGENTS.md` synced across tools.

**CollabHub v6.0** runs 100% locally (`Node >= 22.13`, built-in `node:sqlite`, **0 runtime npm dependencies**):
- **Isolated Git worktrees + Diff-First review**: Review every agent's diff with line-level comments, automatic checks for skipped/weakened tests, and speculative `git merge-tree` conflict detection before merging.
- **Token & Prompt Cache FinOps**: 7-day token flow Sankey, cache savings, and hard USD auto-pause caps computed locally from metadata only.
- **Progressive governance**: Zero-ceremony Fast Lane for 1-3 agents; optional cluster approvals, blind model arenas, and 3,000-worker logical fleet tracking when you need scale.
- **Live browser sandbox (zero install)**: https://mortal7520.github.io/collab-hub/?lang=en
- **One command to try locally**: `npx -y github:mortal7520/collab-hub dashboard`
- **GitHub (MIT)**: https://github.com/mortal7520/collab-hub

---

## 4. Distribution Checklist

- [x] GitHub repo description & topics updated to match `v6.0.0` outcome positioning
- [x] GitHub Pages interactive sandbox live (`?lang=en` / `?lang=zh` auto-detected)
- [x] Official GitHub Release `v6.0.0` published with verified benchmarks
- [x] Cross-platform CI (`ubuntu-latest` + `windows-latest`, Node 22/24) green
- [ ] Optional: `npm publish --access public` (once published, `npx collab-hub` can replace `npx -y github:mortal7520/collab-hub`)
- [ ] Optional: Upload `docs/assets/social-preview.svg` (PNG export) in GitHub Settings -> Social Preview
