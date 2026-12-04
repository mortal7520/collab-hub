import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { ensureRuntimeDirs } from './config.mjs';
import { openHubDb } from './db.mjs';
import { resolveEffectiveMcpScope } from './mcp-catalog.mjs';
import { handleMcpJsonRpcMessage } from './mcp-json-rpc.mjs';

export { MCP_APP_RESOURCES, TOOLS, MCP_PROFILES, MCP_PROFILE_NAMES, getToolsForProfile, resolveEffectiveMcpScope } from './mcp-catalog.mjs';
export { isMutatingToolCall } from './mcp-tool-policy.mjs';
export { handleToolCall } from './mcp-tool-dispatch.mjs';
export { handleMcpJsonRpcMessage } from './mcp-json-rpc.mjs';

export function startMcpStdioServer({ profile = null, allowlist = null, allowOperatorMutations = false, operatorPrincipal = null } = {}) {
  const argv = process.argv.slice(2);
  let resolvedProfile = profile;
  let resolvedAllow = allowlist;
  let resolvedAllowOperator = Boolean(allowOperatorMutations || process.env.COLLAB_HUB_MCP_OPERATOR === '1');
  let resolvedPrincipal = operatorPrincipal;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') {
      resolvedProfile = i + 1 < argv.length ? argv[++i] : '';
    } else if (arg.startsWith('--profile=')) {
      resolvedProfile = arg.slice('--profile='.length);
    } else if (arg === '--tools' && i + 1 < argv.length) {
      resolvedAllow = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--tools=')) {
      resolvedAllow = arg.slice('--tools='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--allow-operator-mutations') {
      resolvedAllowOperator = true;
    } else if (arg === '--operator-principal' && i + 1 < argv.length) {
      resolvedPrincipal = argv[++i];
    } else if (arg.startsWith('--operator-principal=')) {
      resolvedPrincipal = arg.slice('--operator-principal='.length);
    }
  }
  const envTools = process.env.COLLAB_HUB_MCP_TOOLS !== undefined
    ? process.env.COLLAB_HUB_MCP_TOOLS.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const effectiveScope = resolveEffectiveMcpScope({
    serverMaxProfile: process.env.COLLAB_HUB_MCP_PROFILE,
    reqProfile: resolvedProfile,
    serverAllowlist: envTools,
    reqAllowlist: resolvedAllow,
  });
  resolvedProfile = effectiveScope.profile;
  resolvedAllow = effectiveScope.allowlist;

  ensureRuntimeDirs();
  const db = openHubDb();
  const sessionState = { detectedHostMember: null, detectedClientName: '', cancelledIds: new Set() };
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const activeControllers = new Map();

  const shutdown = () => {
    for (const ac of activeControllers.values()) {
      try { ac.abort('server_shutdown'); } catch {}
    }
    activeControllers.clear();
    try { db.close(); } catch {}
  };
  rl.on('close', shutdown);
  process.on('SIGINT', () => { shutdown(); process.exit(0); });
  process.on('SIGTERM', () => { shutdown(); process.exit(0); });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const resp = await handleMcpJsonRpcMessage(db, msg, {
      profile: resolvedProfile,
      allowlist: resolvedAllow,
      sessionState,
      activeControllers,
      allowOperatorMutations: resolvedAllowOperator,
      operatorPrincipal: resolvedPrincipal,
    });
    if (resp !== null && resp !== undefined) send(resp);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startMcpStdioServer();
}
