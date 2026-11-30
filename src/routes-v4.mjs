/**
 * CollabHub v4.0 — HTTP Routes for Multi-Agent Collaboration Core & Rich Offline Demo Bundle
 */
import {
  acknowledgeSteeringNote,
  addSteeringNote,
  auditMemoryFreshness,
  auditRuleParity,
  buildReviewInbox,
  buildTraceReplay,
  detectWorktreeCollisions,
  enqueueDeferredResume,
  estimateMcpSchemaTokenBudget,
  evaluateParallelismFit,
  listBatchBudgets,
  listDeferredResumes,
  listHandoffContracts,
  listSteeringNotes,
  recommendRerouteForTask,
  scanDiffForTestTampering,
  setBatchBudget,
  validateAndSaveHandoffContract,
} from './collab-v4.mjs';
import { WORKSPACE_ROOT } from './config.mjs';

function buildV4DemoBundle() {
  const now = Date.now();
  const at = (minAgo) => new Date(now - minAgo * 60000).toISOString();
  return {
    review_inbox: {
      generated_at: at(0),
      counts: { p0: 2, p1: 2, p2: 2, total: 6 },
      p0: [
        { priority: 'P0', kind: 'approval', id: 'demo-apr-v4', task_id: 'demo-run-01', agent: 'codex', risk: 'high', one_liner: 'Merge fix/rate-limiter into main (14/14 checks passed)', wait_ms: 180000, actions: ['approve', 'reject', 'open'] },
        { priority: 'P0', kind: 'needs_input', id: 'demo-need-v4', task_id: 'demo-queue-01', agent: 'agy', risk: 'high', one_liner: 'Needs manual OAuth session confirmation on staging', wait_ms: 240000, actions: ['resolve', 'open'] },
      ],
      p1: [
        { priority: 'P1', kind: 'worktree_collision', id: 'demo-run-01:demo-ui-02', task_id: 'demo-run-01', agent: 'codex / claude', one_liner: 'Shared core neighbor: src/dashboard.mjs <- api schema & ui table', wait_ms: 90000, actions: ['open'] },
        { priority: 'P1', kind: 'cooldown_ready', id: 'demo-fail-01', task_id: 'demo-fail-01', agent: 'claude', risk: 'low', one_liner: 'Cooldown reset: inspect and retry UI contrast verification', wait_ms: 45000, actions: ['open', 'dismiss'], reroute: { suggested_member: 'codex', suggested_state: 'online' } },
      ],
      p2: [
        { priority: 'P2', kind: 'completed_task', id: 'demo-done-01', task_id: 'demo-done-01', agent: 'dsh', one_liner: 'WSL cross-OS test matrix (9/9 pass)', wait_ms: 600000, actions: ['open'] },
        { priority: 'P2', kind: 'completed_task', id: 'demo-done-02', task_id: 'demo-done-02', agent: 'muse', one_liner: 'Cross-family adversarial architecture brief', wait_ms: 900000, actions: ['open'] },
      ],
      infographic_summary: {
        title: 'CollabHub Fleet Snapshot',
        desc: '2 blocking gates | 2 recovery items | 2 quiet completions',
        items: [
          { label: 'P0 Blocking', value: '2', desc: '1 worktree merge approval + 1 manual take-control' },
          { label: 'P1 Recovery', value: '2', desc: '1 shared-module collision + 1 cooldown reset ready' },
          { label: 'Cache Hit Rate', value: '98.4%', desc: '$258.06 saved vs $56.89 net spend (7d)' },
          { label: 'Active MCP Tools', value: '16 / 30', desc: 'Core profile active — zero context bloat' },
        ],
      },
    },
    worktree_collisions: {
      active_worktrees: 2,
      worktrees: [
        { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter', worktree_path: '/workspace/worktrees/rate-limiter', isolated_port: 18422, verify_status: 'pass', touched_files: ['src/routes-v4.mjs', 'src/collab-v4.mjs'] },
        { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer', worktree_path: '/workspace/worktrees/inbox-drawer', isolated_port: 22194, verify_status: 'pending', touched_files: ['web/src/views/OverviewView.tsx', 'src/dashboard.mjs'] },
      ],
      active_claims: [
        { claim_id: 'clm_demo_1', room_id: 'room_demo', path_glob: 'src/collab-v4.mjs', owner_agent: 'codex', task_scope: 'rate-limiter', lease_expires_at: at(-30) },
        { claim_id: 'clm_demo_2', room_id: 'room_demo', path_glob: 'web/src/views/**', owner_agent: 'claude', task_scope: 'inbox-drawer', lease_expires_at: at(-30) },
      ],
      collision_count: 1,
      collisions: [
        {
          severity: 'medium',
          kind: 'semantic_collision',
          worktree_a: { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter' },
          worktree_b: { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer' },
          direct_files: [],
          semantic_links: [{ file_a: 'src/routes-v4.mjs', file_b: 'src/dashboard.mjs', shared_neighbor: true }],
        },
      ],
    },
    handoff_contracts: [
      { contract_id: 'hfc_demo_1', from_task_id: 'demo-done-02', to_task_id: 'demo-run-01', batch_id: 'demo-batch-01', schema_version: '1', files_touched: ['SPEC.md', 'src/collab-v4.mjs'], contract_changes: ['Added TypedHandoffContract & POST /api/tasks/steer'], verification_proof: { command: 'node --test test/v4-collab-core.test.mjs', exit_code: 0, summary: 'All checks passed' }, open_risks: [], validation_status: 'valid', validation_errors: [], created_at: at(12) },
    ],
    steering_notes: [
      { steering_id: 'str_demo_1', task_id: 'demo-run-01', room_id: null, actor: 'operator', priority: 'high', instruction: 'Keep /api/v4/* error responses strictly JSON with HTTP 409 on locked states.', status: 'applied', applied_at: at(5), created_at: at(7) },
    ],
    trace_replay: {
      batch_id: 'demo-batch-01',
      tasks_count: 3,
      steps_count: 5,
      steps: [
        { ts: at(18), kind: 'task_spawn', task_id: 'demo-done-02', actor: 'muse', label: '[muse] Cross-family spec critique (completed)', state: 'completed', forkable: true },
        { ts: at(12), kind: 'handoff_contract', task_id: 'demo-done-02', actor: 'handoff', label: 'Contract valid: demo-done-02 -> demo-run-01 (2 files)', state: 'valid', forkable: true },
        { ts: at(10), kind: 'task_spawn', task_id: 'demo-run-01', actor: 'codex', label: '[codex] Implement rate-limiter & steer API (running)', state: 'running', forkable: true },
        { ts: at(7), kind: 'steering', task_id: 'demo-run-01', actor: 'operator', label: 'Steer (high): Keep HTTP 409 on locked states', state: 'applied', forkable: false },
        { ts: at(3), kind: 'evidence_receipt', task_id: 'demo-done-01', actor: 'dsh', label: 'Receipt (0): WSL regression suite passed 9/9', state: 'verified', forkable: false },
      ],
    },
    memory_freshness: {
      total_notes: 3,
      stale_count: 1,
      speculative_count: 1,
      notes: [
        { slug: 'v4-architecture-contract', project: 'collab-demo', title: 'v4 Typed Handoffs & Vite Split', trust_tier: 'verified', updated_at: at(25), referenced_paths: 2, missing_paths: [], freshness_status: 'fresh' },
        { slug: 'legacy-monolith-note', project: 'collab-demo', title: 'Old Single-File UI Layout', trust_tier: 'observed', updated_at: at(1800), referenced_paths: 1, missing_paths: ['public/legacy-widget.js'], freshness_status: 'stale' },
        { slug: 'external-web-snippet', project: 'collab-demo', title: 'External CSS Grid Benchmark', trust_tier: 'speculative', updated_at: at(45), referenced_paths: 0, missing_paths: [], freshness_status: 'untrusted_speculative' },
      ],
    },
    rule_parity: {
      project_dir: '/workspace/collab-demo',
      present_count: 3,
      in_sync: false,
      missing_core: [],
      files: [
        { id: 'agents-md', path: 'AGENTS.md', exists: true, lines: 42, sha256: 'a1b2c3d4e5f6', directives: ['worktree', 'secret', 'test', 'collab-hub', 'mcp'] },
        { id: 'claude-md', path: 'CLAUDE.md', exists: true, lines: 42, sha256: 'a1b2c3d4e5f6', directives: ['worktree', 'secret', 'test', 'collab-hub', 'mcp'] },
        { id: 'gemini-md', path: 'GEMINI.md', exists: true, lines: 36, sha256: '9f8e7d6c5b4a', directives: ['worktree', 'test'] },
        { id: 'cursor-rules', path: '.cursor/rules/project.mdc', exists: false, lines: 0, sha256: null, directives: [] },
      ],
    },
    batch_budgets: [
      { batch_id: 'demo-batch-01', project_dir: '/workspace/collab-demo', max_tokens: 500000, max_cost_usd: 15, max_loop_steps: 24, status: 'active', spent_tokens: 184200, spent_cost_usd: 2.34, paused_reason: null, updated_at: at(1) },
    ],
    mcp_token_budget: {
      active_servers: 3,
      total_active_tools: 38,
      total_est_schema_tokens: 7940,
      option_paralysis_threshold: 30,
      option_paralysis_warning: true,
      recommended_action: 'Active tools exceed 30; switch CollabHub profile to core (16) or route rarely-used tools via Meta-MCP JIT.',
      servers: [
        { id: 'collab-hub', name: 'collab-hub (cockpit)', enabled: true, tools_count: 36, est_schema_tokens: 7680, transport: 'stdio' },
        { id: 'github', name: 'github', enabled: true, tools_count: 14, est_schema_tokens: 2710, transport: 'stdio' },
        { id: 'context7', name: 'context7', enabled: true, tools_count: 2, est_schema_tokens: 490, transport: 'stdio' },
      ],
    },
    deferred_resumes: [
      { resume_id: 'res_demo_1', task_id: 'demo-fail-01', member: 'claude', auto_resume: 0, fallback_member: 'codex', status: 'ready', trigger_after: at(2), created_at: at(30) },
    ],
  };
}

export async function handleV4Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson }) {
  if (req.method === 'GET' && url.pathname === '/api/v4/demo-bundle') {
    sendJson(res, 200, buildV4DemoBundle());
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/review-inbox') {
    const projectDir = url.searchParams.get('project_dir') || null;
    sendJson(res, 200, buildReviewInbox(db, { projectDir }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/steering') {
    try {
      const notes = listSteeringNotes(db, {
        taskId: url.searchParams.get('task_id') || null,
        roomId: url.searchParams.get('room_id') || null,
        status: url.searchParams.get('status') || null,
      });
      sendJson(res, 200, { notes });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/tasks/steer') {
    const parsed = await readBoundedJson(req);
    try {
      const note = addSteeringNote(db, {
        taskId: parsed.task_id || null,
        roomId: parsed.room_id || null,
        actor: parsed.actor || 'operator',
        priority: parsed.priority || 'high',
        instruction: parsed.instruction,
        idempotencyKey: parsed.idempotency_key || null,
      });
      sendJson(res, 200, { ok: true, note });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/v4/steering/ack') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, { ok: true, note: acknowledgeSteeringNote(db, parsed.steering_id) });
    } catch (err) {
      sendJson(res, 404, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/handoffs') {
    try {
      sendJson(res, 200, {
        handoffs: listHandoffContracts(db, {
          batchId: url.searchParams.get('batch_id') || null,
          taskId: url.searchParams.get('task_id') || null,
        }),
      });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/v4/handoffs/validate') {
    const parsed = await readBoundedJson(req);
    try {
      const contract = validateAndSaveHandoffContract(db, {
        fromTaskId: parsed.from_task_id,
        toTaskId: parsed.to_task_id || null,
        batchId: parsed.batch_id || null,
        filesTouched: parsed.files_touched || [],
        contractChanges: parsed.contract_changes || [],
        verificationProof: parsed.verification_proof || {},
        openRisks: parsed.open_risks || [],
        verifyAgainstGitDiff: Boolean(parsed.verify_git_diff),
        projectDir: parsed.project_dir || dispatchDeps?.workspaceRoot || WORKSPACE_ROOT,
        baseRef: parsed.base_ref || null,
      });
      sendJson(res, contract.validation_status === 'valid' ? 200 : 422, {
        ok: contract.validation_status === 'valid',
        contract,
      });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/worktrees/collisions') {
    const projectDir = url.searchParams.get('project_dir') || null;
    sendJson(res, 200, detectWorktreeCollisions(db, { projectDir }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/v4/diff/tamper-check') {
    const parsed = await readBoundedJson(req);
    sendJson(res, 200, scanDiffForTestTampering(parsed.diff_text || ''));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/trace-replay') {
    try {
      sendJson(res, 200, buildTraceReplay(db, {
        batchId: url.searchParams.get('batch_id') || null,
        taskId: url.searchParams.get('task_id') || null,
      }));
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/memory/freshness') {
    const projectDir = url.searchParams.get('project_dir') || dispatchDeps?.workspaceRoot || WORKSPACE_ROOT;
    const project = url.searchParams.get('project') || null;
    sendJson(res, 200, auditMemoryFreshness(db, { projectDir, project }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/rules/parity') {
    const projectDir = url.searchParams.get('project_dir') || dispatchDeps?.workspaceRoot || WORKSPACE_ROOT;
    sendJson(res, 200, auditRuleParity({ projectDir }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/deferred-resumes') {
    sendJson(res, 200, { resumes: listDeferredResumes(db, { status: url.searchParams.get('status') || null }) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/v4/deferred-resumes') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        ok: true,
        resume: enqueueDeferredResume(db, {
          taskId: parsed.task_id,
          member: parsed.member,
          autoResume: Boolean(parsed.auto_resume),
          fallbackMember: parsed.fallback_member || null,
          triggerAfter: parsed.trigger_after || null,
        }),
      });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/tasks/reroute-options') {
    const taskId = url.searchParams.get('task_id');
    sendJson(res, 200, { recommendation: recommendRerouteForTask(db, taskId) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/v4/parallelism/check') {
    const parsed = await readBoundedJson(req);
    sendJson(res, 200, evaluateParallelismFit(db, {
      projectDir: parsed.project_dir || dispatchDeps?.workspaceRoot || WORKSPACE_ROOT,
      files: parsed.files || [],
      agentsCount: parsed.agents_count ?? 2,
    }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/batch-budgets') {
    sendJson(res, 200, { budgets: listBatchBudgets(db) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/v4/batch-budgets') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        ok: true,
        budget: setBatchBudget(db, {
          batchId: parsed.batch_id,
          projectDir: parsed.project_dir || null,
          maxTokens: parsed.max_tokens ?? null,
          maxCostUsd: parsed.max_cost_usd ?? null,
          maxLoopSteps: parsed.max_loop_steps ?? 24,
        }),
      });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v4/mcp/token-budget') {
    sendJson(res, 200, estimateMcpSchemaTokenBudget(db, { mcpClientSpecs: dispatchDeps?.mcpClientSpecs || null }));
    return true;
  }
  return false;
}

export default { handleV4Routes, buildV4DemoBundle };
