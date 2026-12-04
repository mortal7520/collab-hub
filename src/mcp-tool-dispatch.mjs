import { ensureKernelPacksInitialized } from './kernel/index.mjs';
import { coordinationTools } from './mcp-tools-coordination.mjs';
import { workspaceTools } from './mcp-tools-workspace.mjs';
import { integrationsTools } from './mcp-tools-integrations.mjs';
import { collaborationTools } from './mcp-tools-collaboration.mjs';
import { qualityTools } from './mcp-tools-quality.mjs';
import { approvalsTools } from './mcp-tools-approvals.mjs';

const handlers = new Map(Object.entries({
  ...coordinationTools, ...workspaceTools, ...integrationsTools,
  ...collaborationTools, ...qualityTools, ...approvalsTools,
}));

export async function handleToolCall(db, name, args = {}, opts = {}) {
  const signal = opts?.signal || null;
  signal?.throwIfAborted?.();
  ensureKernelPacksInitialized({ db });
  const handler = handlers.get(name);
  if (!handler) throw new Error('Unknown collab-hub tool: ' + name);
  return handler(db, args, opts, signal, handleToolCall);
}
