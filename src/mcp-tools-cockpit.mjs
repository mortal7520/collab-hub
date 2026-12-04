import { WORKSPACE_ROOT } from './config.mjs';
import { buildCockpitSnapshot } from './cockpit-snapshot.mjs';

export const cockpitTools = {
  collab_cockpit_state(db, args) {
    return buildCockpitSnapshot(db, { tab: args.tab || 'radar', projectDir: args.project_dir || WORKSPACE_ROOT });
  },
  collab_cockpit(...args) { return cockpitTools.collab_cockpit_state(...args); },
};
