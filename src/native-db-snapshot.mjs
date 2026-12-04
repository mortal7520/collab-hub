import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BACKUP_SCRIPT = [
  "import { DatabaseSync, backup } from 'node:sqlite';",
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
  "const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-ro-'));",
  "const file = path.join(directory, 'snapshot.sqlite');",
  "try {",
  "  db.exec('PRAGMA busy_timeout = 500');",
  "  await backup(db, file, { rate: 2147483647 });",
  "  console.log(JSON.stringify(file));",
  "} catch (error) {",
  "  for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });",
  "  fs.rmdirSync(directory);",
  "  throw error;",
  "} finally { db.close(); }",
].join('\n');

async function run(command, args, timeout) {
  const { NODE_OPTIONS: _options, NODE_PATH: _modules, ...env } = process.env;
  const { stdout } = await execFileAsync(command, args, { encoding: 'utf8', env, timeout, maxBuffer: 256 * 1024 });
  return stdout.trim();
}

export async function createWslNativeDbSnapshot(backingPath) {
  if (process.platform !== 'linux' || !os.release().toLowerCase().includes('microsoft')) return null;
  const source = await run('wslpath', ['-w', backingPath], 2000);
  if (!/^[a-z]:\\/i.test(source)) return null;
  const executable = process.env.COLLAB_HUB_WINDOWS_NODE ||
    (fs.existsSync('/mnt/c/Program Files/nodejs/node.exe') ? '/mnt/c/Program Files/nodejs/node.exe' : 'node.exe');
  const reply = await run(executable, ['--input-type=module', '-e', BACKUP_SCRIPT, source], 5000);
  const file = await run('wslpath', ['-u', JSON.parse(reply)], 2000);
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
