import fs from 'node:fs';

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    if (process.platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
        const closeIdx = stat.lastIndexOf(')');
        if (closeIdx >= 0) {
          const st = stat.slice(closeIdx + 1).trim().charAt(0);
          if (st === 'Z' || st === 'X') return false;
        }
      } catch { /* kill remains authoritative if procfs is unavailable */ }
    }
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isLockOwnerActive(metadata, modifiedAtMs) {
  const pid = Number(metadata?.pid);
  if (metadata?.released === true) return false;
  if (Number.isInteger(pid) && pid > 0) return isPidAlive(pid);
  return Date.now() - modifiedAtMs <= 30_000;
}
