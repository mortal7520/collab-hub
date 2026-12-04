import { spawn } from 'node:child_process';

export function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer.unref();
    } catch { /* fallback below */ }
    try { child.kill(); } catch {}
    return;
  }
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    setTimeout(() => {
      if (child.exitCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
    }, 800).unref();
  }
  try { child.kill('SIGKILL'); } catch {}
}
