import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSub, splitCsv } from './cli-args.mjs';
import { DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';
import { openHubDb, openTerminalDbReadOnly } from './db.mjs';

const mod = (name) => import(`./${name}.mjs`);
const sub = (name, group, def, build) => async (ctx) => runSub(group, ctx.positionals[0] || def, build(await mod(name), ctx));
const cliBin = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/collab-hub.mjs');
const trySpawn = (exe, args) => { try { spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref(); return true; } catch { return false; } };

export const commands = {
  room: sub('room-ops', 'room', 'list', ({ roomOps }, { db, flag, flags, positionals }) => {
    const roomId = flag('room') || positionals[1];
    return {
      create: () => roomOps.create(db, {
        name: positionals[1] || flag('name'), goal: flag('goal', ''), project_dir: flag('dir') || null, write_agent_pointers: flags['no-pointers'] !== true,
        agents: flag('agents') ? splitCsv(flag('agents')) : ['agy', 'codex', 'claude', 'dsh', 'muse'], create_git_repo: flags['no-git'] !== true,
        auto_register_clis: splitCsv(flag('cli')), launch_apps: splitCsv(flag('launch')), confirmed: flags.confirm === true,
      }, { workspaceRoot: flag('root') || WORKSPACE_ROOT }),
      list: () => roomOps.list(db),
      status: () => roomOps.status(db, positionals[1] || flag('room') || flag('id')),
      claim: () => roomOps.claim(db, { room_id: roomId, path_glob: flag('path') || positionals[2], owner_agent: flag('agent') || flag('owner') || positionals[3], ttl_minutes: Number(flag('ttl', '30')), notes: flag('notes', '') }, { projectDir: false, alias: false, scope: false, spread: false }),
      renew: () => roomOps.renew(db, { claim_id: flag('claim') || positionals[1], owner_agent: flag('agent') || null, ttl_minutes: Number(flag('ttl', '30')) }, { alias: false, scope: false }),
      release: () => roomOps.release(db, { claim_id: flag('claim') || null, room_id: flag('room') || null, path_glob: flag('path') || null, owner_agent: flag('agent') || null }, { projectDir: false, alias: false, scope: false }),
      log: () => roomOps.log(db, { room_id: roomId, actor: flag('actor', 'cli'), kind: flag('kind', 'note'), message: flag('message') || positionals.slice(2).join(' ') }, { projectDir: false }),
      stage: () => roomOps.stage(db, { room_id: roomId, agent: flag('agent') || positionals[2], rel_path: flag('file') || positionals[3], content: flag('content') || (flag('src-file') ? fs.readFileSync(flag('src-file'), 'utf8') : ''), overwrite: flags['no-overwrite'] !== true }),
      promote: () => roomOps.promote(db, { room_id: roomId, agent: flag('agent') || positionals[2], rel_path: flag('file') || positionals[3], dest_rel_path: flag('dest') || null, task_scope: flag('scope', ''), confirmed: flags.confirm === true, approval_id: flag('approval') || null }, { projectDir: false }),
      'reconcile-stale': () => roomOps.reconcileStale(db),
    };
  }),
  handoff: async ({ db, flag, flags }) => (await mod('handoff-pack')).buildHandoffPack(db, { projectDir: flag('dir') || WORKSPACE_ROOT, roomId: flag('room') || null, targetMember: flag('member') || null, saveArtifact: Boolean(flags.save) }),
  consensus: sub('consensus', 'consensus', 'list', (c, { db, flag, flags, positionals }) => {
    const roundId = flag('round') || positionals[1];
    return {
      list: () => ({ rounds: c.listConsensusRounds(db, { roomId: flag('room') || null }) }),
      create: () => c.createConsensusRound(db, { roomId: flag('room') || null, topic: flag('topic') || positionals.slice(1).join(' '), autoDispatch: Boolean(flags.dispatch) }),
      vote: () => ({ round: c.recordConsensusVote(db, { roundId, member: flag('member'), stance: flag('stance'), confidence: Number(flag('confidence', '0.85')), rationale: flag('rationale', '') }) }),
      sync: () => c.syncConsensusVotesFromTasks(db, roundId, { poll: Boolean(flags.poll), waitSec: Number(flag('wait', '0')), autoSynthesize: Boolean(flags['auto-synthesize']) }),
      synthesize: () => ({ round: c.synthesizeConsensus(db, roundId) }),
    };
  }),
  artifacts: sub('artifacts', 'artifacts', 'list', (a, { db, flag, positionals }) => ({
    list: () => ({ artifacts: a.listArtifacts(db, { roomId: flag('room') || null }) }),
    get: () => ({ artifact: a.getArtifact(db, positionals[1] || flag('id')) }),
    put: () => ({ artifact: a.putArtifact(db, { roomId: flag('room') || null, name: flag('name') || positionals[1], content: flag('content') || fs.readFileSync(flag('file'), 'utf8'), author: flag('author', 'cli') }) }),
    delete: () => a.deleteArtifact(db, positionals[1] || flag('id')),
    prune: () => a.pruneExpiredArtifacts(db),
  })),
  inbox: async ({ db, flag }) => (await mod('collab-v4')).buildReviewInbox(db, { projectDir: flag('dir') || process.cwd() }),
  async steer({ db, flag, positionals }) {
    const { addSteeringNote, computeSteeringIdempotencyKey } = await mod('collab-v4');
    const idempotencyKey = flag('idempotency-key') || `cli_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const expectedSteeringId = computeSteeringIdempotencyKey(idempotencyKey);
    const payload = { task_id: flag('task') || null, room_id: flag('room') || null, priority: flag('priority', 'high'), instruction: flag('instruction') || positionals.join(' '), idempotency_key: idempotencyKey };
    let res = null;
    let httpFailure = null;
    if (process.platform !== 'win32' && !process.env.COLLAB_HUB_DB_PATH) {
      const base = `http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`;
      const post = async () => {
        const r = await fetch(`${base}/api/tasks/steer`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', Origin: base }, body: JSON.stringify(payload), signal: AbortSignal.timeout(4000) });
        if (r.ok) res = { transport: 'wsl-single-writer-http', ...(await r.json()) };
        else httpFailure = `HTTP ${r.status}: ${await r.text().catch(() => r.statusText)}`;
      };
      try { await post(); } catch (err) {
        const qs = new URLSearchParams(Object.entries({ task_id: payload.task_id, room_id: payload.room_id }).filter(([, v]) => v));
        try {
          const check = await fetch(`${base}/api/v4/steering?${qs}`, { signal: AbortSignal.timeout(2500) });
          if (check.ok) {
            const existing = ((await check.json())?.notes || []).find((n) => n.steering_id === expectedSteeringId);
            if (existing) res = { transport: 'wsl-single-writer-http', ok: true, deduplicated: true, note: existing };
            else await post();
          }
        } catch {
          try { if ((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) })).ok) httpFailure = String(err?.message || err); } catch { /* daemon offline */ }
        }
      }
    }
    if (httpFailure && !res) { console.error(JSON.stringify({ ok: false, error: httpFailure }, null, 2)); process.exitCode = 1; return; }
    if (!res) {
      const writeDb = db || openHubDb();
      try { res = { ok: true, note: addSteeringNote(writeDb, { taskId: payload.task_id, roomId: payload.room_id, priority: payload.priority, instruction: payload.instruction, idempotencyKey }) }; } finally { if (!db) writeDb.close(); }
    }
    return res;
  },
  handoffs: async ({ db, flag }) => ({ handoffs: (await mod('collab-v4')).listHandoffContracts(db, { batchId: flag('batch') || null, taskId: flag('task') || null }) }),
  trace: async ({ db, flag }) => (await mod('collab-v4')).buildTraceReplay(db, { batchId: flag('batch') || null, taskId: flag('task') || null }),
  'worktree-collisions': async ({ db, flag }) => (await mod('collab-v4')).detectWorktreeCollisions(db, { projectDir: flag('dir') || process.cwd() }),
  'rule-parity': async ({ flag }) => (await mod('collab-v4')).auditRuleParity({ projectDir: flag('dir') || process.cwd() }),

  async session({ db, flag, flags, positionals }) {
    const action = positionals[0] || 'providers';
    const dir = flag('dir');
    let returnTo;
    if (['return-provider', 'return-dir', 'return-runtime', 'return-session-id'].some((k) => flags[k] !== undefined)) {
      if (action !== 'handoff') throw new Error('--return-* options require session handoff');
      const rDir = flag('return-dir');
      returnTo = { provider: flag('return-provider'), project_dir: rDir ? path.resolve(rDir) : null, runtime: flag('return-runtime', 'native'), session_id: flag('return-session-id') };
    }
    const checkLogin = flags['check-login'] === true;
    if (checkLogin && (!['providers', 'capabilities'].includes(action) || flag('surface', 'cli') !== 'cli')) throw new Error('--check-login requires session providers on the CLI surface');
    let packet;
    const withContext = flags['context-stdin'] === true;
    if (withContext && !['create', 'resume', 'continue'].includes(positionals[0])) throw new Error('--context-stdin requires session create or resume');
    if (positionals[0] === 'review' || withContext) {
      if (process.stdin.isTTY) throw new Error(withContext ? 'Pipe a JSON object with stable and dynamic strings into stdin' : 'Pipe a JSON object with spec, diff and evidence into session review');
      const { MAX_PROMPT_BYTES } = await mod('config');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of process.stdin) {
        if ((bytes += chunk.length) > MAX_PROMPT_BYTES) throw new Error('Session input exceeds the prompt limit');
        chunks.push(chunk);
      }
      packet = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    }
    const result = await (await mod('session-client')).runSessionClient(db, {
      review_packet: withContext ? undefined : packet, turn_context: withContext ? packet : undefined,
      check_login: checkLogin, retry_before_send: flags['retry-before-send'] === true, provider_stopped: flags['provider-stopped'] === true,
      outcome: flag('outcome') ?? undefined, note: flag('note') ?? undefined, action,
      provider: flag('provider') ?? undefined, project_dir: dir && !path.isAbsolute(dir) ? path.resolve(dir) : dir,
      session_id: flag('session-id') ?? undefined, prompt: flag('prompt'), runtime: flag('runtime', 'native'),
      surface: flag('surface', action === 'handoff' ? 'auto' : 'cli'), request_id: flag('request-id'),
      approval_id: flag('approval'), intent: flag('intent', 'review'), task_id: flag('task-id') ?? undefined, return_to: returnTo,
    });
    if (result.ok === false) process.exitCode = 1;
    return result;
  },
  tui: async ({ db, flag, flags }) => { await (await mod('tui')).startInteractiveTui(db, { demo: Boolean(flags.demo), fps: Number(flag('fps', '8')), width: flag('width') ? Number(flag('width')) : undefined, height: flag('height') ? Number(flag('height')) : undefined, projectDir: flag('dir') || WORKSPACE_ROOT, reopenDb: openTerminalDbReadOnly }); },
  hud: async ({ db, flag, flags }) => { await (await (await mod('hud')).runHudCli(db, { format: flag('format', 'statusline'), watch: Boolean(flags.watch), intervalMs: Number(flag('interval', '250')), width: flag('width') ? Number(flag('width')) : undefined, reopenDb: openTerminalDbReadOnly })).done; },
  async glance({ db, flag, flags }) {
    const res = (await mod('hud')).buildGlanceState(db);
    if (flags.json === true || flag('format') === 'json') return res;
    console.log(res.compact_text);
  },
  async cockpit({ cmd, flag, flags }) {
    const targetPort = Number(flag('port', String(DASHBOARD_PORT))) || DASHBOARD_PORT;
    const baseUrl = `http://${DASHBOARD_HOST}:${targetPort}`;
    const isDock = flags.dock === true || cmd === 'cockpit';
    const targetUrl = isDock ? `${baseUrl}/cockpit?mode=dock` : baseUrl;
    const checkAlive = async () => { try { return (await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(900) })).ok; } catch { return false; } };
    let alive = await checkAlive();
    if (!alive && !flags['no-start']) {
      spawn(process.execPath, [cliBin(), 'start', '--port', String(targetPort)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      for (let i = 0; i < 15 && !alive; i += 1) { await new Promise((r) => setTimeout(r, 200)); alive = await checkAlive(); }
    }
    if (flags.split === true) {
      let launcher = 'manual';
      if (process.platform === 'win32' && trySpawn('wt.exe', ['-w', '0', 'sp', '-V', '-s', '0.28', process.execPath, cliBin(), 'hud', '--watch'])) launcher = 'windows-terminal-split';
      else if (process.env.TMUX && trySpawn('tmux', ['split-window', '-h', '-l', '36', '-d', `${process.execPath} "${cliBin()}" hud --watch`])) launcher = 'tmux-sidebar';
      return { ok: true, daemon_online: alive, url: targetUrl, mode: 'split-hud', launcher };
    }
    let launcher = 'manual';
    if (!flags['no-launch']) {
      if (process.platform === 'win32') {
        const pf = process.env.ProgramFiles || 'C:\\Program Files';
        const browserExe = [
          [pf, 'Google/Chrome/Application/chrome.exe'], [process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'],
          [process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'], [pf, 'Microsoft/Edge/Application/msedge.exe'],
        ].map(([root, rel]) => path.join(root, rel)).find((p) => fs.existsSync(p));
        if (browserExe && isDock && trySpawn(browserExe, [`--app=${targetUrl}`, '--window-size=440,860'])) {
          launcher = `${path.basename(browserExe)} --app`;
          if (flags.pin === true) {
            const psPin = `Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);'; for($i=0;$i -lt 16;$i++){ $p = Get-Process | Where-Object { $_.MainWindowTitle -like '*CollabHub*' } | Select-Object -First 1; if($p -and $p.MainWindowHandle -ne 0){ [N.W]::SetWindowPos($p.MainWindowHandle, [IntPtr](-1), 0, 0, 0, 0, 3); break }; Start-Sleep -Milliseconds 400 }`;
            trySpawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psPin]);
            launcher += ' --pin-topmost';
          }
        } else { trySpawn('cmd.exe', ['/c', 'start', '', targetUrl]); launcher = 'shell-open'; }
      } else { const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'; trySpawn(opener, [targetUrl]); launcher = opener; }
    }
    return { ok: true, daemon_online: alive, url: targetUrl, mode: isDock ? 'resident-dock' : 'workbench', launcher };
  },
  autostart: sub('autostart', 'autostart', 'status', (a, { flags }) => ({
    status: () => a.getAutostartStatus(),
    install: () => a.installAutostart({ confirmed: flags.confirm === true, force: flags.force === true }),
    remove: () => a.removeAutostart({ confirmed: flags.confirm === true }),
  })),
  async setup({ db, flag, flags }) {
    const { applySetup, planSetup } = await mod('setup');
    const opts = { profile: flag('profile', 'cockpit'), clients: flag('clients') ? splitCsv(flag('clients')) : null, installClaudeStatusLine: flags['no-hud'] !== true, installHooks: flags['no-hooks'] !== true, registerLocalClis: flags['no-clis'] !== true };
    const out = flags.confirm === true ? await applySetup(db, { ...opts, hydrateWorkspace: flags.bootstrap === true, confirmed: true }) : await planSetup(db, opts);
    if (flags.autostart === true && flags.confirm === true) out.autostart = await (await mod('autostart')).installAutostart({ confirmed: true, force: flags.force === true });
    return out;
  },
  'install-plugins': async ({ flag, flags }) => (await mod('plugin-installer')).installNativePlugins({ confirmed: flags.confirm === true, ides: flag('ides') ? splitCsv(flag('ides')) : null }),
};
