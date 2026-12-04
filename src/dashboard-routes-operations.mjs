import { createDashboardHealthRoutes } from './dashboard-routes-health.mjs';
import { createDashboardAgentRoutes } from './dashboard-routes-agents.mjs';
import { createDashboardProjectRoutes } from './dashboard-routes-project.mjs';
import { createDashboardToolkitRoutes } from './dashboard-routes-toolkit.mjs';

export function createDashboardOperationsRoutes(db, deps) {
  return {
    ...createDashboardHealthRoutes(db, deps),
    ...createDashboardAgentRoutes(db, deps),
    ...createDashboardProjectRoutes(db, deps),
    ...createDashboardToolkitRoutes(db, deps),
  };
}
