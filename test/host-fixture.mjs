import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { REPO_ROOT, sha256Hex } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';

// Isolated installation. The test runner plays a single fixed operator; no
// environment overrides, real account actions, or changes to live records.
export function hostFixture(t, actions = ['merge_worktree']) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-operator-')));
  const db = openDb(path.join(dir, 'data', 'v10.db'));
  const { username, uid } = os.userInfo();
  const entry = process.argv[1];
  const config = path.join(REPO_ROOT, 'core', 'gates.mjs');
  const files = [{ path: config, sha256: sha256Hex(fs.readFileSync(config)) }];
  const hosts = actions.map(action => ({ action, entry, nodeArgs: process.execArgv, sha256: sha256Hex(fs.readFileSync(entry)), files }));
  const policy = { username, uid, database: db.prepare('PRAGMA database_list').get().file, node: process.execPath, release: REPO_ROOT, hosts };
  const file = path.join(dir, 'local', 'delivery-hosts.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(path.join(dir, 'local', 'dashboard-release.txt'), path.basename(path.dirname(REPO_ROOT)));
  const install = () => fs.writeFileSync(file, JSON.stringify(policy));
  install();
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function route(repoDir, branchName, fastForward = false) {
    hosts[0].routes = [{name: 'fixture', repoDir: fs.realpathSync.native(repoDir), branchName, baseRef: 'main', fastForward}];
    install();
    return { routeName: 'fixture' };
  }
  return { db, policy, install, dir, route };
}
