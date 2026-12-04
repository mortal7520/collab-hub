import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('command help exits before starting a service or opening the operator ledger', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-cli-help-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const appRoot = path.join(dir, 'runtime');
  const dbPath = path.join(appRoot, 'data', 'hub.db');
  const bin = fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, COLLAB_HUB_APP_ROOT: appRoot, COLLAB_HUB_DB_PATH: dbPath,
      COLLAB_HUB_WORKSPACE_ROOT: dir, COLLAB_HUB_POLICY_PATH: path.join(dir, 'policy.json'),
      COLLAB_HUB_INTEGRATIONS_PATH: path.join(dir, 'integrations.json') },
  });
  const reference = run('--help');
  assert.equal(reference.status, 0);
  for (const args of [['govern', 'pause', '--help'], ['start', '--port', '0', '-h'], ['init', '--help']]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stdout, reference.stdout);
    assert.equal(fs.existsSync(appRoot), false);
  }
  const literalValue = run('compress', '--text', '-h');
  assert.equal(literalValue.status, 0, literalValue.stderr);
  assert.equal(JSON.parse(literalValue.stdout).text, '-h');
  const afterSeparator = run('compress', '--text=--help', '--', '--help');
  assert.equal(afterSeparator.status, 0, afterSeparator.stderr);
  assert.equal(JSON.parse(afterSeparator.stdout).text, '--help');
});
