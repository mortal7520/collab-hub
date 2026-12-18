import { mergeExact } from './merge.mjs';
import { makeError, PKG_VERSION } from '../core/config.mjs';
import { verifyAuditChain } from '../core/db.mjs';
import { delegate, runGoal } from '../core/goal.mjs';
import { listChecks, receiveLocal } from '../core/delivery.mjs';
import { listApprovals, rejectUnsafeOperation } from '../core/gates.mjs';
import { importFromLegacyHub } from '../core/import-v7.mjs';
import { runProcess } from '../core/proc.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { agentAvailability, receiptSummary } from '../core/receipt-summary.mjs';
import { cancelTask, listTasks, steerTask } from '../core/runtime.mjs';
import { readProgress, pollTask } from '../core/task-poll.mjs';
import { probeSandbox } from '../core/sandbox.mjs';
import { getToolPath, probeLocalSurfaces } from '../core/tools.mjs';
import { resumeOrchestratedTask, runEngineRace, runOrchestratedTask } from '../core/workflow.mjs';
import { extractMuseToolsEnvelope } from '../drivers/muse.mjs';
import { retrieveCavemanHandle, selectAffectedTests } from '../adapters/diff.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { mergeWorktree, previewMergeWithWeave, removeWorktree, setupGitWeaveRepo } from '../adapters/vcs.mjs';

function parseFileSets(raw) {
  if (raw === undefined || raw === false) return [];
  if (typeof raw !== 'string') return raw;
  return raw.split(';').map((g) => g.split(','));
}

function parseList(raw) {
  return raw ? String(raw).split(',').map((s) => s.trim()).filter(Boolean) : [];
}

const nonempty = s => typeof s === 'string' && Boolean(s.trim());
const only = (flags, allowed) => Object.keys(flags).every(k => allowed.includes(k));

const DB_COMMANDS = Object.freeze({
  goal: (db, sub, f, cfg) => runGoal(db, {
    prompt: f['from-team'] === undefined ? String(f.prompt || sub || '').trim() : undefined,
    evidence: f.evidence, fromTeam: f['from-team'], requestId: f['request-id'], outputCheck: f['output-check'],
    team: f.team, background: f.background, member: f.member, reviewer: f.reviewer, projectDir: f.cwd || cfg.workspaceRoot, draft: f.draft,
    execute: f.execute === true, cfg,
  }),
  status: (db, _sub, f, cfg) => f['checks-only'] === true ? { output_checks: listChecks(cfg) } : ({
    version: PKG_VERSION, db: cfg.dbPath,
    agents: agentAvailability(db), local_surfaces: probeLocalSurfaces(cfg), sandbox: probeSandbox(cfg),
    cooldowns: db.prepare('SELECT * FROM cooldowns').all(),
    ...receiptSummary(db, { project_dir: f['project-dir'], details: f.details }),
    audit_chain: verifyAuditChain(db),
  }),
  reconcile: (db, _sub, f, cfg) => reconcileOnce(db, { pollRemote: Boolean(f['poll-remote']), cfg }),
  'import-v7': (db, _sub, f, cfg) => importFromLegacyHub(db, f.from || cfg.legacyDbPath),
  run: (db, sub, f, cfg) => {
    const prompt = String(f.prompt || sub || '').trim();
    if (!prompt) throw new Error('Usage: collab-hub run --prompt "..." [--member auto] [--intent review|implement] [--verify "..."] [--execute]');
    return runOrchestratedTask(db, {
      requestId: f['request-id'],
      prompt, title: f.title || '', member: f.member || 'auto',
      role: f.role || 'implementer', intent: f.intent,
      projectDir: f.cwd || cfg.workspaceRoot, fileSets: parseFileSets(f['file-sets']),
      requiredCapabilities: parseList(f.caps),
      useWorktree: f['no-worktree'] ? false : (f.worktree ? true : null),
      verifyCmd: typeof f.verify === 'string' ? f.verify : null,
      sandboxProfile: f.sandbox || null,
      allowFailover: f['allow-failover'] ? true : null,
      execute: f['request-id'] === undefined ? Boolean(f.execute) : f.execute,
      approvalId: f['request-id'] ? f.approval || null : null, dryRun: Boolean(f['dry-run']), cfg,
    });
  },
  delegate: (db, sub, f, cfg) => {
    if ((f.intent !== undefined && f.intent !== 'implement') || f['dry-run'] !== undefined ||
        f['no-worktree'] !== undefined || f['execute-review'] !== undefined && f['execute-review'] !== true) {
      throw makeError('INVALID_DELEGATE', 'Delegate only supports explicit isolated implementation.');
    }
    const prompt = String(f.prompt || sub || '').trim();
    if (!prompt) throw new Error('Usage: collab-hub delegate --prompt "..." [--repo <dir>] [--member auto] [--verify "..."]');
    return delegate(db, {
      team: f.team,
      repoDir: f.repo || f.cwd || cfg.workspaceRoot, prompt, requestId: f['request-id'],
      requiredCapabilities: parseList(f.caps), member: f.member || 'auto', fileSets: parseFileSets(f['file-sets']),
      verifyCmd: typeof f.verify === 'string' ? f.verify : null, spec: typeof f.spec === 'string' ? f.spec : '',
      reviewerMember: f.reviewer || 'auto', sandboxProfile: f.sandbox || null,
      executeReview: f.team === true || f['execute-review'] === true, cfg,
    });
  },
  race: (db, sub, f, cfg) => {
    const prompt = String(f.prompt || sub || '').trim();
    if (!prompt) throw new Error('Usage: collab-hub race --prompt "..." [--members codex,claude] [--verify "..."]');
    return runEngineRace(db, {
      repoDir: f.repo || f.cwd || cfg.workspaceRoot, prompt,
      members: parseList(f.members || 'codex,claude'), verifyCmd: typeof f.verify === 'string' ? f.verify : null,
      sandboxProfile: f.sandbox || null, cfg,
    });
  },
  resume: async (db, sub, f, cfg) => {
    if (!sub) throw new Error('Usage: collab-hub resume <task_id>');
    return {
      resumed: true,
      task: await resumeOrchestratedTask(db, sub, {
        intent: f.intent || null,
        dryRun: Boolean(f['dry-run']), allowFailover: f['allow-failover'] ? true : null,
        verifyCmd: typeof f.verify === 'string' ? f.verify : null,
        sandboxProfile: f.sandbox || null, cfg,
      }),
    };
  },
  collect: async (db, sub, f, cfg) => {
    const check = f['output-check'];
    if (!sub?.startsWith('goal:') || !nonempty(f.cwd) || (check !== undefined && !nonempty(check)) ||
        (f.expect !== undefined && (typeof f.expect !== 'string' || !/^[a-f0-9]{64}$/i.test(f.expect))) ||
        !only(f, ['cwd','output-check','expect'])) {
      throw makeError('INVALID_GOAL', 'Use collect goal:<id> --cwd <project> [--output-check <name>] [--expect <receipt-id>].');
    }
    const read = () => readProgress(db, f.cwd, sub.slice(5), true);
    return await receiveLocal(db, cfg, read, check?.trim(), f.expect?.toLowerCase());
  },
  poll: (db, sub, f, cfg) => {
    if (!sub && (f.handoff !== undefined || f.cwd !== undefined)) {
      throw makeError('INVALID_GOAL', 'For team progress use poll goal:<request_id> --cwd <project>.');
    }
    if (!sub) return { tasks: listTasks(db, { limit: Number(f.limit) || 25 }) };
    const raw = f['wait-ms'];
    const wait_ms = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    return pollTask(db, sub, { wait_ms, since: f.since, project_dir: f.cwd, handoff: f.handoff }, cfg);
  },
  steer: (db, sub, f, cfg) => (f.cancel ? { task: cancelTask(db, sub, f.reason || 'cancelled_via_cli') } : steerTask(db, sub, String(f.message || ''), cfg)),
  approve: (db, sub, f) => {
    if ((sub === 'list' || !sub) && !f.decision) return { approvals: listApprovals(db, { limit: 50 }) };
    throw makeError('CLI_APPROVAL_REMOVED', 'CLI callers cannot issue grants. Inspect the local delivery record.', { status_code: 403 });
  },
  merge: (db, sub, f, cfg) => {
    if (!sub && only(f, ['repo','base','branch','from','to','dry-run']) && f.repo && f.base && f.branch && f.from && f.to) {
      return mergeExact(db, [f['dry-run'] ? '--check' : '--deliver', f.repo, f.base, f.branch, f.from, f.to]);
    }
    if (f['dry-run']) {
      throw makeError('INVALID_MERGE_PREVIEW', 'Use merge --repo ROOT --base BASE --branch SOURCE --from BASE_SHA --to HEAD_SHA --dry-run');
    }
    return mergeWorktree(db, { repoDir: f.repo || cfg.workspaceRoot, branchName: f.branch || sub,
      baseRef: f.base || 'main', actor: 'cli', surface: 'cli', cfg });
  },
  preview: (_db, sub, f, cfg) => previewMergeWithWeave(f.repo || cfg.workspaceRoot, f.branch || sub, cfg),
  'git-setup': (_db, sub, f, cfg) => setupGitWeaveRepo(f.repo || sub || cfg.workspaceRoot, { remove: Boolean(f.remove), cfg }),
  'affected-tests': (_db, _sub, f, cfg) => selectAffectedTests(f.repo || cfg.workspaceRoot, { baseRef: f.base || 'HEAD~1', headRef: f.head || 'HEAD', cfg }),
  retrieve: (_db, sub, _f, cfg) => retrieveCavemanHandle(sub, cfg),
  'muse-extract': (_db, sub, f, cfg) => {
    if (!f.file && !sub) throw new Error('Usage: collab-hub muse-extract --file <tincan_task.json>');
    return extractMuseToolsEnvelope(f.file || sub, cfg);
  },
  'long-horizon': async (_db, sub, f, cfg) => {
    const bin = getToolPath('lh-harness', cfg);
    if (!bin) throw makeError('LH_HARNESS_NOT_FOUND', 'lh-harness binary not installed');
    const taskText = String(f.task || sub || '').trim();
    if (!taskText) throw new Error('Usage: collab-hub long-horizon --task "..." [--manager claude_code] [--executor codex] [--cwd <dir>]');
    const r = await runProcess(bin, ['run', '--task', taskText, '--manager-agent', String(f.manager || 'claude_code'), '--executor-agent', String(f.executor || 'codex')], { cwd: f.cwd || cfg.workspaceRoot, totalMs: 600000, stepMs: 600000, heartbeatMs: 120000 });
    return { ok: r.code === 0, tool: 'lh-harness', stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-2000) };
  },
  'remove-worktree': (db, sub, f, cfg) => removeWorktree(db, { repoDir: f.repo || cfg.workspaceRoot, worktreePath: f.path || sub, branchName: f.branch || null, deleteBranch: Boolean(f['delete-branch']), actor: 'cli', surface: 'cli' }),
  'external-send': (db, sub, f) => rejectUnsafeOperation(db, 'external_send', { targetId: f.target || sub || 'external', summary: f.summary || 'External send', payload: { message: f.message || '' }, actor: 'cli', surface: 'cli' }),
  review: (db, _sub, f, cfg) => runBlindReview(db, {
    repoDir: f.repo || cfg.workspaceRoot, baseRef: f.base || 'HEAD~1', headRef: f.head || 'HEAD',
    taskId: f.task || null, workingTree: Boolean(f.working), spec: f.spec || '',
    authorMember: f.author || null, reviewerMember: f.reviewer || 'auto',
    compressDiff: Boolean(f.compress), verifyFactLock: Boolean(f['fact-lock']), execute: Boolean(f.execute), cfg,
  }),
});

function checkGoalFlags(cmd, sub, flags) {
  const shared = ['team','request-id','member','reviewer','cwd','execute'];
  const scoped = (...keys) => cmd === 'goal' && flags.cwd && only(flags, shared.concat(keys));
  if (flags.background !== undefined) {
    if (!nonempty(flags.cwd) || !scoped('background','output-check','prompt')) {
      throw makeError('INVALID_GOAL', 'Background work takes only a checked team goal and an explicit project.');
    }
  }
  if (flags['from-team'] !== undefined || flags.evidence !== undefined) {
    if (sub || !flags['from-team'] || !scoped('from-team','evidence')) {
      throw makeError('INVALID_GOAL', 'Use goal --team --from-team with --cwd and an exploration request ID only.');
    }
  }
}

export async function runDbCommand(db, cmd, sub, flags, cfg) {
  if (flags) checkGoalFlags(cmd, sub, flags);
  if (flags?.team !== undefined && !['goal','delegate'].includes(cmd)) throw makeError('INVALID_GOAL', 'Team requires goal or delegate.');
  if (flags?.['request-id'] !== undefined && (!['run', 'goal', 'delegate'].includes(cmd) || flags['resume-task-id'] !== undefined)) {
    throw makeError('REQUEST_ID_UNSUPPORTED', '--request-id is for new runs only.');
  }
  if (flags?.handoff !== undefined && cmd !== 'poll') throw makeError('INVALID_GOAL', 'Use --handoff with poll.');
  const fn = DB_COMMANDS[cmd];
  return fn ? fn(db, sub, flags, cfg) : null;
}
