import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDashboardProcess } from './dashboard-process.mjs';

// Both entrypoints use the same persistent database, router and shutdown lifecycle.
import { createCollabHub } from './dashboard.mjs';
export { createCollabHub as createCollabHubV6Server };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const canary = process.argv.includes('--canary');
  await startDashboardProcess((options) => createCollabHub({
    ...options,
    autoPoll: !canary,
    triggers: !canary,
    webhooks: !canary,
    cassRefresh: !canary,
    enableWorktreeWatcher: !canary,
  }), { json: process.argv.includes('--json'), probeMembers: !canary });
}
