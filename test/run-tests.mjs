import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-tests-'));
try {
  const scratch = path.join(root, 'tmp');
  const home = path.join(root, 'home');
  const config = path.join(home, 'config');
  const cache = path.join(home, 'cache');
  for (const dir of [scratch, config, cache]) fs.mkdirSync(dir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(COLLAB_HUB_(?!TEST_)|COLLAB_SLOT_|WORKSWARM_|GIT_|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/i.test(name)));
  Object.assign(env, {
    COLLAB_HUB_HOME: path.join(root, 'runtime'),
    COLLAB_HUB_WORKSPACE: process.cwd(),
    COLLAB_HUB_EXTRA_ROOTS: root,
    COLLAB_HUB_MAIL_PORT: '0',
    HOME: home,
    USERPROFILE: home,
    APPDATA: config,
    LOCALAPPDATA: cache,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: home,
    XDG_DATA_HOME: home,
    GIT_AUTHOR_NAME: 'CollabHub Tests',
    GIT_AUTHOR_EMAIL: 'tests@collab-hub.local',
    GIT_COMMITTER_NAME: 'CollabHub Tests',
    GIT_COMMITTER_EMAIL: 'tests@collab-hub.local',
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
  });
  const args = process.argv.slice(2);
  // A file can come first, or follow -- when passing Node test options.
  const separator = args.indexOf('--');
  const hasFiles = (separator >= 0 && separator < args.length - 1) || (args.length > 0 && !args[0].startsWith('-'));
  const testArgs = hasFiles ? args : [...args, 'test/*.test.mjs'];
  const { status, error } = spawnSync(process.execPath, ['--test', ...testArgs], { env, stdio: 'inherit' });
  if (error) throw error;
  process.exitCode = status ?? 1;
} finally {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.warn(`Could not remove the test directory ${root}: ${error.message}`);
  }
}
