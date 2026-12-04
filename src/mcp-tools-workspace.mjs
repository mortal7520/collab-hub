import { projectMaterialTools } from './mcp-tools-project-material.mjs';
import { workflowTools } from './mcp-tools-workflows.mjs';

export const workspaceTools = {
  ...projectMaterialTools,
  ...workflowTools,
};
