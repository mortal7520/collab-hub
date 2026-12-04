import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAutostartStatus, installAutostart, removeAutostart } from './autostart.mjs';
import { DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';
import { openTerminalDbReadOnly } from './db.mjs';
import { buildGlanceState, runHudCli } from './hud.mjs';
import { installNativePlugins } from './plugin-installer.mjs';
import { applySetup, planSetup } from './setup.mjs';
import { startInteractiveTui } from './tui.mjs';

export const commands = {
  async session({ db, flag, flags, positionals }) {
    const { runSessionClient } = await import('./session-client.mjs');
    const dir = flag('dir');
    const checkLogin=flags['check-login']===true;
    if(checkLogin && (!['providers','capabilities'].includes(positionals[0] || 'providers') || flag('surface','cli')!=='cli')) {
      throw new Error('--check-login requires session providers on the CLI surface');
    }
    let packet;
    const withContext = flags['context-stdin'] === true;
    if (withContext && !['create','resume','continue'].includes(positionals[0])) throw new Error('--context-stdin requires session create or resume');
    if (positionals[0] === 'review' || withContext) {
      if (process.stdin.isTTY) throw new Error(withContext ? 'Pipe a JSON object with stable and dynamic strings into stdin' : 'Pipe a JSON object with spec, diff and evidence into session review');
      const { MAX_PROMPT_BYTES } = await import('./config.mjs');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > MAX_PROMPT_BYTES) throw new Error('Session input exceeds the prompt limit');
        chunks.push(chunk);
      }
      packet = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    }
    const result = await runSessionClient(db, {
      review_packet: withContext ? undefined : packet, turn_context: withContext ? packet : undefined,
      check_login: checkLogin, retry_before_send: flags['retry-before-send'] === true,
      provider_stopped: flags['provider-stopped'] === true,
      outcome: flag('outcome') ?? undefined, note: flag('note') ?? undefined,
      action: positionals[0] || 'providers',
      provider: flag('provider') ?? undefined, project_dir: dir && !path.isAbsolute(dir) ? path.resolve(dir) : dir,
      session_id: flag('session-id') ?? undefined, prompt: flag('prompt'),
      runtime: flag('runtime', 'native'), surface: flag('surface', 'cli'),
      request_id: flag('request-id'), approval_id: flag('approval'), intent: flag('intent', 'review'),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
  },
  async tui({ db, flag, flags }) {
    await startInteractiveTui(db, {
      demo: Boolean(flags.demo),
      fps: Number(flag('fps', '8')),
      width: flag('width') ? Number(flag('width')) : undefined,
      height: flag('height') ? Number(flag('height')) : undefined,
      projectDir: flag('dir') || WORKSPACE_ROOT,
      reopenDb: openTerminalDbReadOnly,
    });
  },
  async hud({ db, flag, flags }) {
    const hud = await runHudCli(db, {
      format: flag('format', 'statusline'),
      watch: Boolean(flags.watch),
      intervalMs: Number(flag('interval', '250')),
      width: flag('width') ? Number(flag('width')) : undefined,
      reopenDb: openTerminalDbReadOnly,
    });
    await hud.done;
  },
  glance({ db, flag, flags }) {
    const res = buildGlanceState(db);
    if (flags.json === true || flag('format') === 'json') {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.compact_text);
    }
  },
  async cockpit({ cmd, flag, flags }) {
    const targetPort = Number(flag('port', String(DASHBOARD_PORT))) || DASHBOARD_PORT;
    const baseUrl = `http://${DASHBOARD_HOST}:${targetPort}`;
    const isDock = flags.dock === true || cmd === 'cockpit';
    const targetUrl = isDock ? `${baseUrl}/cockpit?mode=dock` : baseUrl;
    const checkAlive = async () => {
      try {
        const r = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(900) });
        return r.ok;
      } catch { return false; }
    };
    let alive = await checkAlive();
    if (!alive && !flags['no-start']) {
      const child = spawn(process.execPath, [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/collab-hub.mjs'), 'start', '--port', String(targetPort)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      for (let i = 0; i < 15; i += 1) {
        await new Promise((r) => setTimeout(r, 200));
        alive = await checkAlive();
        if (alive) break;
      }
    }
    const trySpawn = (exe, args) => {
      try {
        const p = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
        p.unref();
        return true;
      } catch { return false; }
    };
    if (flags.split === true) {
      const cliSelf = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/collab-hub.mjs');
      let splitMode = 'manual';
      if (process.platform === 'win32') {
        if (trySpawn('wt.exe', ['-w', '0', 'sp', '-V', '-s', '0.28', process.execPath, cliSelf, 'hud', '--watch'])) {
          splitMode = 'windows-terminal-split';
        }
      } else if (process.env.TMUX) {
        if (trySpawn('tmux', ['split-window', '-h', '-l', '36', '-d', `${process.execPath} "${cliSelf}" hud --watch`])) {
          splitMode = 'tmux-sidebar';
        }
      }
      console.log(JSON.stringify({ ok: true, daemon_online: alive, url: targetUrl, mode: 'split-hud', launcher: splitMode }, null, 2));
    } else {
      let launcher = 'manual';
      if (!flags['no-launch']) {
        if (process.platform === 'win32') {
          const edge = [
            path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          ].find((p) => fs.existsSync(p));
          const chrome = [
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ].find((p) => fs.existsSync(p));
          const browserExe = chrome || edge;
          if (browserExe && isDock && trySpawn(browserExe, [`--app=${targetUrl}`, '--window-size=440,860'])) {
            launcher = path.basename(browserExe) + ' --app';
            if (flags.pin === true) {
              const psPin = `Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);'; for($i=0;$i -lt 16;$i++){ $p = Get-Process | Where-Object { $_.MainWindowTitle -like '*CollabHub*' } | Select-Object -First 1; if($p -and $p.MainWindowHandle -ne 0){ [N.W]::SetWindowPos($p.MainWindowHandle, [IntPtr](-1), 0, 0, 0, 0, 3); break }; Start-Sleep -Milliseconds 400 }`;
              trySpawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psPin]);
              launcher += ' --pin-topmost';
            }
          } else {
            trySpawn('cmd.exe', ['/c', 'start', '', targetUrl]);
            launcher = 'shell-open';
          }
        } else if (process.platform === 'darwin') {
          trySpawn('open', [targetUrl]);
          launcher = 'open';
        } else {
          trySpawn('xdg-open', [targetUrl]);
          launcher = 'xdg-open';
        }
      }
      console.log(JSON.stringify({ ok: true, daemon_online: alive, url: targetUrl, mode: isDock ? 'resident-dock' : 'workbench', launcher }, null, 2));
    }
  },
  async autostart({ flags, positionals }) {
    const sub = positionals[0] || 'status';
    if (sub === 'status') console.log(JSON.stringify(await getAutostartStatus(), null, 2));
    else if (sub === 'install') console.log(JSON.stringify(await installAutostart({ confirmed: flags.confirm === true, force: flags.force === true }), null, 2));
    else if (sub === 'remove') console.log(JSON.stringify(await removeAutostart({ confirmed: flags.confirm === true }), null, 2));
    else throw new Error(`Unknown autostart subcommand "${sub}". Use: status | install | remove`);
  },
  async setup({ db, flag, flags }) {
    const profile = flag('profile', 'cockpit');
    const clients = flag('clients') ? String(flag('clients')).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const installHud = flags['no-hud'] !== true;
    const installHooks = flags['no-hooks'] !== true;
    const hydrateWorkspace = flags.bootstrap === true;
    const regClis = flags['no-clis'] !== true;
    const out = flags.confirm === true
      ? await applySetup(db, {
        profile, clients, installClaudeStatusLine: installHud, installHooks, hydrateWorkspace, registerLocalClis: regClis, confirmed: true,
      })
      : await planSetup(db, {
        profile, clients, installClaudeStatusLine: installHud, installHooks, registerLocalClis: regClis,
      });
    if (flags.autostart === true && flags.confirm === true) {
      out.autostart = await installAutostart({ confirmed: true, force: flags.force === true });
    }
    console.log(JSON.stringify(out, null, 2));
  },
  'install-plugins'({ flag, flags }) {
    const ides = flag('ides') ? String(flag('ides')).split(',').map((s) => s.trim()).filter(Boolean) : null;
    console.log(JSON.stringify(installNativePlugins({ confirmed: flags.confirm === true, ides }), null, 2));
  },
};
