import readline from 'node:readline';
import { makeError, PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';
import { listAgents, verifyAuditChain } from '../core/db.mjs';
import { listApprovals, requireApproval } from '../core/gates.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { cancelTask, createTask, executeTask, getTask, listTasks, planExecution, steerTask } from '../core/runtime.mjs';
import { probeLocalSurfaces, verifyTools } from '../core/tools.mjs';
import { checkMailHubAvailable, mergeWorktree, removeWorktree } from '../adapters/vcs.mjs';
import { runBlindReview } from '../adapters/review.mjs';

/**
 * STRICTLY 6 HIGH-SIGNAL MCP TOOLS.
 * P0-1 SECURITY RULE: MCP NEVER exposes approval `decide` — agents cannot self-approve Tier-2 actions!
 */
const MCP_TOOLS = Object.freeze([
  {
    name: 'collab_status',
    description: 'Inspect fleet engines, local surfaces, cooldowns, pending Tier-2 approvals, recent runs, and verified OSS tools.',
    inputSchema: {
      type: 'object',
      properties: {
        verify_tools: { type: 'boolean', description: 'Run live OSS binary verification.' },
        reconcile: { type: 'boolean', description: 'Run async orphan/cooldown reconciliation before reporting.' },
      },
    },
  },
  {
    name: 'collab_run',
    description: 'Plan (single-agent default; parallel only on disjoint file_sets), execute a durable task, or resume an orphaned/failed task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        resume_task_id: { type: 'string', description: 'Resume an existing orphaned, ci_failed, or needs_human task from its SQLite step checkpoint.' },
        title: { type: 'string' },
        member: { type: 'string', description: 'Engine id or "auto".' },
        role: { type: 'string', enum: ['implementer', 'planner', 'reviewer', 'tester', 'researcher', 'synthesizer'] },
        intent: { type: 'string', enum: ['review', 'implement'] },
        project_dir: { type: 'string' },
        file_sets: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        required_capabilities: { type: 'array', items: { type: 'string' } },
        execute: { type: 'boolean', description: 'When false (default), returns plan/task without spawning.' },
        approval_id: { type: 'string', description: 'Optional human-granted Tier-2 external_send approval_id for cloud/Dots dispatch.' },
        dry_run: { type: 'boolean', description: 'When true, generates cloud/Dots handoff packet without publishing externally.' },
        max_ci_rounds: { type: 'integer', minimum: 1, maximum: 2 },
      },
    },
  },
  {
    name: 'collab_poll',
    description: 'Poll one task by task_id (with durable step checkpoints) or list recent tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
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
    description: 'List pending Tier-2 approvals or invoke a Tier-2 gated action using an approval_id granted by a human via Web UI or interactive TTY (agents cannot self-approve).',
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

async function dispatchMcpTool(db, name, args = {}, cfg = resolveRuntimeConfig()) {
  if (name === 'collab_status') {
    const rec = args.reconcile ? await reconcileOnce(db) : null;
    const tools = args.verify_tools ? verifyTools({ cfg, writeStatus: false }) : null;
    const mail = await checkMailHubAvailable(cfg);
    return {
      version: PKG_VERSION,
      agents: listAgents(db),
      local_surfaces: probeLocalSurfaces(cfg),
      cooldowns: db.prepare('SELECT * FROM cooldowns ORDER BY until_at DESC').all(),
      pending_approvals: listApprovals(db, { status: 'pending', limit: 20 }),
      recent_tasks: listTasks(db, { limit: 15 }),
      audit_chain: verifyAuditChain(db),
      mail_hub: mail,
      ...(rec ? { reconcile: rec } : {}),
      ...(tools ? { tools } : {}),
    };
  }

  if (name === 'collab_run') {
    if (args.resume_task_id) {
      const resumed = await executeTask(db, String(args.resume_task_id), { intent: args.intent || null, approvalId: args.approval_id || null, dryRun: Boolean(args.dry_run), cfg });
      return { resumed: true, task: resumed };
    }
    if (!String(args.prompt || '').trim()) throw makeError('MISSING_PROMPT', 'Provide prompt or resume_task_id');
    const mail = Array.isArray(args.file_sets) && args.file_sets.length >= 2 ? await checkMailHubAvailable(cfg) : { ok: true };
    const reqCaps = Array.isArray(args.required_capabilities) ? args.required_capabilities : [];
    const plan = planExecution(db, {
      prompt: args.prompt, member: args.member || 'auto', role: args.role || 'implementer',
      intent: args.intent || 'implement', fileSets: args.file_sets || [], requiredCapabilities: reqCaps, leasesAvailable: mail.ok,
    });
    const task = createTask(db, {
      title: args.title || '', prompt: args.prompt, member: plan.workers[0].member,
      role: args.role || 'implementer', intent: args.intent || 'implement',
      projectDir: args.project_dir || cfg.workspaceRoot, fileSets: args.file_sets || [],
      requiredCapabilities: reqCaps, maxCiRounds: args.max_ci_rounds || 2,
    });
    if (args.execute) {
      const done = await executeTask(db, task.id, { intent: args.intent || 'implement', approvalId: args.approval_id || null, dryRun: Boolean(args.dry_run), cfg });
      return { plan, task: done };
    }
    return { plan, task };
  }

  if (name === 'collab_poll') {
    if (args.task_id) {
      const task = getTask(db, args.task_id);
      if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${args.task_id}`);
      return { task };
    }
    return { tasks: listTasks(db, { status: args.status || null, limit: args.limit || 25 }) };
  }

  if (name === 'collab_steer') {
    if (args.cancel) return { task: cancelTask(db, args.task_id, args.message || 'cancelled_via_mcp') };
    if (!args.message) throw makeError('MISSING_MESSAGE', 'Provide message or cancel=true');
    return steerTask(db, args.task_id, args.message, cfg);
  }

  if (name === 'collab_approve') {
    if (args.action === 'decide') {
      throw makeError('MCP_SELF_APPROVAL_FORBIDDEN', 'Agents cannot decide approvals via MCP; human must approve in Web UI or interactive TTY');
    }
    if (args.action === 'list') return { approvals: listApprovals(db, { limit: 50 }) };
    if (args.action === 'merge_worktree') {
      return mergeWorktree(db, {
        repoDir: args.repo_dir || cfg.workspaceRoot, branchName: args.branch_name,
        baseRef: args.base_ref || 'main', approvalId: args.approval_id || null,
        actor: 'mcp', surface: 'mcp', cfg,
      });
    }
    if (args.action === 'delete_dirty_worktree' || args.action === 'delete_branch') {
      return removeWorktree(db, {
        repoDir: args.repo_dir || cfg.workspaceRoot, worktreePath: args.worktree_path || '',
        branchName: args.branch_name || null, deleteBranch: args.action === 'delete_branch',
        approvalId: args.approval_id || null, branchApprovalId: args.branch_approval_id || null,
        actor: 'mcp', surface: 'mcp',
      });
    }
    if (args.action === 'external_send') {
      const gate = requireApproval(db, 'external_send', {
        targetId: args.target_id || 'external', summary: args.note || 'External send',
        payload: args.payload || {}, approvalId: args.approval_id || null,
        actor: 'mcp', surface: 'mcp',
      });
      return { ok: true, allowed: true, approval_id: gate.approval?.id };
    }
    throw makeError('UNKNOWN_ACTION', `Unsupported approval action: ${args.action}`);
  }

  if (name === 'collab_review') {
    return runBlindReview(db, {
      repoDir: args.repo_dir, baseRef: args.base_ref || 'HEAD~1', headRef: args.head_ref || 'HEAD',
      taskId: args.task_id || null, workingTree: Boolean(args.working_tree), spec: args.spec || '', authorMember: args.author_member || null,
      reviewerMember: args.reviewer_member || 'auto', compressDiff: Boolean(args.compress_diff),
      verifyFactLock: Boolean(args.verify_fact_lock), execute: Boolean(args.execute), cfg,
    });
  }

  throw makeError('UNKNOWN_TOOL', `Unknown MCP tool: ${name}`);
}

export async function handleMcpJsonRpc(db, msg, cfg = resolveRuntimeConfig()) {
  if (!msg || typeof msg !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  const id = msg.id ?? null;
  if (msg.method === 'notifications/initialized' || msg.method === 'ping') {
    return msg.id !== undefined ? { jsonrpc: '2.0', id, result: {} } : null;
  }
  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'collab-hub', version: PKG_VERSION },
      },
    };
  }
  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }
  if (msg.method === 'tools/call') {
    try {
      const data = await dispatchMcpTool(db, msg.params?.name, msg.params?.arguments || {}, cfg);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data } };
    } catch (err) {
      return {
        jsonrpc: '2.0', id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: true, code: err.code || 'TOOL_ERROR', message: err.message, approval_id: err.approval_id || null }) }],
        },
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
