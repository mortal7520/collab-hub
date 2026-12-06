/**
 * CollabHub v9.0 — Cross-Platform Always-On Resident Service Planner & Installer
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { APP_ROOT, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const xmlEscape = (v) => String(v || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

function assertSafeSingleLineValue(v, fieldName) {
  const s = String(v ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error(`Unsafe control character in ${fieldName}`);
  return s;
}

const systemdEscape = (v) => `"${assertSafeSingleLineValue(v, 'systemd value').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

export function planAutostart({
  platform = process.platform, homedir = os.homedir(), nodeBin = process.execPath,
  cliEntry = path.join(PACKAGE_ROOT, 'bin', 'collab-hub.mjs'), appRoot = APP_ROOT,
  workspaceRoot = WORKSPACE_ROOT, port = DASHBOARD_PORT, taskName = 'CollabHubLocal',
} = {}) {
  const sNode = assertSafeSingleLineValue(nodeBin, 'nodeBin');
  const sCli = assertSafeSingleLineValue(cliEntry, 'cliEntry');
  const sApp = assertSafeSingleLineValue(appRoot, 'appRoot');
  const sWs = assertSafeSingleLineValue(workspaceRoot, 'workspaceRoot');
  const sTask = assertSafeSingleLineValue(taskName, 'taskName');
  const sPort = Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535 ? Number(port) : DASHBOARD_PORT;
  const logDir = path.join(sApp, 'logs');

  if (platform === 'darwin') {
    const label = 'io.github.mortal7520.collab-hub';
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key><array><string>${xmlEscape(sNode)}</string><string>${xmlEscape(sCli)}</string><string>start</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>COLLAB_HUB_HOME</key><string>${xmlEscape(sApp)}</string>
    <key>COLLAB_HUB_WORKSPACE</key><string>${xmlEscape(sWs)}</string>
    <key>COLLAB_HUB_PORT</key><string>${xmlEscape(String(sPort))}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(logDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(logDir, 'launchd.err.log'))}</string>
</dict>
</plist>
`;
    return { platform: 'darwin', manager: 'launchd', service_id: label, file_path: path.join(homedir, 'Library', 'LaunchAgents', `${label}.plist`), log_dir: logDir, content };
  }

  if (platform === 'linux') {
    const unitName = 'collab-hub.service';
    const content = `[Unit]\nDescription=CollabHub Multi-Agent Mission Control\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${systemdEscape(sNode)} ${systemdEscape(sCli)} start\nEnvironment=COLLAB_HUB_HOME=${systemdEscape(sApp)}\nEnvironment=COLLAB_HUB_WORKSPACE=${systemdEscape(sWs)}\nEnvironment=COLLAB_HUB_PORT=${sPort}\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=default.target\n`;
    return { platform: 'linux', manager: 'systemd-user', service_id: unitName, file_path: path.join(homedir, '.config', 'systemd', 'user', unitName), log_dir: logDir, content };
  }

  const tr = `"${sNode}" "${sCli}" start --port ${sPort}`;
  return {
    platform: 'win32', manager: 'schtasks', service_id: sTask, file_path: null,
    command_args: ['/Create', '/TN', sTask, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TR', tr],
    preview: `schtasks /Create /TN ${sTask} /SC ONLOGON /RL LIMITED /TR ${tr}`,
  };
}

export async function getAutostartStatus(opts = {}) {
  const plan = planAutostart(opts);
  if (plan.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('schtasks.exe', ['/Query', '/TN', plan.service_id, '/FO', 'LIST'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      return { ...plan, installed: true, active: /Status:\s*Running/i.test(stdout) || /正在运行/.test(stdout) };
    } catch { return { ...plan, installed: false, active: false }; }
  }
  const installed = Boolean(plan.file_path && fs.existsSync(plan.file_path));
  let active = false;
  if (installed && plan.platform === 'linux') {
    try { active = (await execFileAsync('systemctl', ['--user', 'is-active', plan.service_id], { encoding: 'utf8', timeout: 3000 })).stdout.trim() === 'active'; }
    catch { /* ignore probe failure */ }
  } else if (installed && plan.platform === 'darwin') {
    try { active = (await execFileAsync('launchctl', ['list'], { encoding: 'utf8', timeout: 3000 })).stdout.includes(plan.service_id); }
    catch { /* ignore probe failure */ }
  }
  return { ...plan, installed, active };
}

export async function installAutostart({ confirmed = false, force = false, ...opts } = {}) {
  const status = await getAutostartStatus(opts);
  if (confirmed !== true) {
    return { mode: 'dry_run', applied: false, already_installed: status.installed, plan: status, hint: 'Pass confirmed: true (or `--confirm`) to install OS user-level autostart.' };
  }
  if (status.platform === 'win32') {
    if (status.installed && !force) {
      return { mode: 'preserved_existing', applied: false, already_installed: true, plan: status, message: `Existing Windows Scheduled Task "${status.service_id}" preserved (pass force: true to replace).` };
    }
    await execFileAsync('schtasks.exe', force ? [...status.command_args, '/F'] : status.command_args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return { mode: 'applied', applied: true, plan: await getAutostartStatus(opts) };
  }
  if (status.log_dir) fs.mkdirSync(status.log_dir, { recursive: true });
  fs.mkdirSync(path.dirname(status.file_path), { recursive: true });
  if (fs.existsSync(status.file_path) && !force) fs.copyFileSync(status.file_path, `${status.file_path}.bak.${Date.now()}`);
  fs.writeFileSync(status.file_path, status.content, 'utf8');

  const warnings = [];
  if (status.platform === 'darwin') {
    await execFileAsync('launchctl', ['unload', status.file_path], { timeout: 3000 }).catch(() => null);
    try { await execFileAsync('launchctl', ['load', '-w', status.file_path], { timeout: 4000 }); }
    catch (err) { warnings.push(`launchctl load failed: ${err.message || err}`); }
  } else if (status.platform === 'linux') {
    try {
      await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 3000 });
      await execFileAsync('systemctl', ['--user', 'enable', '--now', status.service_id], { timeout: 4000 });
    } catch (err) { warnings.push(`systemctl enable failed: ${err.message || err}`); }
  }
  return { mode: 'applied', applied: true, ...(warnings.length ? { activation_warning: warnings.join('; ') } : {}), plan: await getAutostartStatus(opts) };
}

export async function removeAutostart({ confirmed = false, ...opts } = {}) {
  const status = await getAutostartStatus(opts);
  if (confirmed !== true) return { mode: 'dry_run', removed: false, plan: status };
  if (status.platform === 'win32') {
    await execFileAsync('schtasks.exe', ['/Delete', '/TN', status.service_id, '/F'], { timeout: 4000, windowsHide: true }).catch(() => null);
    return { mode: 'removed', removed: true, service_id: status.service_id };
  }
  if (status.platform === 'darwin' && status.file_path) await execFileAsync('launchctl', ['unload', status.file_path], { timeout: 3000 }).catch(() => null);
  else if (status.platform === 'linux') await execFileAsync('systemctl', ['--user', 'disable', '--now', status.service_id], { timeout: 3000 }).catch(() => null);
  if (status.file_path && fs.existsSync(status.file_path)) fs.unlinkSync(status.file_path);
  return { mode: 'removed', removed: true, file_path: status.file_path };
}
