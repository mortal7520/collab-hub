import { sha256Hex } from '../../kernel/contracts.mjs';

/**
 * Parses a Symphony-style repo-committed WORKFLOW.md contract (YAML frontmatter + Markdown body).
 */
export function parseWorkflowContract({ workflow_markdown = '' } = {}) {
  const text = String(workflow_markdown || '').replace(/\r\n/g, '\n');
  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const meta = {};
  let body = text;

  if (fmMatch) {
    body = fmMatch[2].trim();
    for (const ln of fmMatch[1].split('\n')) {
      const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(ln.trim());
      if (m) {
        const val = m[2].trim().replace(/^['"]|['"]$/g, '');
        meta[m[1]] = val === 'true' ? true : val === 'false' ? false : Number.isFinite(Number(val)) ? Number(val) : val;
      }
    }
  }

  const checklist = [];
  for (const m of body.matchAll(/^- \[[ xX]\]\s+(.+)$/gm)) {
    checklist.push(m[1].trim());
  }

  return {
    ok: true,
    meta,
    prompt_template: body,
    checklist,
    contract_sha256: sha256Hex(text),
  };
}

/**
 * Compiles canonical zero-drift plugin & rule dialects from APP_VERSION + active modules.json state.
 */
export function compileClientDialects({ app_version = '7.0.0', active_modules = [] } = {}) {
  const modIds = active_modules.map((m) => (typeof m === 'string' ? m : m.id)).sort();
  const modLine = modIds.join(', ');

  const pluginJson = JSON.stringify({
    name: 'collab-hub-default',
    version: app_version,
    description: `CollabHub v${app_version} Modular Detachable Engineering & Multi-Agent Cortex (${modIds.length} active packs, micro/core/cockpit/full MCP profiles).`,
    rules: ['rules/AGENTS.md'],
    skills: ['skills/collab-hub-orchestrator'],
  }, null, 2);

  const agentsRuleMd = [
    '---',
    'trigger: always_on',
    '---',
    `# CollabHub Modular Engineering & Multi-Agent Policy (Global, v${app_version})`,
    '',
    `Treat **\`collab-hub\` (\`http://127.0.0.1:5290\`, v${app_version})** as the modular, detachable engineering cortex governed by \`modules.json\` (Spec vs Status separated; zero GPL/AGPL):`,
    '',
    `1. **Active Detachable Packs (${modIds.length})**: \`${modLine}\`. Toggle or swap slots via \`collab-hub module enable|disable|swap\` or \`COLLAB_HUB_DISABLE_MODULES\` without mutating \`modules.json\`.`,
    '2. **KV-Cache-Safe Prefix & Profiles**: Prefer `--profile micro` (6 frozen gateway tools) or `cockpit` (36) over `full` (57) to preserve 90%+ prompt cache hit rates; keep dynamic session briefs in trailing messages.',
    '3. **5-Lane Strength Routing & Isolation**: Route via `collab_plan(work_order=true)` (`codex` backend/sec, `claude` UI/CSS, `agy` bilingual docs, `dsh` Linux/tests, `muse` recon) with isolated worktrees, 10-port blocks, and cross-family adversarial review.',
    '4. **5-Pillar Verification Gate**: Before delivery, pass `collab-hub module verify`, `collab_evidence(action="quality_audit", strict=true)` (0 silent `catch`, 0 stubs, `<= 400` LOC on modular files), and record Ed25519/SHA-256 receipts.',
    '',
  ].join('\n');

  const skillMd = [
    '---',
    'name: collab-hub-orchestrator',
    `description: Operating runbook for CollabHub v${app_version} modular micro-kernel and ${modIds.length} detachable capability packs (AST semantic merge, tiered code-graph, diff micro-mutation gate, Ed25519 audit ledger, 5-chapter review lens, SQL authorizer doctor, shadow canary upgrader, and CPVP/PCMA/TEFI optimizer).`,
    '---',
    '',
    `# CollabHub v${app_version} Modular Workflow Runbook`,
    '',
    '1. **Inspect & Route**: Read `[CollabHub Session Brief]`; run `collab_graph(action="blast_radius"|"arch_health")` and `collab_plan(work_order=true)` before multi-file edits.',
    '2. **Isolate & Merge**: Create isolated worktrees (`collab_worktree_create`), audit test oracles (`collab_worktree_verify`), and land via AST-assisted `collab_merge_queue`.',
    '3. **Audit, Detach & Verify**: Run `node bin/collab-hub.mjs module verify` and `collab_evidence(action="quality_audit", strict=true)` before completion.',
    '',
  ].join('\n');

  return {
    version: app_version,
    module_count: modIds.length,
    plugin_json: `${pluginJson}\n`,
    agents_rule_md: agentsRuleMd,
    skill_md: skillMd,
    dialect_sha256: sha256Hex(`${pluginJson}|${agentsRuleMd}|${skillMd}`),
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('repo-contracts:parse-workflow', parseWorkflowContract);
  registerCapability('repo-contracts:compile-client-rules', compileClientDialects);
}
