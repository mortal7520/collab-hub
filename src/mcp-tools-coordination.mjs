import { cockpitTools } from './mcp-tools-cockpit.mjs';
import { fleetTools } from './mcp-tools-fleet.mjs';
import { taskControlTools } from './mcp-tools-task-control.mjs';

export const coordinationTools = {
  ...cockpitTools,
  ...fleetTools,
  ...taskControlTools,
};
