#!/usr/bin/env node
import { ensureRuntimeDirs, makeError, PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';
import { listAgents, openDb, verifyAuditChain } from '../core/db.mjs';
import { listApprovals, requireApproval } from '../core/gates.mjs';
import { importFromLegacyHub } from '../core/import-v7.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { cancelTask, createTask, executeTask, getTask, listTasks, planExecution, steerTask } from '../core/runtime.mjs';
import { probeLocalSurfaces, getToolPath, runFleetDoctor, verifyTools } from '../core/tools.mjs';
import { syncHosts } from '../scripts/sync-hosts.mjs';
import { runProcess } from '../core/proc.mjs';
import { mergeWorktree, previewMergeWithWeave, removeWorktree } from '../adapters/vcs.mjs';
import { retrieveCavemanHandle, runBlindReview, selectAffectedTests } from '../adapters/review.mjs';
import { runHostHook, runStatuslineHud } from '../surface/hooks.mjs';
import { createHttpServer } from '../surface/http.mjs';
import { startMcpStdio } from '../surface/mcp.mjs';

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { flags[a.slice(2)] = argv[i + 1]; i += 1; }
      else flags[a.slice(2)] = true;
    } else pos.push(a);
  }
  return { cmd: pos[0] || 'help', sub: pos[1] || '', pos, flags };
}

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function readStdinBounded(timeoutMs = 180) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; if (data.length > 65536) finish(); });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

async function main() {
  const { cmd, sub, flags } = parseArgs(process.argv.slice(2));
  const cfg = resolveRuntimeConfig();

  if (cmd === 'hook') {
    const ev = sub || 'session-start';
    const needsStdin = ['prompt-route', 'user-prompt-submit', 'before-agent', 'stop', 'after-agent'].includes(ev);
    const stdinText = needsStdin ? await readStdinBounded(180) : '';
    const res = await runHostHook(ev, { client: flags.client || 'claude', stdinText, cwd: flags.cwd || process.cwd(), cfg });
    if (res.output) process.stdout.write(`${res.output}\n`);
    process.exit(0);
  }
  if (cmd === 'hud') {
    process.stdout.write(`${runStatuslineHud({ format: flags.format || 'statusline', cfg })}\n`);
    process.exit(0);
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    process.stdout.write(`collab-hub ${PKG_VERSION}\n`);
    return;
  }

  ensureRuntimeDirs(cfg);

  if (cmd === 'tools') {
    const report = verifyTools({ cfg, writeStatus: Boolean(flags.verify) });
    out({ ...report, local_surfaces: probeLocalSurfaces(cfg) });
    if (flags.verify && !report.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'doctor') {
    out({ version: PKG_VERSION, ...runFleetDoctor(cfg) });
    return;
  }
  if (cmd === 'sync-hosts') {
    const res = syncHosts({ check: Boolean(flags.check) });
    out(res);
    if (flags.check && !res.ok) process.exitCode = 1;
    return;
  }

  const db = openDb(cfg.dbPath);

  if (cmd === 'mcp') {
    startMcpStdio(db, cfg);
    return;
  }

  if (cmd === 'serve') {
    const port = Number(flags.port || cfg.port);
    const runCfg = { ...cfg, port };
    const { server, getPairingCode } = createHttpServer(db, runCfg);
    server.listen(port, runCfg.host, () => {
      process.stdout.write(`CollabHub v${PKG_VERSION} listening on http://${runCfg.host}:${port} (db=${runCfg.dbPath})\n`);
      if (process.stdout.isTTY) {
        process.stdout.write(`One-time browser pairing code (console only): ${getPairingCode()}\n`);
      } else {
        process.stdout.write('Browser pairing: unlock via Windows Hello in Web UI (pairing code hidden from log files)\n');
      }
    });
    const stop = () => { server.close(() => { db.close(); process.exit(0); }); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  try {
    if (cmd === 'status') {
      out({
        version: PKG_VERSION, db: cfg.dbPath,
        agents: listAgents(db),
        local_surfaces: probeLocalSurfaces(cfg),
        cooldowns: db.prepare('SELECT * FROM cooldowns').all(),
        pending_approvals: listApprovals(db, { status: 'pending', limit: 20 }),
        recent_tasks: listTasks(db, { limit: 15 }),
        audit_chain: verifyAuditChain(db),
      });
    } else if (cmd === 'reconcile') {
      out(await reconcileOnce(db));
    } else if (cmd === 'import-v7') {
      out(importFromLegacyHub(db, flags.from || cfg.legacyDbPath));
    } else if (cmd === 'run') {
      const prompt = String(flags.prompt || sub || '').trim();
      if (!prompt) throw new Error('Usage: collab-hub run --prompt "..." [--member auto] [--intent review|implement] [--execute]');
      const fileSets = flags['file-sets'] ? String(flags['file-sets']).split(';').map((g) => g.split(',').map((s) => s.trim()).filter(Boolean)) : [];
      const reqCaps = flags.caps ? String(flags.caps).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const plan = planExecution(db, { prompt, member: flags.member || 'auto', role: flags.role || 'implementer', intent: flags.intent || 'implement', fileSets, requiredCapabilities: reqCaps });
      const task = createTask(db, { prompt, title: flags.title || '', member: plan.workers[0].member, role: flags.role || 'implementer', intent: flags.intent || 'implement', projectDir: flags.cwd || cfg.workspaceRoot, fileSets, requiredCapabilities: reqCaps });
      if (flags.execute) out({ plan, task: await executeTask(db, task.id, { intent: flags.intent || 'implement', approvalId: flags.approval || null, dryRun: Boolean(flags['dry-run']), cfg }) });
      else out({ plan, task });
    } else if (cmd === 'resume') {
      if (!sub) throw new Error('Usage: collab-hub resume <task_id>');
      out({ resumed: true, task: await executeTask(db, sub, { intent: flags.intent || null, approvalId: flags.approval || null, dryRun: Boolean(flags['dry-run']), cfg }) });
    } else if (cmd === 'poll') {
      out(sub ? { task: getTask(db, sub) } : { tasks: listTasks(db, { limit: Number(flags.limit) || 25 }) });
    } else if (cmd === 'steer') {
      if (flags.cancel) out({ task: cancelTask(db, sub, flags.reason || 'cancelled_via_cli') });
      else out(await steerTask(db, sub, String(flags.message || ''), cfg));
    } else if (cmd === 'approve') {
      if ((sub === 'list' || !sub) && !flags.decision) out({ approvals: listApprovals(db, { limit: 50 }) });
      else throw makeError('CLI_APPROVAL_REMOVED', 'CLI approval decisions are disabled to prevent PTY agent self-approval; decide approvals in the paired Web UI with Windows Hello.', { status_code: 403 });
    } else if (cmd === 'merge') {
      out(mergeWorktree(db, { repoDir: flags.repo || cfg.workspaceRoot, branchName: flags.branch || sub, baseRef: flags.base || 'main', approvalId: flags.approval || null, actor: 'cli', surface: 'cli', cfg }));
    } else if (cmd === 'preview') {
      out(previewMergeWithWeave(flags.repo || cfg.workspaceRoot, flags.branch || sub, cfg));
    } else if (cmd === 'affected-tests') {
      out(selectAffectedTests(flags.repo || cfg.workspaceRoot, { baseRef: flags.base || 'HEAD~1', headRef: flags.head || 'HEAD', cfg }));
    } else if (cmd === 'retrieve') {
      out(retrieveCavemanHandle(sub, cfg));
    } else if (cmd === 'long-horizon') {
      const bin = getToolPath('lh-harness', cfg);
      if (!bin) throw makeError('LH_HARNESS_NOT_FOUND', 'lh-harness binary not installed');
      const taskText = String(flags.task || sub || '').trim();
      if (!taskText) throw new Error('Usage: collab-hub long-horizon --task "..." [--manager claude_code] [--executor codex] [--cwd <dir>]');
      const r = await runProcess(bin, ['run', '--task', taskText, '--manager-agent', String(flags.manager || 'claude_code'), '--executor-agent', String(flags.executor || 'codex')], { cwd: flags.cwd || cfg.workspaceRoot, totalMs: 600000, stepMs: 600000, heartbeatMs: 120000 });
      out({ ok: r.code === 0, tool: 'lh-harness', stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-2000) });
    } else if (cmd === 'remove-worktree') {
      out(removeWorktree(db, { repoDir: flags.repo || cfg.workspaceRoot, worktreePath: flags.path || sub, branchName: flags.branch || null, deleteBranch: Boolean(flags['delete-branch']), approvalId: flags.approval || null, branchApprovalId: flags['branch-approval'] || null, actor: 'cli', surface: 'cli' }));
    } else if (cmd === 'external-send') {
      out(requireApproval(db, 'external_send', { targetId: flags.target || sub || 'external', summary: flags.summary || 'External send', payload: { message: flags.message || '' }, approvalId: flags.approval || null, actor: 'cli', surface: 'cli' }));
    } else if (cmd === 'review') {
      out(await runBlindReview(db, { repoDir: flags.repo || cfg.workspaceRoot, baseRef: flags.base || 'HEAD~1', headRef: flags.head || 'HEAD', taskId: flags.task || null, workingTree: Boolean(flags.working), spec: flags.spec || '', authorMember: flags.author || null, reviewerMember: flags.reviewer || 'auto', compressDiff: Boolean(flags.compress), verifyFactLock: Boolean(flags['fact-lock']), execute: Boolean(flags.execute), cfg }));
    } else {
      process.stdout.write(`CollabHub v${PKG_VERSION} — Thin Shell Multi-Agent Orchestrator\nCommands: serve | mcp | status | doctor | sync-hosts [--check] | run | resume | poll | steer | approve | merge | remove-worktree | review [--working] | reconcile | tools --verify | import-v7 | hook | hud\n`);
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: err.code || 'ERROR', error: err.message, ...(err.approval_id ? { approval_id: err.approval_id } : {}) })}\n`);
  process.exit(1);
});
