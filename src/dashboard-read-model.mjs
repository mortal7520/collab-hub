import { createDashboardProbes } from './dashboard-probes.mjs';
import { createDashboardStatusRoutes } from './dashboard-status-routes.mjs';
import { createDashboardOverviewRoutes } from './dashboard-overview-routes.mjs';

export { PROBE_MIN_INTERVAL_MS } from './dashboard-probes.mjs';

export function createDashboardReadModel(db, options) {
  const probes = createDashboardProbes(db, options);
  return {
    routes: {
      ...createDashboardStatusRoutes(db, options, probes),
      ...createDashboardOverviewRoutes(db, options, probes),
    },
    getCachedCass: probes.getCachedCass,
  };
}
