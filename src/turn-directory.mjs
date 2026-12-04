import fs from 'node:fs';
import path from 'node:path';

// Retain the directory identity so a child replacing its scratch directory
// cannot redirect cleanup to a different directory.
export function privateTurnDirectory(parent) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(parent), '.collabhub-tmp-'));
  const identity = fs.lstatSync(directory, { bigint: true });
  function removeTemp() {
    try {
      const current = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (current?.isDirectory() && current.ino === identity.ino && current.dev === identity.dev) {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
      }
    } catch (error) {
      process.emitWarning(`Could not clean CLI temporary directory ${directory}: ${error.message}`);
    }
  }
  try {
    fs.writeFileSync(path.join(directory, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (error) {
    removeTemp();
    throw error;
  }
  return { directory, removeTemp };
}
