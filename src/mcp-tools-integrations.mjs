import { APP_ROOT, WORKSPACE_ROOT } from './config.mjs';
import {
  buildMcpHubSnapshot,
  callMcpServerTool,
  findMcpTools,
  generateClientSnippet,
  importDiscoveredMcpServers,
  probeMcpServer,
  registerMcpServer,
  removeMcpServer,
  syncMcpToClient,
} from './mcp-hub.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { callCapability, ensureKernelPacksBooted } from './kernel/index.mjs';
import { getToolsForProfile } from './mcp-catalog.mjs';
import { isMutatingToolCall } from './mcp-tool-policy.mjs';

const SAFE_MCP_READONLY_PACK_CAPABILITIES = new Set([
  'review-lens:slice-diff',
  'semantic-merge:three-way',
  'semantic-merge:duplicate-sig-check',
  'ifc-sandbox:evaluate-rule-of-two',
  'mutation-gate:audit-oracle',
  'mutation-gate:generate-mutants',
  'doctor-dst:run-sim',
  'audit-ledger:verify',
]);

export const integrationsTools = {
  collab_mcp_hub(db, args) {
    if (args.action === 'snapshot') return buildMcpHubSnapshot(db);
    if (args.action === 'register') return { server: registerMcpServer(db, args) };
    if (args.action === 'remove') return removeMcpServer(db, args.id);
    if (args.action === 'import') return importDiscoveredMcpServers(db, { clientId: args.client_id || null });
    if (args.action === 'probe') return probeMcpServer(db, args.id);
    if (args.action === 'snippet') return generateClientSnippet(db, { clientId: args.client_id || 'antigravity', serverIds: args.server_ids || null });
    if (args.action === 'sync') {
      if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') {
        throw new Error('confirmed must be a strict boolean');
      }
      return syncMcpToClient(db, { clientId: args.client_id, serverIds: args.server_ids || null, confirmed: args.confirmed === true });
    }
    throw new Error(`Unsupported collab_mcp_hub action: ${args.action}`);
  },

  collab_mcp_find_tools(db, args) {
    return findMcpTools(db, { query: args.query || '', serverId: args.server_id || null, searchIn: args.search_in || 'both', limit: args.limit || 30 });
  },

  collab_mcp_call_tool(db, args, opts, signal, handleToolCall) {
    ensureKernelPacksBooted({ appRoot: APP_ROOT });
    if (args.server_id === 'collab-hub') {
      const metaDepth = Number(opts?._metaDepth || 0);
      const targetTool = String(args.tool_name || '').trim();
      if (targetTool === 'collab_mcp_call_tool' || metaDepth >= 2) {
        throw new Error('MCP_META_RECURSION_BLOCKED: Recursive collab_mcp_call_tool calls are forbidden');
      }
      if (opts?.profile || Array.isArray(opts?.allowlist)) {
        const allowedInProfile = new Set(getToolsForProfile(opts.profile || 'full', opts.allowlist || null).map((t) => t.name));
        if (!allowedInProfile.has(targetTool)) {
          throw Object.assign(
            new Error(`TOOL_NOT_ALLOWED_IN_PROFILE: Tool "${targetTool}" is disabled for profile="${opts.profile || 'custom'}"`),
            { code: 'TOOL_NOT_ALLOWED_IN_PROFILE' },
          );
        }
      }
      const targetArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
      if (opts?.fromMcpProtocol && opts?.allowOperatorMutations !== true && isMutatingToolCall(targetTool, targetArgs)) {
        throw Object.assign(
          new Error(`OPERATOR_AUTHORITY_REQUIRED: Mutating tool call "${targetTool}${targetArgs.action ? `.${targetArgs.action}` : ''}" cannot be self-proxied via collab_mcp_call_tool without operator authority`),
          { code: 'OPERATOR_AUTHORITY_REQUIRED' },
        );
      }
      return handleToolCall(db, targetTool, targetArgs, { ...opts, _metaDepth: metaDepth + 1 });
    }
    if (args.server_id === 'pack') {
      const capName = String(args.tool_name || '').trim();
      if (!SAFE_MCP_READONLY_PACK_CAPABILITIES.has(capName)) {
        throw new Error(`MCP_PACK_CAPABILITY_FORBIDDEN: Capability "${capName}" is privileged or unlisted and cannot be invoked over MCP`);
      }
      const safeArgs = { ...(args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) };
      delete safeArgs.db;
      delete safeArgs.source_db;
      const payload = capName === 'audit-ledger:verify'
        ? { db }
        : (capName === 'ifc-sandbox:evaluate-rule-of-two' ? { ...safeArgs, db } : safeArgs);
      return callCapability(capName, payload, { callerOrigin: 'mcp' });
    }
    return callMcpServerTool(db, { serverId: args.server_id, toolName: args.tool_name, toolArgs: args.arguments || {}, timeoutMs: args.timeout_ms || 15000 });
  },

  collab_skills_hub(db, args) {
    if (args.action === 'snapshot') return buildSkillsRulesSnapshot({ projectDir: args.project_dir || WORKSPACE_ROOT });
    if (args.action === 'guide') {
      return recommendSkillsAndGuides({
        query: args.query || '',
        topic: args.topic || '',
        projectDir: args.project_dir || WORKSPACE_ROOT,
        limit: args.limit ?? 10,
      });
    }
    if (args.action === 'sync_skill') {
      if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
      return syncSkillAcrossClients(db, { skillName: args.skill_name, sourceClient: args.source_client, targetClients: args.target_clients || [], confirmed: args.confirmed === true });
    }
    if (args.action === 'sync_rule') {
      if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
      return syncRuleAcrossTargets(db, { projectDir: args.project_dir || WORKSPACE_ROOT, sourceRuleId: args.source_rule_id || 'agents-md', targetRuleIds: args.target_rule_ids || [], confirmed: args.confirmed === true });
    }
    throw new Error(`Unsupported collab_skills_hub action: ${args.action}`);
  },
};
