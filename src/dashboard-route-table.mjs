import { createDashboardIntegrationsRoutes } from './dashboard-routes-integrations.mjs';
import { createDashboardOperationsRoutes } from './dashboard-routes-operations.mjs';
import { createDashboardWorktreesRoutes } from './dashboard-routes-worktrees.mjs';
import { createDashboardTasksRoutes } from './dashboard-routes-tasks.mjs';

export function buildDashboardRouteTable(db, readModel, stream, routeOptions) {
  return new Map(Object.entries({
    ...readModel.routes,
    ...createDashboardIntegrationsRoutes(db, routeOptions),
    ...createDashboardWorktreesRoutes(db, routeOptions),
    ...createDashboardTasksRoutes(db, routeOptions),
    ...createDashboardOperationsRoutes(db, routeOptions),
    'GET /api/events/stream': stream.subscribe,
    'GET /api/events': stream.recentEvents,
  }));
}

export { handleDashboardTaskRead } from './dashboard-routes-tasks.mjs';
