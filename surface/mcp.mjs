import readline from 'node:readline';
import { makeError, PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';
import { verifyAuditChain } from '../core/db.mjs';
import { delegate, runGoal } from '../core/goal.mjs';
import { listChecks } from '../core/delivery.mjs';
import { listApprovals, requireApproval } from '../core/gates.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { agentAvailability, receiptSummary } from '../core/receipt-summary.mjs';
import { cancelTask, listTasks, steerTask } from '../core/runtime.mjs';
import { pollTask } from '../core/task-poll.mjs';
import { probeLocalSurfaces, verifyTools } from '../core/tools.mjs';
import { resumeOrchestratedTask, runOrchestratedTask } from '../core/workflow.mjs';
import { checkMailHubAvailable } from '../adapters/mail.mjs';
import { mergeWorktree, removeWorktree } from '../adapters/vcs.mjs';
import { runBlindReview } from '../adapters/review.mjs';

const MCP_TOOLS = Object.freeze([
  {
    name: 'collab_status',
    description: 'Inspect fleet engines (3-state honest health), local surfaces, cooldowns, legacy request history, recent runs, and verified OSS tools.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'Restrict task receipts and counts to this project and omit approvals.' },
        details: { type: 'boolean', description: 'Include full private records only when project_dir is absent.' },
        checks_only: { type: 'boolean', description: 'Return only published output checks, version hashes and numbered rules. No execution or health probe.' },
        verify_tools: { type: 'boolean', description: 'Run live OSS binary verification.' },
        reconcile: { type: 'boolean', description: 'Run async orphan/cooldown reconciliation before reporting.' },
      },
    },
  },
  {
    name: 'collab_run',
    description: 'Plan or execute a durable task with automatic git worktree isolation, disjoint file_sets parallelism + mcp-agent-mail leases, <=2 CI verify_cmd rounds, or resume by task_id. Member "agy" requires explicit intent ("implement" for native writes; "review" for read-only ACP).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        team: { type: 'boolean', description: 'With goal, coordinate read-only. Optional output_check validates the final candidate with at most one correction by another family. Omit draft and from_team. With explicit delegate, plan within declared file sets. Independent groups use isolated workers only with disjoint scopes and live leases. No publishing.' },
        evidence: { type: 'string', description: 'After a read-only exploration reports a gap, supply authorized text (max 12000 units) with the same from_team, same member choices and returned evidence_request_id as request_id. No file access or execution permission.' },
        from_team: { type: 'string', description: 'Explore one saved open question read-only. Set team=true, project_dir, from_team to the parent planning request ID and request_id to its explorations entry. Omit goal and prompt. Preview unless execute=true.' },
        goal: { type: 'string', description: 'For read-only team writing or decisions, supply goal instead of prompt, with project_dir and request_id. Optional member and reviewer_member. Returns a candidate for verification. Repeat intact to inspect.' },
        delegate: { type: 'string', description: 'Instead of prompt, explicitly delegate one isolated implementation and blind review. Requires intent=implement, execute=true, project_dir, request_id and verify_cmd. Inspect the same ID without rerunning.' },
        review_spec: { type: 'string', description: 'Independent review criteria for delegate only. Never include the author transcript.' },
        reviewer_member: { type: 'string', description: 'Independent contributor for goal or delegate.' },
        output_check: { type: 'string', description: 'For goal, use name@revision from collab_status(checks_only=true) or @auto for one read-only selection turn before checking. No suitable method returns capability_gap.' },
        draft: { type: 'string', description: 'With goal and output_check, check existing work before generation. @auto selects from the goal without the draft. One revision allowed.' },
        resume_task_id: { type: 'string', description: 'Resume an existing orphaned, dispatched, ci_failed, or needs_human task from its SQLite step checkpoint.' },
        request_id: { type: 'string', description: 'Stable caller ID within one project for a single new execution. Retries return only the original task ID for inspection.' },
        title: { type: 'string' },
        member: { type: 'string', description: 'Engine id or "auto". Pinned members refuse silent cross-family failover unless allow_failover=true.' },
        role: { type: 'string', enum: ['implementer', 'planner', 'reviewer', 'tester', 'researcher', 'synthesizer'] },
        intent: { type: 'string', enum: ['review', 'implement'] },
        project_dir: { type: 'string' },
        file_sets: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        required_capabilities: { type: 'array', items: { type: 'string' } },
        use_worktree: { type: 'boolean', description: 'Create isolated git worktree (defaults true for implement in git repos).' },
        verify_cmd: { type: 'string', description: 'Optional shell-free verification command run up to MAX_CI_ROUNDS=2.' },
        sandbox_profile: { type: 'string', enum: ['review', 'implement', 'strict'], description: 'Optional OS sandbox profile from sandbox.json.' },
        allow_failover: { type: 'boolean', description: 'Allow 429 failover even when member is explicitly pinned.' },
        execute: { type: 'boolean', description: 'When false (default), returns plan/task without spawning.' },
        approval_id: { type: 'string', description: 'Existing scoped external_send reference for cloud/Dots dispatch. No authority is granted by this field.' },
        dry_run: { type: 'boolean', description: 'When true, generates cloud/Dots handoff packet without publishing externally.' },
        max_ci_rounds: { type: 'integer', minimum: 1, maximum: 2 },
      },
    },
  },
  {
    name: 'collab_poll',
    description: 'List recent tasks or read one task with steps. For one task, wait_ms waits up to 25000 ms for a decision. Pass since to watch any change to the previous revision, including steps. Either option returns a revision. Unchanged replies omit the task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID or goal:<request_id> for team progress without content.' },
        project_dir: { type: 'string', description: 'Required absolute project path for goal:<request_id>.' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
        since: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        status: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'collab_steer',
    description: 'Record a steering note for a live engine session or cancel an active task.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        message: { type: 'string' },
        cancel: { type: 'boolean' },
      },
    },
  },
  {
    name: 'collab_approve',
    description: 'Inspect protected action records or check a scoped operation. Requests cannot issue grants.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'merge_worktree', 'delete_dirty_worktree', 'delete_branch', 'external_send'] },
        approval_id: { type: 'string' },
        branch_approval_id: { type: 'string' },
        note: { type: 'string' },
        repo_dir: { type: 'string' },
        worktree_path: { type: 'string' },
        branch_name: { type: 'string' },
        base_ref: { type: 'string' },
        target_id: { type: 'string' },
        payload: { type: 'object' },
      },
    },
  },
  {
    name: 'collab_review',
    description: 'Build an independent cross-family blind review packet (spec + git diff + sem semantic diff/impact, zero author transcript) and optionally run reviewer.',
    inputSchema: {
      type: 'object',
      required: ['repo_dir'],
      properties: {
        repo_dir: { type: 'string' },
        base_ref: { type: 'string' },
        head_ref: { type: 'string' },
        task_id: { type: 'string' },
        working_tree: { type: 'boolean', description: 'Review uncommitted working-tree diff cross-family without a tracked task_id.' },
        spec: { type: 'string' },
        author_member: { type: 'string' },
        reviewer_member: { type: 'string' },
        compress_diff: { type: 'boolean' },
        verify_fact_lock: { type: 'boolean' },
        execute: { type: 'boolean' },
      },
    },
  },
]);

async function handleStatus(db, args, cfg) {
  if (args.checks_only === true) return { output_checks: listChecks(cfg) };
  const rec = args.reconcile ? await reconcileOnce(db, { cfg }) : null;
  const tools = args.verify_tools ? verifyTools({ cfg, writeStatus: false }) : null;
  const mail = await checkMailHubAvailable(cfg);
  return {
    version: PKG_VERSION,
    agents: agentAvailability(db),
    local_surfaces: probeLocalSurfaces(cfg),
    cooldowns: db.prepare('SELECT * FROM cooldowns ORDER BY until_at DESC').all(),
    ...receiptSummary(db, args),
    audit_chain: verifyAuditChain(db),
    mail_hub: mail,
    ...(rec ? { reconcile: rec } : {}),
    ...(tools ? { tools } : {}),
  };
}

function handleDelegate(db, args, cfg) {
  const fields = ['team', 'delegate', 'review_spec', 'reviewer_member', 'member', 'intent', 'execute', 'request_id',
    'file_sets', 'required_capabilities', 'project_dir', 'verify_cmd', 'sandbox_profile'];
  const strings = ['delegate', 'request_id', 'project_dir', 'verify_cmd'];
  const invalid = Object.keys(args).some(k => !fields.includes(k) ||
    (!['team','execute','file_sets','required_capabilities'].includes(k) && typeof args[k] !== 'string'));
  if (invalid || strings.some(k => !args[k]?.trim()) || args.execute !== true || args.intent !== 'implement') {
    throw makeError('INVALID_DELEGATE', 'Explicit implementation, project, verification and request ID required.');
  }
  return delegate(db, {
    team: args.team,
    repoDir: args.project_dir, prompt: args.delegate.trim(), requestId: args.request_id, member: args.member,
    requiredCapabilities: args.required_capabilities, fileSets: args.file_sets, verifyCmd: args.verify_cmd,
    spec: args.review_spec, reviewerMember: args.reviewer_member, sandboxProfile: args.sandbox_profile,
    executeReview: true, cfg,
  });
}

function handleExploration(db, args, cfg) {
  const { project_dir, from_team, team, evidence, request_id, member, reviewer_member, execute, ...extra } = args;
  if (Object.keys(extra).length || typeof project_dir !== 'string' || !project_dir.trim() ||
      typeof from_team !== 'string' || (execute !== undefined && typeof execute !== 'boolean')) {
    throw makeError('INVALID_GOAL', 'An exploration takes only team, source, project, request ID, members and execute.');
  }
  return runGoal(db, { team, evidence, fromTeam: from_team, requestId: request_id, projectDir: project_dir,
    member, reviewer: reviewer_member, execute: execute === true, cfg });
}

async function handleRun(db, args, cfg) {
  if (Object.hasOwn(args, 'from_team') || Object.hasOwn(args, 'evidence')) return handleExploration(db, args, cfg);
  if (Object.hasOwn(args, 'delegate') || Object.hasOwn(args, 'review_spec')) return handleDelegate(db, args, cfg);
  if (['goal', 'team', 'draft', 'output_check', 'reviewer_member'].some(k => Object.hasOwn(args, k))) {
    const fields = ['goal', 'team', 'project_dir', 'request_id', 'member', 'reviewer_member', 'execute', 'output_check', 'draft'];
    if (Object.keys(args).some(k => !fields.includes(k)) || typeof args.goal !== 'string' ||
        typeof args.project_dir !== 'string' || !args.project_dir.trim()) {
      throw makeError('INVALID_GOAL', 'Provide goal, project_dir and request_id. Optional fields are team, member, reviewer_member, output_check, draft and execute.');
    }
    return runGoal(db, {
      team: args.team, prompt: args.goal.trim(), projectDir: args.project_dir, requestId: args.request_id,
      member: args.member, reviewer: args.reviewer_member, outputCheck: args.output_check, draft: args.draft, execute: args.execute === true, cfg,
    });
  }
  if (args.request_id !== undefined && (args.resume_task_id !== undefined || args.issue_plan_handle)) {
    throw makeError('REQUEST_ID_UNSUPPORTED', 'request_id is for new runs only.');
  }
  if (args.resume_task_id) {
    const resumed = await resumeOrchestratedTask(db, String(args.resume_task_id), {
      intent: args.intent || null, approvalId: args.approval_id || null,
      dryRun: Boolean(args.dry_run),
      verifyCmd: args.verify_cmd || null,
      sandboxProfile: args.sandbox_profile || null,
      allowFailover: args.allow_failover !== undefined ? Boolean(args.allow_failover) : null,
      cfg,
    });
    return { resumed: true, task: resumed };
  }
  if (!String(args.prompt || '').trim()) throw makeError('MISSING_PROMPT', 'Provide prompt or resume_task_id');
  return runOrchestratedTask(db, {
    requestId: args.request_id,
    prompt: args.prompt, title: args.title || '', member: args.member || 'auto',
    role: args.role || 'implementer', intent: args.intent,
    projectDir: args.project_dir || cfg.workspaceRoot,
    fileSets: args.file_sets === undefined ? [] : args.file_sets,
    requiredCapabilities: args.required_capabilities,
    useWorktree: args.use_worktree !== undefined ? Boolean(args.use_worktree) : null,
    verifyCmd: args.verify_cmd || null,
    sandboxProfile: args.sandbox_profile || null,
    allowFailover: args.allow_failover !== undefined ? Boolean(args.allow_failover) : null,
    maxCiRounds: args.max_ci_rounds || 2,
    execute: args.request_id === undefined ? Boolean(args.execute) : args.execute,
    approvalId: args.approval_id || null,
    dryRun: Boolean(args.dry_run),
    cfg,
  });
}

async function handlePoll(db, args) {
  if (args.request_id !== undefined || (args.project_dir !== undefined && !args.task_id?.startsWith?.('goal:'))) {
    throw makeError('INVALID_GOAL', 'For team progress use task_id=goal:<request_id> and project_dir.');
  }
  if (args.task_id) {
    const result = await pollTask(db, args.task_id, args);
    if (result.task === null) throw makeError('TASK_NOT_FOUND', `Task not found: ${args.task_id}`);
    return result;
  }
  return { tasks: listTasks(db, { status: args.status || null, limit: args.limit || 25 }) };
}

async function handleSteer(db, args, cfg) {
  if (args.cancel) return { task: cancelTask(db, args.task_id, args.message || 'cancelled_via_mcp') };
  if (!args.message) throw makeError('MISSING_MESSAGE', 'Provide message or cancel=true');
  return steerTask(db, args.task_id, args.message, cfg);
}

function handleApprove(db, args, cfg) {
  if (args.action === 'decide') {
    throw makeError('MCP_SELF_APPROVAL_FORBIDDEN', 'MCP callers cannot issue grants');
  }
  if (args.action === 'list') return { approvals: listApprovals(db, { limit: 50 }) };
  if (args.action === 'merge_worktree') {
    return mergeWorktree(db, {
      repoDir: args.repo_dir || cfg.workspaceRoot, branchName: args.branch_name,
      baseRef: args.base_ref || 'main', approvalId: args.approval_id || null, actor: 'mcp', surface: 'mcp', cfg,
    });
  }
  if (args.action === 'delete_dirty_worktree' || args.action === 'delete_branch') {
    return removeWorktree(db, {
      repoDir: args.repo_dir || cfg.workspaceRoot, worktreePath: args.worktree_path || '',
      branchName: args.branch_name || null, deleteBranch: args.action === 'delete_branch',
      approvalId: args.approval_id || null, branchApprovalId: args.branch_approval_id || null, actor: 'mcp', surface: 'mcp',
    });
  }
  if (args.action === 'external_send') {
    const gate = requireApproval(db, 'external_send', {
      targetId: args.target_id || 'external', summary: args.note || 'External send',
      payload: args.payload || {}, approvalId: args.approval_id || null, actor: 'mcp', surface: 'mcp',
    });
    return { ok: true, allowed: true, approval_id: gate.approval?.id };
  }
  throw makeError('UNKNOWN_ACTION', `Unsupported approval action: ${args.action}`);
}

function handleReview(db, args, cfg) {
  return runBlindReview(db, {
    repoDir: args.repo_dir, baseRef: args.base_ref || 'HEAD~1', headRef: args.head_ref || 'HEAD',
    taskId: args.task_id || null, workingTree: Boolean(args.working_tree), spec: args.spec || '',
    authorMember: args.author_member || null, reviewerMember: args.reviewer_member || 'auto',
    compressDiff: Boolean(args.compress_diff), verifyFactLock: Boolean(args.verify_fact_lock),
    execute: Boolean(args.execute), cfg,
  });
}

const TOOL_HANDLERS = Object.freeze({
  collab_status: handleStatus,
  collab_run: handleRun,
  collab_poll: handlePoll,
  collab_steer: handleSteer,
  collab_approve: handleApprove,
  collab_review: handleReview,
});

export async function handleMcpJsonRpc(db, msg, cfg = resolveRuntimeConfig()) {
  if (!msg || typeof msg !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  const id = msg.id ?? null;
  if (msg.method === 'notifications/initialized' || msg.method === 'ping') {
    return msg.id !== undefined ? { jsonrpc: '2.0', id, result: {} } : null;
  }
  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: { protocolVersion: msg.params?.protocolVersion || '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'collab-hub', version: PKG_VERSION } },
    };
  }
  if (msg.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  if (msg.method === 'tools/call') {
    try {
      const fn = TOOL_HANDLERS[msg.params?.name];
      if (!fn) throw makeError('UNKNOWN_TOOL', `Unknown MCP tool: ${msg.params?.name}`);
      const data = await fn(db, msg.params?.arguments || {}, cfg);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data } };
    } catch (err) {
      return {
        jsonrpc: '2.0', id,
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: true, code: err.code || 'TOOL_ERROR', message: err.message, approval_id: err.approval_id || null }) }] },
      };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

export function startMcpStdio(db, cfg = resolveRuntimeConfig()) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const reply = await handleMcpJsonRpc(db, msg, cfg);
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
  return rl;
}
