import { teamworkTools } from './mcp-tools-teamwork.mjs';
import { governanceTools } from './mcp-tools-governance.mjs';

export const collaborationTools = {
  ...teamworkTools,
  ...governanceTools,
};
