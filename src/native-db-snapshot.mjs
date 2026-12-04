import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BACKUP_SCRIPT = [
  "import { DatabaseSync, backup } from 'node:sqlite';",
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
  "const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-ro-'));",
  "const file = path.join(directory, 'snapshot.sqlite');",
  "try {",
  "  await backup(db, file);",
  "  console.log(JSON.stringify(file));",
  "} catch (error) {",
  "  fs.rmSync(file, { force: true });",
  "  fs.rmdirSync(directory);",
  "  throw error;",
  "} finally { db.close(); }",
].join('\n');

function run(command, args, timeout) {
  const { NODE_OPTIONS: _options, NODE_PATH: _modules, ...env } = process.env;
  const reply = spawnSync(command, args, { encoding: 'utf8', env, timeout, maxBuffer: 256 * 1024 });
  if (reply.error) throw reply.error;
  if (reply.status !== 0) throw new Error(reply.stderr?.trim() || command + ' exited with ' + reply.status);
  return reply.stdout.trim();
}

export function createWslNativeDbSnapshot(backingPath) {
  if (process.platform !== 'linux' || !os.release().toLowerCase().includes('microsoft')) return null;
  const source = run('wslpath', ['-w', backingPath], 2000);
  if (!/^[a-z]:\\/i.test(source)) return null;
  const executable = process.env.COLLAB_HUB_WINDOWS_NODE ||
    (fs.existsSync('/mnt/c/Program Files/nodejs/node.exe') ? '/mnt/c/Program Files/nodejs/node.exe' : 'node.exe');
  const reply = run(executable, ['--input-type=module', '-e', BACKUP_SCRIPT, source], 20000);
  const file = run('wslpath', ['-u', JSON.parse(reply)], 2000);
  const directory = path.dirname(file);
  if (path.basename(file) !== 'snapshot.sqlite' || !path.basename(directory).startsWith('collabhub-ro-')) {
    throw new Error('Windows reader returned an invalid temporary snapshot path');
  }
  let disposed = false;
  return {
    file,
    dispose() {
      if (disposed) return;
      fs.rmSync(file, { force: true });
      fs.rmdirSync(directory);
      disposed = true;
    },
  };
}
