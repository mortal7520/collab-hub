> Archived design. Current authority and migration requirements are in [SECURITY.md](../../../SECURITY.md).

# CollabHub v10.1 Universal Auto-Activation & Deep OSS Unification Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn CollabHub v10 (`D:\workspace\collab-hub`) into a zero-friction, multi-host orchestration spine (`v10.1.0`) that deeply integrates top MIT/Apache-2.0 GitHub OSS projects (`openai/codex-plugin-cc`, `antonbabenko/deliberation`, `kenryu42/cc-safety-net`, optional `leepokai/Codync`) and auto-activates from direct chat across all 9 local and cloud agents (Antigravity, Claude Code, Codex CLI/Desktop, Codex Cloud, Gemini CLI, Google Jules, WSL DSH, Meta Muse, and OpenAI Dots).

**Architecture:** CollabHub remains the single zero-npm-dependency control plane (`<= 5,000` prod LOC, `<= 400` LOC/file, strictly 6 MCP tools, 10 HTTP routes, 7 SQLite tables) with zero capability overlap: `cc-safety-net` owns pre-execution shell/secret safety across all 5 local CLIs; `openai/codex-plugin-cc` owns native Claude↔Codex subagent review/rescue inside Claude Code; `antonbabenko/deliberation` owns read-only multi-vendor `/consensus` and `/ask-all` architectural debates (official CLI/API auth only); and CollabHub owns single-source-of-truth host manifest generation (`scripts/sync-hosts.mjs`), sub-20ms `UserPromptSubmit`/`BeforeAgent` intent routing + non-blocking `Stop`/`AfterAgent` review nudges (`surface/hooks.mjs`), ad-hoc cross-family working-tree blind review (`adapters/review.mjs`), durable execution/worktrees/CI/merges (`weave` + `sem` + `fallow` + `mcp-agent-mail` + retired OS prompt Tier-2 gates), and remote cloud engine drivers (`codex-cloud`, `gemini-cli`, `jules-cli`, `dots-github` + existing `dsh-baton` & `muse-tailnet`).

**Architecture Diagram:**

```mermaid
flowchart TD
    subgraph "Direct-Chat Hosts (Native Plugins + Hooks)"
        AGY["Antigravity (AGY)"]
        CC["Claude Code + codex-plugin-cc"]
        CDX["Codex CLI / Desktop"]
        GEM["Gemini CLI + gemini-cli-jules"]
        DSH["WSL DSH"]
    end

    subgraph "Shared Pre-Tool & Deliberation OSS Slots"
        SN["kenryu42/cc-safety-net (MIT)<br/>Pre-exec Destructive & Secret Guard"]
        DEL["antonbabenko/deliberation (MIT)<br/>Read-only Multi-Model /consensus"]
    end

    subgraph "CollabHub v10.1 Thin Shell (<= 5,000 LOC, 0 deps, 6 MCP tools)"
        SYNC["scripts/sync-hosts.mjs<br/>Canonical 5-Host Generator + CI Drift Gate"]
        HOOK["surface/hooks.mjs<br/>UserPromptSubmit Router + Stop Nudge (<1.5s)"]
        REV["adapters/review.mjs<br/>Cross-Family Blind Review (Committed & --working)"]
        CORE["core/runtime.mjs + core/engines.mjs<br/>Worktrees, Mail Leases, CI<=2, Checkpoints"]
        CLOUD["core/cloud-drivers.mjs<br/>codex-cloud | gemini-cli | jules | dots-github"]
        GATE["core/gates.mjs<br/>Tier-2 Human Approval (Web UI + retired OS prompt)"]
    end

    subgraph "Cloud & Always-On Fleet"
        CCLD["Codex Cloud (codex cloud exec/status/diff)"]
        JUL["Google Jules (@google/jules)"]
        MUSE["Meta Muse (Existing Tailnet Relay)"]
        DOTS["OpenAI Dots (GitHub PR/Issue Bus + opt-in Codync)"]
    end

    AGY & CC & CDX & GEM & DSH --> SN
    AGY & CC & CDX & GEM & DSH --> HOOK
    HOOK -->|debate / consensus| DEL
    HOOK -->|ad-hoc diff check| REV
    HOOK -->|delegate / parallel / cloud| CORE
    SYNC -.generates & drift-checks.-> AGY & CC & CDX & GEM & DSH
    CORE --> CLOUD
    CORE --> GATE
    CLOUD --> CCLD & JUL & DOTS
    CORE --> MUSE & DSH
```

**Tech Stack:** Node.js `>=22.13.0` (`node:sqlite`, `node:test`, zero runtime npm dependencies), `git worktree`, `gh` CLI, `codex` CLI (`0.174+`), `gemini` CLI (`0.72+`), `claude` CLI, MIT/Apache-2.0 OSS tools (`weave`, `sem`, `fallow`, `ast-grep`, `mcp-agent-mail`, `magpie-cli`, `jj`, `cass`, `caveman-engine`, `lh-harness`, `cc-safety-net`, `codex-plugin-cc`, `deliberation`, optional `codync`).

**Spec:** User requirements & confirmed decisions from brainstorming session (`A1`: deeply utilize top MIT/Apache-2.0 OSS projects + optimize original `collab-hub` repo as one unified system; `A2`: smart non-blocking `Stop`/`AfterAgent` cross-family review nudge by default with env toggle to strict block; cover all 9 local & cloud agents).

## Global Constraints

- **Budget:** Total production LOC across `bin/`, `core/`, `adapters/`, `surface/`, `scripts/` MUST stay `<= 5,000`, every single file `<= 400` LOC, runtime npm `dependencies` = `0` (`node scripts/check-budget.mjs` exits `0`).
- **MCP Surface:** Strictly 6 MCP tools (`collab_status`, `collab_run`, `collab_poll`, `collab_steer`, `collab_approve`, `collab_review`). Never add a 7th tool or an MCP/CLI approval decision path.
- **License Hygiene:** Strictly MIT / Apache-2.0 / BSD / ISC only; denylist includes `GPL`, `AGPL`, `LGPL`, `SSPL`, `BUSL`, `EPL`, and `COMMONS-CLAUSE`.
- **Six Hard Laws Preserved:** (1) Tier-2 human approvals (`merge_worktree`, `delete_dirty_worktree`, `delete_branch`, `external_send`) require retired UI + retired OS prompt; (2) Single-agent default unless strictly disjoint `file_sets` + leases; (3) `MAX_CI_ROUNDS = 2`; (4) Strict cross-family blind review with zero author transcript; (5) SQLite step checkpoints + non-duplicating remote reconciler; (6) Zero consumer OAuth proxying and zero ToS-violating wrappers (`deliberation` unofficial `agy` fallback stays disabled).
- **Hygiene & Privacy:** Zero `shell: true`, zero hardcoded personal user paths, zero private tailnet IPs committed to git, zero mutations to legacy `hub.db` or WSL `/home/mortal/.local/state/workbench-tincan`, and never overwrite existing Codex `notify` config or other hosts' existing hooks.
- **Detachability:** Every OSS slot in `tools.json` supports `COLLAB_HUB_DISABLE_TOOLS=<name>` and every auto-routing hook supports `COLLAB_HUB_AUTO_ROUTE=0` / `COLLAB_HUB_STOP_GATE=off|remind|block` with zero false-positive errors.

## Review Focus

1. **Hook stdin truncation / malformed JSON / slow git repo:** A host passes malformed JSON, empty stdin, or runs in a non-git or huge directory; `runHostHook` MUST still fail-open with exit `0` within `HOOK_BUDGET_MS` (`1100ms`) and never hang waiting for stdin EOF. *(Pinned in Task 4 tests)*
2. **Stop hook infinite loop:** Host fires `Stop` again after injecting a review reminder (e.g., `stop_hook_active: true` or unchanged working-tree diff hash); `surface/hooks.mjs` MUST suppress repeat nudges for the same diff hash and when `stop_hook_active` is true. *(Pinned in Task 4 tests)*
3. **Working-tree blind review spoofing vs tracked-task integrity:** Allowing `working_tree: true` ad-hoc reviews MUST NOT relax `resolveServerAuthor` when `taskId` is provided or `working_tree` is false, and MUST still reject same-family or ambiguous-family (`multi`, `api-pool`, `muse`, `unknown`) reviewers. *(Pinned in Task 3 tests)*
4. **Remote cloud task duplication on hub crash & outbound GitHub gate:** `codex-cloud`, `jules-cli`, and `dots-github` MUST be in `REMOTE_DRIVERS` so `reconcileOnce` preserves running tasks across restarts, and `dots-github` write actions MUST require explicit Tier-2 `external_send` approval (never silently post public GitHub issues/PR comments without approval or `dry_run`). *(Pinned in Task 2 tests)*
5. **Cross-host manifest drift & Codex marketplace path validation (`openai/codex#17066`):** `scripts/sync-hosts.mjs` MUST emit Codex plugin under strict subdirectory `plugins/collab-hub/` (never `.`), leak zero Claude-only tokens into non-Claude host artifacts, and reject path traversal. *(Pinned in Task 5 tests)*

---

### Task 1: Upgrade Declarative OSS Registry (`tools.json`, `core/tools.mjs`, `scripts/check-budget.mjs`)

**Files:**
- Modify: [`tools.json`](file:///D:/workspace/collab-hub/tools.json)
- Modify: [`core/tools.mjs`](file:///D:/workspace/collab-hub/core/tools.mjs)
- Modify: [`scripts/check-budget.mjs`](file:///D:/workspace/collab-hub/scripts/check-budget.mjs)
- Test: [`test/adapters-real-oss.test.mjs`](file:///D:/workspace/collab-hub/test/adapters-real-oss.test.mjs)

**Interfaces:**
- Consumes: `core/config.mjs` (`findOnPath`, `nowIso`, `REPO_ROOT`, `resolveRuntimeConfig`, `safeJsonParse`, `sha256Hex`)
- Produces:
  - `tools.json` entries supporting optional `kind` (`'binary'` default, `'npm_cli'`, `'host_plugin'`) with `license`, `upstream`, `version`, `role`, `enabled`, `purpose`
  - `verifyTools({ manifestPath, cfg, writeStatus, magpieConfigPaths })` validating binary SHA-256 + `npm_cli`/`host_plugin` presence + denylist (including `COMMONS-CLAUSE`)
  - `probeLocalSurfaces(cfg, env)` additionally reporting `oss_plugins`: `{ cc_safety_net, codex_plugin_cc, deliberation, codync, jules_extension }`

- [ ] **Step 1: Write the failing test in `test/adapters-real-oss.test.mjs`**

Add a unit test verifying:
1. `verifyTools` rejects a manifest entry with `license: "Apache-2.0 WITH Commons-Clause"` (`license_violations === 1`, `ok === false`).
2. `verifyTools` handles `kind: "npm_cli"` and `kind: "host_plugin"` optional entries cleanly (returns `status: 'verified' | 'missing' | 'detached'`, never breaks `ok: true` when optional or detached via `COLLAB_HUB_DISABLE_TOOLS`).
3. `probeLocalSurfaces` returns `oss_plugins` object with keys `cc_safety_net`, `codex_plugin_cc`, `deliberation`, `codync`, `jules_extension`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/adapters-real-oss.test.mjs`
Expected: FAIL on missing `COMMONS-CLAUSE` rejection or missing `oss_plugins` key.

- [ ] **Step 3: Update `tools.json`, `scripts/check-budget.mjs`, and `core/tools.mjs`**

1. In [`tools.json`](file:///D:/workspace/collab-hub/tools.json): add `"COMMONS-CLAUSE"` to `license_denylist`; register 4 declarative optional ecosystem slots (`cc-safety-net` `2.9.1` MIT `kind: "npm_cli"`, `codex-plugin-cc` `1.0.0` Apache-2.0 `kind: "host_plugin"`, `deliberation` `4.7.1` MIT `kind: "npm_cli"`, `codync` `latest` Apache-2.0 `kind: "binary"` optional).
2. In [`scripts/check-budget.mjs`](file:///D:/workspace/collab-hub/scripts/check-budget.mjs): add `COMMONS-CLAUSE` check parity if `tools.json` denylist omits it.
3. In [`core/tools.mjs`](file:///D:/workspace/collab-hub/core/tools.mjs):
   - Extend `verifyTools` to dispatch `kind === 'host_plugin'` (checks `~/.claude/plugins/installed_plugins.json` or `~/.codex/config.toml` or `~/.gemini/extensions/<name>`) and `kind === 'npm_cli'` (checks `findOnPath` / global npm bin / `npx` cache without spawning slow network downloads).
   - Extend `probeLocalSurfaces(cfg, env)` with `oss_plugins` detection (`cc_safety_net`, `codex_plugin_cc`, `deliberation`, `codync`, `jules_extension`) respecting `COLLAB_HUB_DISABLE_TOOLS`.

- [ ] **Step 4: Run tests and budget check**

Run: `node --test test/adapters-real-oss.test.mjs` and `node scripts/check-budget.mjs`
Expected: PASS, `core/tools.mjs <= 230` LOC, `ok: true`.

- [ ] **Step 5: Commit**

```bash
git add tools.json core/tools.mjs scripts/check-budget.mjs test/adapters-real-oss.test.mjs
git commit -m "feat(tools): register multi-host OSS slots and Commons-Clause denylist"
```

---

### Task 2: Add Cloud & Full-Fleet Engine Drivers (`gemini-cli`, `codex-cloud`, `jules-cli`, `dots-github`)

**Files:**
- Create: [`core/cloud-drivers.mjs`](file:///D:/workspace/collab-hub/core/cloud-drivers.mjs)
- Modify: [`core/db.mjs`](file:///D:/workspace/collab-hub/core/db.mjs)
- Modify: [`core/engines.mjs`](file:///D:/workspace/collab-hub/core/engines.mjs)
- Modify: [`core/reconcile.mjs`](file:///D:/workspace/collab-hub/core/reconcile.mjs)
- Test: [`test/runtime-and-crash.test.mjs`](file:///D:/workspace/collab-hub/test/runtime-and-crash.test.mjs)

**Interfaces:**
- Consumes: `core/config.mjs` (`findOnPath`, `makeError`, `safeJsonParse`), `core/proc.mjs` (`runProcess`), `core/gates.mjs` (`requireApproval`), `core/cli-drivers.mjs` (`RATE_LIMIT_RE`)
- Produces (`core/cloud-drivers.mjs`):
  - `runGeminiCliTurn({ cwd, prompt, intent, sessionId, cfg, trackKey, onSpawn, stepMs, totalMs }) -> Promise<{ ok, session_id, text }>`
  - `runCodexCloudTurn({ cwd, prompt, externalId, cfg, trackKey, onSpawn, onExternalRef, stepMs, totalMs, envId, branch }) -> Promise<{ ok, external_id, reattached, text, diff_available }>`
  - `runJulesCliTurn({ cwd, prompt, externalId, cfg, trackKey, onSpawn, onExternalRef, stepMs, totalMs, repoName }) -> Promise<{ ok, external_id, reattached, text }>`
  - `runDotsGithubTurn(db, { cwd, prompt, externalId, approvalId, dryRun, cfg, onExternalRef, stepMs }) -> Promise<{ ok, external_id, reattached, dry_run, text }>`
  - `probeCloudDriver(driver, cfg) -> Promise<{ available, detail }>`

- [ ] **Step 1: Write the failing tests in `test/runtime-and-crash.test.mjs`**

Add tests covering:
1. `openDb(':memory:')` seeds all 10 engines (`codex`, `claude`, `gemini`, `dsh`, `agy`, `codex-cloud`, `muse`, `jules`, `magpie`, `dots`) with exact families (`google` for `gemini` & `jules`, `openai` for `codex-cloud` & `dots`).
2. `reconcileOnce` preserves running tasks on `codex-cloud`, `jules`, and `dots` across a simulated hub boot change (`boot_id !== currentBootId`) in `preserved_remote_tasks` without marking them `orphaned`.
3. `runDotsGithubTurn` with `dryRun: false` and no `approvalId` throws `APPROVAL_REQUIRED` (creating a Tier-2 `external_send` approval row) and NEVER invokes `gh`; with `dryRun: true` returns a structured GitHub handoff packet without calling network.
4. `runCodexCloudTurn` rejects missing `CODEX_CLOUD_ENV_ID` / `--env` with actionable `CODEX_CLOUD_ENV_REQUIRED` error when no `externalId` is given, and parses task IDs cleanly from `codex cloud exec` / `status` outputs (tested via injectable `execRunner` option).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/runtime-and-crash.test.mjs`
Expected: FAIL (`core/cloud-drivers.mjs` missing, default agents count mismatch).

- [ ] **Step 3: Implement `core/cloud-drivers.mjs` and wire `core/db.mjs`, `core/engines.mjs`, `core/reconcile.mjs`**

1. Create [`core/cloud-drivers.mjs`](file:///D:/workspace/collab-hub/core/cloud-drivers.mjs) (`<= 250` LOC):
   - `runGeminiCliTurn`: invokes local `gemini` (`-p`, `--output-format json`, `--approval-mode plan` for review or `auto_edit` for isolated worktree implement; uses `cmd.exe /d /s /c` wrapper on Windows `.cmd` without `shell: true`).
   - `runCodexCloudTurn`: if `externalId` exists, re-attaches via `codex cloud status <externalId>` + `codex cloud diff <externalId>` without re-submitting; otherwise requires `envId` (`cfg.integrations.codexCloudEnvId || process.env.COLLAB_HUB_CODEX_CLOUD_ENV`), runs `codex cloud exec --env <envId> [--branch <branch>] <prompt>`, calls `onExternalRef({ external_id })` immediately, and returns status/tracking handle.
   - `runJulesCliTurn`: resolves `owner/repo` via `git config --get remote.origin.url` (strict `^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$` validation), calls `jules remote new --repo <repo> --session <prompt>` (or reports install hint `@google/jules` cleanly if CLI missing), persists `external_id` via `onExternalRef`.
   - `runDotsGithubTurn`: resolves repo via `git remote`, supports `dryRun: true` handoff packet generation; for live issue/PR creation, calls `requireApproval(db, 'external_send', ...)` FIRST (Law #1!), then invokes `gh issue create` (labeled `collab-dots`) or reads existing issue comments when `externalId` is provided (read-only re-attach).
   - `probeCloudDriver`: fast non-network local presence checks (`gemini --version`, `codex cloud --help`, `jules` or `~/.gemini/extensions/gemini-cli-jules`, `gh auth status`).
2. Update [`core/db.mjs`](file:///D:/workspace/collab-hub/core/db.mjs): add `gemini`, `codex-cloud`, `jules`, `dots` to `DEFAULT_AGENTS` (`INSERT OR IGNORE` so existing `v10.db` upgrades seamlessly!).
3. Update [`core/engines.mjs`](file:///D:/workspace/collab-hub/core/engines.mjs): dispatch `gemini-cli`, `codex-cloud`, `jules-cli`, `dots-github` in `runEngineTurn` and `probeEngines` (keeping `engines.mjs <= 350` LOC).
4. Update [`core/reconcile.mjs`](file:///D:/workspace/collab-hub/core/reconcile.mjs): add `'codex-cloud'`, `'jules-cli'`, `'dots-github'` to `REMOTE_DRIVERS`.

- [ ] **Step 4: Run tests and budget check**

Run: `node --test test/runtime-and-crash.test.mjs` and `node scripts/check-budget.mjs`
Expected: PASS, `core/cloud-drivers.mjs <= 250` LOC, `core/engines.mjs <= 355` LOC.

- [ ] **Step 5: Commit**

```bash
git add core/cloud-drivers.mjs core/db.mjs core/engines.mjs core/reconcile.mjs test/runtime-and-crash.test.mjs
git commit -m "feat(engines): add gemini-cli, codex-cloud, jules-cli, and gated dots-github drivers"
```

---

### Task 3: Zero-Friction Cross-Family Working-Tree Blind Review (`adapters/review.mjs`, `surface/mcp.mjs`, `bin/collab-hub.mjs`)

**Files:**
- Modify: [`adapters/review.mjs`](file:///D:/workspace/collab-hub/adapters/review.mjs)
- Modify: [`surface/mcp.mjs`](file:///D:/workspace/collab-hub/surface/mcp.mjs)
- Modify: [`bin/collab-hub.mjs`](file:///D:/workspace/collab-hub/bin/collab-hub.mjs)
- Test: [`test/runtime-and-crash.test.mjs`](file:///D:/workspace/collab-hub/test/runtime-and-crash.test.mjs)

**Interfaces:**
- Consumes: `core/db.mjs` (`listAgents`), `core/engines.mjs` (`selectEngine`, `runEngineTurn`), `core/tools.mjs` (`getToolPath`)
- Produces:
  - `runBlindReview(db, { ..., workingTree = false })` returning `{ ok, executed, author, author_source, author_family, verified_commit_author, reviewer, reviewer_family, packet | review_text }`
  - `collab_review` MCP tool accepts optional `working_tree: boolean` (keeps strictly 6 MCP tools)
  - CLI `collab-hub review --working [--author <member>] [--execute]`

- [ ] **Step 1: Write the failing tests in `test/runtime-and-crash.test.mjs`**

Add tests verifying:
1. On a repo on `main` with uncommitted working-tree changes and NO `taskId` / NO agent commit trailer:
   - `runBlindReview(db, { repoDir, workingTree: false })` STILL throws `AUTHOR_UNVERIFIABLE` (zero security regression!).
   - `runBlindReview(db, { repoDir, workingTree: true, authorMember: 'claude', execute: false })` succeeds, sets `author_source: 'working_tree_host'`, `verified_commit_author: false`, selects a non-`anthropic` reviewer (e.g. `codex` or `gemini`), and includes the uncommitted diff in `packet.prompt`.
2. `runBlindReview(db, { repoDir, workingTree: true, authorMember: 'claude', reviewerMember: 'claude' })` throws `SAME_FAMILY_REVIEW_FORBIDDEN`.
3. `runBlindReview(db, { repoDir, workingTree: true, authorMember: 'dsh' })` throws `AMBIGUOUS_AUTHOR_FAMILY`.
4. `runBlindReview(db, { repoDir, workingTree: true, taskId: 't_bound', headRef: 'HEAD' })` rejects `workingTree: true` combined with `taskId` (`INVALID_REVIEW_MODE`) so tracked task verification can never be bypassed.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/runtime-and-crash.test.mjs`
Expected: FAIL (`AUTHOR_UNVERIFIABLE` on `workingTree: true`).

- [ ] **Step 3: Implement `workingTree` mode in `adapters/review.mjs` and wire `surface/mcp.mjs` + `bin/collab-hub.mjs`**

1. In [`adapters/review.mjs`](file:///D:/workspace/collab-hub/adapters/review.mjs):
   - Add `detectHostAuthorMember(env)` checking standard host markers (`CLAUDECODE` -> `claude`, `CODEX_SANDBOX`/`CODEX_CI`/`CODEX_THREAD_ID` -> `codex`, `GEMINI_CLI` -> `gemini`, `ANTIGRAVITY_AGENT` -> `agy`).
   - When `workingTree === true`: reject if `taskId` is also set (`INVALID_REVIEW_MODE`); resolve `author` from `authorMember || detectHostAuthorMember(process.env)` (still throwing `AUTHOR_UNVERIFIABLE` if neither is known, and still enforcing `assertCrossFamily` + non-ambiguous family); build packet using `git diff --no-ext-diff --no-textconv HEAD` (plus untracked summary via `git status --short`), `sem diff --working` (fallback gracefully if `sem` requires refs), and mark `verified_commit_author: false`.
   - When `workingTree === false`: unchanged strict `resolveServerAuthor` with `verified_commit_author: true`.
   - Keep [`adapters/review.mjs`](file:///D:/workspace/collab-hub/adapters/review.mjs) strictly `<= 395` LOC (factor cleanly if needed).
2. In [`surface/mcp.mjs`](file:///D:/workspace/collab-hub/surface/mcp.mjs): add `working_tree: { type: 'boolean' }` to `collab_review` schema and pass `workingTree: Boolean(args.working_tree)`.
3. In [`bin/collab-hub.mjs`](file:///D:/workspace/collab-hub/bin/collab-hub.mjs): pass `workingTree: Boolean(flags.working)` to `runBlindReview`.

- [ ] **Step 4: Run tests and budget check**

Run: `node --test test/runtime-and-crash.test.mjs` and `node scripts/check-budget.mjs`
Expected: PASS, `adapters/review.mjs <= 395` LOC, `surface/mcp.mjs <= 275` LOC.

- [ ] **Step 5: Commit**

```bash
git add adapters/review.mjs surface/mcp.mjs bin/collab-hub.mjs test/runtime-and-crash.test.mjs
git commit -m "feat(review): add ad-hoc working-tree cross-family blind review preserving tracked-task verification"
```

---

### Task 4: Smart Direct-Chat Auto-Activation Hooks (`surface/hooks.mjs` + `bin/collab-hub.mjs`)

**Files:**
- Modify: [`surface/hooks.mjs`](file:///D:/workspace/collab-hub/surface/hooks.mjs)
- Modify: [`bin/collab-hub.mjs`](file:///D:/workspace/collab-hub/bin/collab-hub.mjs)
- Test: [`test/surface-and-hosts.test.mjs`](file:///D:/workspace/collab-hub/test/surface-and-hosts.test.mjs)

**Interfaces:**
- Consumes: `core/config.mjs` (`nowIso`, `PKG_VERSION`, `resolveRuntimeConfig`, `safeJsonParse`, `sha256Hex`)
- Produces (`surface/hooks.mjs`):
  - `classifyPromptIntent(promptText, client) -> { matched, kind, directive, target_member }`
  - `runHostHook(event, { client, stdinText, cwd, env, cfg }) -> Promise<{ ok, output }>` supporting events: `'session-start'`, `'prompt-route'` (`UserPromptSubmit` / `BeforeAgent`), `'stop'` (`Stop` / `AfterAgent`), `'post-tool'`

- [ ] **Step 1: Write the failing tests in `test/surface-and-hosts.test.mjs`**

Add tests covering:
1. `classifyPromptIntent`:
   - Review/audit Chinese & English prompts (`"帮我 review 一下刚才改的代码"`, `"find bugs and security issues"`) -> `kind: 'review'`; on `client='claude'` suggests `/codex:adversarial-review` or `collab_review(working_tree=true)`; on `codex`/`gemini`/`antigravity`/`dsh` suggests `collab_review(working_tree=true)`.
   - Architecture debate / consensus prompts (`"多模型讨论一下架构"`, `"run consensus on this design"`) -> `kind: 'deliberation'` routing to `deliberation` (`/consensus` / `/ask-all`).
   - Explicit fleet delegation (`"丢给 codex cloud 跑"`, `"交给 jules 重构"`, `"让 muse 调研"`, `"交给 dots 跟进"`, `"并行修改这两个模块"`) -> `kind: 'delegate'` with exact `target_member` (`codex-cloud`, `jules`, `muse`, `dots`, `auto`).
   - Normal everyday chat (`"解释一下什么是 WAL 模式"`) -> `matched: false`, returns empty output `""` (zero token pollution).
2. `COLLAB_HUB_AUTO_ROUTE=0` disables `prompt-route` cleanly (returns `""`).
3. `stop` event:
   - In a git repo with dirty code file (`app.mjs`), default mode (`remind`) returns a single non-blocking reminder (`additionalContext` / `systemMessage`) mentioning `collab-hub review --working`, and calling `stop` a second time on the **same diff hash** (or with `{ stop_hook_active: true }` in stdin) returns `""` (anti-loop verified!).
   - With `COLLAB_HUB_STOP_GATE=block` and dirty code file, returns host-appropriate block decision (`{ decision: "block", reason: ... }`) unless `stop_hook_active: true`.
   - With `COLLAB_HUB_STOP_GATE=off` or clean git repo, returns `""`.
4. Malformed JSON stdin and non-git `cwd` fail-open (`ok: true`, exit `0`, `< 500ms`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/surface-and-hosts.test.mjs`
Expected: FAIL (`classifyPromptIntent` not exported, `stop` returns empty on dirty repo).

- [ ] **Step 3: Implement intent router & diff-hash-deduped Stop reminder in `surface/hooks.mjs` and stdin reader in `bin/collab-hub.mjs`**

1. In [`surface/hooks.mjs`](file:///D:/workspace/collab-hub/surface/hooks.mjs) (`<= 230` LOC):
   - Export `classifyPromptIntent(promptText, client)` with compact, high-precision bilingual regex rules (`review`, `deliberation`, `delegate` mapping `codex-cloud`, `jules`, `muse`, `dots`, `dsh`, `gemini`, `claude`, `codex`, parallel multi-file).
   - Format hook output cleanly per client: `claude` (`hookSpecificOutput: { hookEventName, additionalContext }`), `gemini` (`hookSpecificOutput` / `systemMessage`), `codex` / `antigravity` / `dsh` (`{ additionalContext }`, plus `{ decision: 'block', reason }` only in opt-in `COLLAB_HUB_STOP_GATE=block`).
   - For `stop`: parse `stop_hook_active` from stdin JSON, inspect `git status --porcelain` with 350ms timeout, ignore non-code docs-only noise, hash dirty diff stat into `${os.tmpdir()}/collab-hub-stop-<repoHash>.txt` to guarantee at most one reminder per unique diff state.
   - Keep `session-start` concise (3 lines max) and strictly read-only `< 1.1s`.
2. In [`bin/collab-hub.mjs`](file:///D:/workspace/collab-hub/bin/collab-hub.mjs): read stdin with a 250ms non-hanging cap only when `cmd === 'hook'` and `sub` is `prompt-route` or `stop` (never block if stdin is a TTY or stays open).

- [ ] **Step 4: Run tests and budget check**

Run: `node --test test/surface-and-hosts.test.mjs` and `node scripts/check-budget.mjs`
Expected: PASS, `surface/hooks.mjs <= 235` LOC, hook runtime `< 400ms`.

- [ ] **Step 5: Commit**

```bash
git add surface/hooks.mjs bin/collab-hub.mjs test/surface-and-hosts.test.mjs
git commit -m "feat(hooks): add bilingual UserPromptSubmit intent router and anti-loop Stop review nudge"
```

---

### Task 5: Canonical Multi-Host Plugin Generator & Fleet Doctor (`scripts/sync-hosts.mjs`, `docs/tool-guide.md`, `bin/collab-hub.mjs`)

**Files:**
- Create: [`docs/tool-guide.md`](file:///D:/workspace/collab-hub/docs/tool-guide.md)
- Create: [`scripts/sync-hosts.mjs`](file:///D:/workspace/collab-hub/scripts/sync-hosts.mjs)
- Create (generated by `sync-hosts.mjs`):
  - `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `skills/collab-hub/SKILL.md`
  - `.agents/plugins/marketplace.json`, `plugins/collab-hub/.codex-plugin/plugin.json`, `plugins/collab-hub/.mcp.json`, `plugins/collab-hub/skills/collab-hub/SKILL.md`
  - `gemini-extension.json`
  - `.agents/skills/collab-hub/SKILL.md`, `.gemini/skills/collab-hub/SKILL.md`, `.agents/mcp.json`
  - `docs/dsh-integration.md`
- Modify: [`bin/collab-hub.mjs`](file:///D:/workspace/collab-hub/bin/collab-hub.mjs)
- Modify: [`package.json`](file:///D:/workspace/collab-hub/package.json)
- Modify: [`.github/workflows/ci.yml`](file:///D:/workspace/collab-hub/.github/workflows/ci.yml)
- Test: [`test/surface-and-hosts.test.mjs`](file:///D:/workspace/collab-hub/test/surface-and-hosts.test.mjs)

**Interfaces:**
- Consumes: `package.json` (`version`), `docs/tool-guide.md`
- Produces:
  - `scripts/sync-hosts.mjs`: exports `buildHostArtifacts(rootDir)` and CLI (`node scripts/sync-hosts.mjs [--check]`)
  - `collab-hub sync-hosts [--check]` CLI command
  - `collab-hub doctor` CLI command reporting status of all 5 local host configs (`claude`, `codex`, `gemini`, `antigravity`, `dsh`), 4 cloud/remote lanes (`codex-cloud`, `jules`, `muse`, `dots`), and verified OSS plugins

- [ ] **Step 1: Write the failing tests in `test/surface-and-hosts.test.mjs`**

Add tests verifying:
1. `buildHostArtifacts()` emits every required native manifest: `.claude-plugin/plugin.json`, `plugins/collab-hub/.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json`, `gemini-extension.json`, `.agents/skills/collab-hub/SKILL.md`, `.gemini/skills/collab-hub/SKILL.md`, `.agents/mcp.json`, `docs/dsh-integration.md`.
2. Codex marketplace entry `source.path` is strictly `./plugins/collab-hub` (never `.` or `./`, honoring `openai/codex#17066`).
3. Non-Claude host artifacts contain zero Claude-only tokens (`${CLAUDE_PLUGIN_ROOT}`, `mcp__collab-hub`, `/reload-plugins`) and zero personal user paths.
4. `node scripts/sync-hosts.mjs --check` exits `0` when committed artifacts match generator output.
5. `collab-hub doctor` outputs valid JSON containing `hosts`, `cloud_lanes`, and `oss_plugins`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/surface-and-hosts.test.mjs`
Expected: FAIL (`scripts/sync-hosts.mjs` missing).

- [ ] **Step 3: Write `docs/tool-guide.md`, implement `scripts/sync-hosts.mjs`, run generator, and add `doctor`/`sync-hosts` to `bin/collab-hub.mjs`**

1. Create concise, host-neutral [`docs/tool-guide.md`](file:///D:/workspace/collab-hub/docs/tool-guide.md) explaining the exact division of labor (`cc-safety-net` -> `codex-plugin-cc` -> `deliberation` -> `CollabHub` 6 MCP tools & 9 engines).
2. Create [`scripts/sync-hosts.mjs`](file:///D:/workspace/collab-hub/scripts/sync-hosts.mjs) (`<= 230` LOC, adapting `antonbabenko/deliberation/scripts/sync-hosts.js` with `assertSafeRel` and `assertHostClean` — zero external deps, LF-normalized drift check).
3. Run `node scripts/sync-hosts.mjs` to generate all native host manifests cleanly in the repo.
4. Add `sync-hosts` and `doctor` subcommands to [`bin/collab-hub.mjs`](file:///D:/workspace/collab-hub/bin/collab-hub.mjs) (`<= 235` LOC).
5. Update [`package.json`](file:///D:/workspace/collab-hub/package.json) (`version: "10.1.0"`, scripts `sync:hosts`, `sync:hosts:check`, `doctor`) and [`.github/workflows/ci.yml`](file:///D:/workspace/collab-hub/.github/workflows/ci.yml) (add `node scripts/sync-hosts.mjs --check`).

- [ ] **Step 4: Run tests, drift check, and budget check**

Run: `node scripts/sync-hosts.mjs --check`, `node --test test/*.test.mjs`, `node scripts/check-budget.mjs`
Expected: ALL PASS, total prod LOC `<= 4,900 / 5,000`, every file `<= 400` LOC.

- [ ] **Step 5: Commit**

```bash
git add docs/tool-guide.md scripts/sync-hosts.mjs .claude-plugin .agents plugins gemini-extension.json skills docs/dsh-integration.md bin/collab-hub.mjs package.json .github/workflows/ci.yml test/surface-and-hosts.test.mjs
git commit -m "feat(hosts): add canonical 5-host plugin generator, CI drift gate, and fleet doctor"
```

---

### Task 6: Install Verified OSS Ecosystem & Wire Live Auto-Activation Across All 9 Hosts (Local Configs + Live `:5290` Release)

**Files (Runtime / Local Host Configs — outside Git repo, zero secrets printed):**
- Claude Code: `~/.claude/settings.json` + Claude plugin marketplace (`openai/codex-plugin-cc`, `antonbabenko/deliberation`, `collab-hub`)
- Codex CLI/Desktop: `~/.codex/hooks.json` + Codex plugin marketplace (`collab-hub`, `antonbabenko/deliberation`) — strictly preserving existing `notify` and MCP entries in `config.toml`
- Gemini CLI: `~/.gemini/settings.json` + `gemini extensions link <repo-root>` + `deliberation` extension (strictly leaving unofficial `agy` fallback off)
- Antigravity (AGY): `~/.gemini/config/plugins/collab-hub-default/hooks.json` + `skills/collab-hub-orchestrator/SKILL.md` + `rules/AGENTS.md`
- WSL DSH: `<wsl-home>/.dsh/AGENTS.md` + `cc-safety-net` DSH safety patch
- Live Release Deployment: `D:\workspace\.collabhub-releases\v10.1-universal-20261207` + `D:\Apps\CollabHub\local\dashboard-release.txt` (preserving `v10-thin-shell-20261206` for `<15s` rollback!)

- [ ] **Step 1: Install & verify `openai/codex-plugin-cc` (Apache-2.0) in Claude Code**

Run:
- `claude.cmd plugin marketplace add openai/codex-plugin-cc`
- `claude.cmd plugin install codex@openai-codex`
- Verify `claude.cmd plugin list` shows `codex@openai-codex` enabled.

- [ ] **Step 2: Install & verify `kenryu42/cc-safety-net` (`v2.9.1`, MIT) across local coding CLIs**

Run `npx -y cc-safety-net@2.9.1 install` (or per-CLI non-destructive install) and `npx -y cc-safety-net@2.9.1 doctor` so Antigravity, Claude Code, Codex, Gemini CLI, and WSL DSH all get unified destructive-command & secret protection without clobbering existing hooks.

- [ ] **Step 3: Install & verify `antonbabenko/deliberation` (`v4.7.1`, MIT) across Claude Code, Codex CLI, and Gemini CLI (ToS-safe)**

Install via native plugin/extension commands (`claude plugin marketplace add antonbabenko/deliberation`, `codex plugin marketplace add antonbabenko/deliberation`, `gemini extensions install https://github.com/antonbabenko/deliberation`), ensuring no unofficial `agy` fallback env var is enabled.

- [ ] **Step 4: Wire CollabHub v10.1 native plugins & `UserPromptSubmit` / `Stop` hooks into all 5 local hosts**

1. **Claude Code** (`~/.claude/settings.json`): backup first, add `UserPromptSubmit` (`hook prompt-route --client claude`) and `Stop` (`hook stop --client claude`) alongside existing `SessionStart` + WriteHub hooks.
2. **Codex CLI** (`~/.codex/hooks.json` + `codex plugin`): create `~/.codex/hooks.json` with `SessionStart`, `UserPromptSubmit`, `Stop` hooks pointing to `collab-hub-release.mjs` (never touching `notify` in `config.toml`), and register local `collab-hub` plugin marketplace.
3. **Gemini CLI** (`gemini extensions link D:\workspace\collab-hub` + `~/.gemini/settings.json`): link CollabHub Gemini extension (brings MCP + `docs/tool-guide.md`) and wire `BeforeAgent` / `AfterAgent` hooks cleanly alongside existing `gemini-cli-jules`.
4. **Antigravity (AGY)** (`collab-hub-default/hooks.json`): add `UserPromptSubmit` (`hook prompt-route --client antigravity`) and update `Stop` (`hook stop --client antigravity`), refresh `SKILL.md` / `AGENTS.md` with the unified OSS workflow.
5. **WSL DSH**: verify `dsh-baton` warm path + append concise CollabHub auto-routing section to `~/.dsh/AGENTS.md` (preserving existing content).

- [ ] **Step 5: Deploy immutable `v10.1-universal-20261207` release to `:5290` & run live `doctor` + end-to-end probes**

1. Copy clean `D:\workspace\collab-hub` to `D:\workspace\.collabhub-releases\v10.1-universal-20261207`, switch `D:\Apps\CollabHub\local\dashboard-release.txt`, restart `:5290` via `D:\Apps\CollabHub\start.ps1`.
2. Verify `http://127.0.0.1:5290/api/status`, `collab-hub tools --verify`, `collab-hub doctor`, and live hook stdout for all 5 clients (`claude`, `codex`, `gemini`, `antigravity`, `dsh`) on both a review prompt and a normal non-triggering prompt!

---

### Task 7: Repo Optimization, Documentation Refresh, Full Verification & Fresh-Context Review

**Files:**
- Modify: [`surface/ui.html`](file:///D:/workspace/collab-hub/surface/ui.html), [`surface/ui.js`](file:///D:/workspace/collab-hub/surface/ui.js) *(minor UI display polish for 10 engines & OSS plugins status if within LOC cap)*
- Modify: [`README.md`](file:///D:/workspace/collab-hub/README.md), [`README.zh-CN.md`](file:///D:/workspace/collab-hub/README.zh-CN.md), [`AGENTS.md`](file:///D:/workspace/collab-hub/AGENTS.md), [`CHANGELOG.md`](file:///D:/workspace/collab-hub/CHANGELOG.md)

- [ ] **Step 1: Update Web UI Fleet pane (if needed) and update READMEs / AGENTS.md / CHANGELOG.md for `v10.1.0`**

Document the unified OSS ecosystem table (with upstream URLs, pinned versions, SPDX licenses, and non-overlapping slots), all 9 agent hosts, `UserPromptSubmit`/`Stop` auto-activation, `sync-hosts`, `review --working`, and `doctor`. Audit both READMEs with WriteHub (`wh audit`).

- [ ] **Step 2: Run full deterministic verification suite**

Run in `D:\workspace\collab-hub`:
- `node scripts/check-budget.mjs` (`ok: true`, `<= 5,000` prod LOC, `<= 400` LOC/file, `0` npm deps)
- `node scripts/sync-hosts.mjs --check` (0 drift)
- `node --test test/*.test.mjs` (100% pass)
- `fallow` (0 dead code, 0 circular deps, 0 clones)
- `node bin/collab-hub.mjs tools --verify` (`ok: true`)
- `node bin/collab-hub.mjs doctor` (all hosts & OSS slots verified)

- [ ] **Step 3: Fresh-context whole-branch code review (`final-reviewer`)**

Dispatch `final-reviewer` over `778ec0f..HEAD`, address every Critical/Important finding, and re-run Step 2 verification before pushing `main`, tagging `v10.1.0`, verifying GitHub Actions cross-OS CI green, and updating the Project Blackboard (`agy-memory`).
