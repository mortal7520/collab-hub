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

const splitCsv = (raw) => raw.split(',').map((s) => s.trim()).filter(Boolean);

export function startMcpStdioServer({ profile = null, allowlist = null, allowOperatorMutations = false, operatorPrincipal = null } = {}) {
  const argv = process.argv.slice(2);
  let reqProfile = profile, reqAllowlist = allowlist, principal = operatorPrincipal;
  let allowOp = Boolean(allowOperatorMutations || process.env.COLLAB_HUB_MCP_OPERATOR === '1');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i], eq = arg.indexOf('='), flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const val = eq >= 0 ? arg.slice(eq + 1) : (i + 1 < argv.length ? argv[i + 1] : null);
    if (flag === '--allow-operator-mutations') allowOp = true;
    else if (flag === '--profile') { reqProfile = val ?? ''; if (eq < 0 && val !== null) i += 1; }
    else if (flag === '--tools' && val !== null) { reqAllowlist = splitCsv(val); if (eq < 0) i += 1; }
    else if (flag === '--operator-principal' && val !== null) { principal = val; if (eq < 0) i += 1; }
  }
  const scope = resolveEffectiveMcpScope({
    serverMaxProfile: process.env.COLLAB_HUB_MCP_PROFILE, reqProfile,
    serverAllowlist: process.env.COLLAB_HUB_MCP_TOOLS !== undefined ? splitCsv(process.env.COLLAB_HUB_MCP_TOOLS) : null, reqAllowlist,
  });

  ensureRuntimeDirs();
  const db = openHubDb();
  const sessionState = { detectedHostMember: null, detectedClientName: '' };
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const activeControllers = new Map();
  const shutdown = () => {
    for (const ac of activeControllers.values()) try { ac.abort('server_shutdown'); } catch { /* ignore */ }
    activeControllers.clear();
    try { db.close(); } catch { /* ignore */ }
  };
  rl.on('close', shutdown);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { shutdown(); process.exit(0); });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    const resp = await handleMcpJsonRpcMessage(db, msg, {
      profile: scope.profile, allowlist: scope.allowlist, sessionState, activeControllers,
      allowOperatorMutations: allowOp, operatorPrincipal: principal,
    });
    if (resp !== null && resp !== undefined) send(resp);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) startMcpStdioServer();
