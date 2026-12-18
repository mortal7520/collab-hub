import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { openDb } from '../core/db.mjs';

export function hostFixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-operator-')));
  const db = openDb(path.join(dir, 'data', 'v10.db'));
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir };
}
