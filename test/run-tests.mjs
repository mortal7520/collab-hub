import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-tests-'));
try {
  const scratch = path.join(root, 'tmp');
  fs.mkdirSync(scratch);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(COLLAB_HUB_(?!TEST_)|WORKSWARM_)/i.test(name)));
  Object.assign(env, {
    COLLAB_HUB_HOME: path.join(root, 'runtime'),
    COLLAB_HUB_WORKSPACE: process.cwd(),
    COLLAB_HUB_EXTRA_ROOTS: root,
    COLLAB_HUB_MAIL_PORT: '0',
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
  });
  const { status, error } = spawnSync(process.execPath,
    ['--test', ...process.argv.slice(2), 'test/*.test.mjs'], { env, stdio: 'inherit' });
  if (error) throw error;
  process.exitCode = status ?? 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
