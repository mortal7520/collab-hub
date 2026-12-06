/**
 * CollabHub v4.0 — HTTP Routes for Multi-Agent Collaboration Core & Rich Offline Demo Bundle
 */
import { sendJsonResult } from './http-json-result.mjs';
import {
  acknowledgeSteeringNote, addSteeringNote, auditMemoryFreshness, auditRuleParity, buildReviewInbox,
  buildTraceReplay, detectWorktreeCollisions, enqueueDeferredResume, estimateMcpSchemaTokenBudget,
  evaluateParallelismFit, listBatchBudgets, listDeferredResumes, listHandoffContracts, listSteeringNotes,
  recommendRerouteForTask, scanDiffForTestTampering, setBatchBudget, validateAndSaveHandoffContract,
} from './collab-v4.mjs';
import { WORKSPACE_ROOT } from './config.mjs';

function buildV4DemoBundle() {
  const now = Date.now(), at = (m) => new Date(now - m * 60000).toISOString();
  return {
    review_inbox: {
      generated_at: at(0), counts: { p0: 2, p1: 2, p2: 2, total: 6 },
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
        title: 'CollabHub Fleet Snapshot', desc: '2 blocking gates | 2 recovery items | 2 quiet completions',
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
        { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer', worktree_path: '/workspace/worktrees/inbox-drawer', isolated_port: 22194, verify_status: 'pending', touched_files: ['web/src/views/TodayView.tsx', 'src/dashboard.mjs'] },
      ],
      active_claims: [
        { claim_id: 'clm_demo_1', room_id: 'room_demo', path_glob: 'src/collab-v4.mjs', owner_agent: 'codex', task_scope: 'rate-limiter', lease_expires_at: at(-30) },
        { claim_id: 'clm_demo_2', room_id: 'room_demo', path_glob: 'web/src/views/**', owner_agent: 'claude', task_scope: 'inbox-drawer', lease_expires_at: at(-30) },
      ],
      collision_count: 1,
      collisions: [{ severity: 'medium', kind: 'semantic_collision', worktree_a: { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter' }, worktree_b: { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer' }, direct_files: [], semantic_links: [{ file_a: 'src/routes-v4.mjs', file_b: 'src/dashboard.mjs', shared_neighbor: true }] }],
    },
    handoff_contracts: [{ contract_id: 'hfc_demo_1', from_task_id: 'demo-done-02', to_task_id: 'demo-run-01', batch_id: 'demo-batch-01', schema_version: '1', files_touched: ['SPEC.md', 'src/collab-v4.mjs'], contract_changes: ['Added TypedHandoffContract & POST /api/tasks/steer'], verification_proof: { command: 'node --test test/v4-collab-core.test.mjs', exit_code: 0, summary: 'All checks passed' }, open_risks: [], validation_status: 'valid', validation_errors: [], created_at: at(12) }],
    steering_notes: [{ steering_id: 'str_demo_1', task_id: 'demo-run-01', room_id: null, actor: 'operator', priority: 'high', instruction: 'Keep /api/v4/* error responses strictly JSON with HTTP 409 on locked states.', status: 'applied', applied_at: at(5), created_at: at(7) }],
    trace_replay: {
      batch_id: 'demo-batch-01', tasks_count: 3, steps_count: 5,
      steps: [
        { ts: at(18), kind: 'task_spawn', task_id: 'demo-done-02', actor: 'muse', label: '[muse] Cross-family spec critique (completed)', state: 'completed', forkable: true },
        { ts: at(12), kind: 'handoff_contract', task_id: 'demo-done-02', actor: 'handoff', label: 'Contract valid: demo-done-02 -> demo-run-01 (2 files)', state: 'valid', forkable: true },
        { ts: at(10), kind: 'task_spawn', task_id: 'demo-run-01', actor: 'codex', label: '[codex] Implement rate-limiter & steer API (running)', state: 'running', forkable: true },
        { ts: at(7), kind: 'steering', task_id: 'demo-run-01', actor: 'operator', label: 'Steer (high): Keep HTTP 409 on locked states', state: 'applied', forkable: false },
        { ts: at(3), kind: 'evidence_receipt', task_id: 'demo-done-01', actor: 'dsh', label: 'Receipt (0): WSL regression suite passed 9/9', state: 'verified', forkable: false },
      ],
    },
    memory_freshness: {
      total_notes: 3, stale_count: 1, speculative_count: 1,
      notes: [
        { slug: 'v4-architecture-contract', project: 'collab-demo', title: 'v4 Typed Handoffs & Vite Split', trust_tier: 'verified', updated_at: at(25), referenced_paths: 2, missing_paths: [], freshness_status: 'fresh' },
        { slug: 'legacy-monolith-note', project: 'collab-demo', title: 'Old Single-File UI Layout', trust_tier: 'observed', updated_at: at(1800), referenced_paths: 1, missing_paths: ['public/legacy-widget.js'], freshness_status: 'stale' },
        { slug: 'external-web-snippet', project: 'collab-demo', title: 'External CSS Grid Benchmark', trust_tier: 'speculative', updated_at: at(45), referenced_paths: 0, missing_paths: [], freshness_status: 'untrusted_speculative' },
      ],
    },
    rule_parity: {
      project_dir: '/workspace/collab-demo', present_count: 3, in_sync: false, missing_core: [],
      files: [
        { id: 'agents-md', path: 'AGENTS.md', exists: true, lines: 42, sha256: 'a1b2c3d4e5f6', directives: ['worktree', 'secret', 'test', 'collab-hub', 'mcp'] },
        { id: 'claude-md', path: 'CLAUDE.md', exists: true, lines: 42, sha256: 'a1b2c3d4e5f6', directives: ['worktree', 'secret', 'test', 'collab-hub', 'mcp'] },
        { id: 'gemini-md', path: 'GEMINI.md', exists: true, lines: 36, sha256: '9f8e7d6c5b4a', directives: ['worktree', 'test'] },
        { id: 'cursor-rules', path: '.cursor/rules/project.mdc', exists: false, lines: 0, sha256: null, directives: [] },
      ],
    },
    batch_budgets: [{ batch_id: 'demo-batch-01', project_dir: '/workspace/collab-demo', max_tokens: 500000, max_cost_usd: 15, max_loop_steps: 24, status: 'active', spent_tokens: 184200, spent_cost_usd: 2.34, paused_reason: null, updated_at: at(1) }],
    mcp_token_budget: {
      active_servers: 3, total_active_tools: 38, total_est_schema_tokens: 7940, option_paralysis_threshold: 30, option_paralysis_warning: true,
      recommended_action: 'Active tools exceed 30; switch CollabHub profile to core (16) or route rarely-used tools via Meta-MCP JIT.',
      servers: [
        { id: 'collab-hub', name: 'collab-hub (cockpit)', enabled: true, tools_count: 36, est_schema_tokens: 7680, transport: 'stdio' },
        { id: 'github', name: 'github', enabled: true, tools_count: 14, est_schema_tokens: 2710, transport: 'stdio' },
        { id: 'context7', name: 'context7', enabled: true, tools_count: 2, est_schema_tokens: 490, transport: 'stdio' },
      ],
    },
    deferred_resumes: [{ resume_id: 'res_demo_1', task_id: 'demo-fail-01', member: 'claude', auto_resume: 0, fallback_member: 'codex', status: 'ready', trigger_after: at(2), created_at: at(30) }],
  };
}

export async function handleV4Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson }) {
  const q = url.searchParams, ws = dispatchDeps?.workspaceRoot || WORKSPACE_ROOT;
  const key = `${req.method} ${url.pathname}`;
  const getRoutes = {
    'GET /api/v4/demo-bundle': () => buildV4DemoBundle(),
    'GET /api/v4/review-inbox': () => buildReviewInbox(db, { projectDir: q.get('project_dir') || null }),
    'GET /api/v4/steering': () => ({ notes: listSteeringNotes(db, { taskId: q.get('task_id') || null, roomId: q.get('room_id') || null, status: q.get('status') || null }) }),
    'GET /api/v4/handoffs': () => ({ handoffs: listHandoffContracts(db, { batchId: q.get('batch_id') || null, taskId: q.get('task_id') || null }) }),
    'GET /api/v4/worktrees/collisions': () => detectWorktreeCollisions(db, { projectDir: q.get('project_dir') || null }),
    'GET /api/v4/trace-replay': () => buildTraceReplay(db, { batchId: q.get('batch_id') || null, taskId: q.get('task_id') || null }),
    'GET /api/v4/memory/freshness': () => auditMemoryFreshness(db, { projectDir: q.get('project_dir') || ws, project: q.get('project') || null }),
    'GET /api/v4/rules/parity': () => auditRuleParity({ projectDir: q.get('project_dir') || ws }),
    'GET /api/v4/deferred-resumes': () => ({ resumes: listDeferredResumes(db, { status: q.get('status') || null }) }),
    'GET /api/v4/tasks/reroute-options': () => ({ recommendation: recommendRerouteForTask(db, q.get('task_id')) }),
    'GET /api/v4/batch-budgets': () => ({ budgets: listBatchBudgets(db) }),
    'GET /api/v4/mcp/token-budget': () => estimateMcpSchemaTokenBudget(db, { mcpClientSpecs: dispatchDeps?.mcpClientSpecs || null }),
  };
  if (Object.hasOwn(getRoutes, key)) { sendJsonResult(res, sendJson, getRoutes[key]); return true; }

  const postRoutes = {
    'POST /api/tasks/steer': (p) => ({ ok: true, note: addSteeringNote(db, { taskId: p.task_id || null, roomId: p.room_id || null, actor: p.actor || 'operator', priority: p.priority || 'high', instruction: p.instruction, idempotencyKey: p.idempotency_key || null }) }),
    'POST /api/v4/steering/ack': (p) => ({ ok: true, note: acknowledgeSteeringNote(db, p.steering_id) }),
    'POST /api/v4/diff/tamper-check': (p) => scanDiffForTestTampering(p.diff_text || ''),
    'POST /api/v4/deferred-resumes': (p) => ({ ok: true, resume: enqueueDeferredResume(db, { taskId: p.task_id, member: p.member, autoResume: Boolean(p.auto_resume), fallbackMember: p.fallback_member || null, triggerAfter: p.trigger_after || null }) }),
    'POST /api/v4/parallelism/check': (p) => evaluateParallelismFit(db, { projectDir: p.project_dir || ws, files: p.files || [], agentsCount: p.agents_count ?? 2 }),
    'POST /api/v4/batch-budgets': (p) => ({ ok: true, budget: setBatchBudget(db, { batchId: p.batch_id, projectDir: p.project_dir || null, maxTokens: p.max_tokens ?? null, maxCostUsd: p.max_cost_usd ?? null, maxLoopSteps: p.max_loop_steps ?? 24 }) }),
  };
  if (key === 'POST /api/v4/handoffs/validate') {
    const p = await readBoundedJson(req);
    try {
      const contract = validateAndSaveHandoffContract(db, { fromTaskId: p.from_task_id, toTaskId: p.to_task_id || null, batchId: p.batch_id || null, filesTouched: p.files_touched || [], contractChanges: p.contract_changes || [], verificationProof: p.verification_proof || {}, openRisks: p.open_risks || [], verifyAgainstGitDiff: Boolean(p.verify_git_diff), projectDir: p.project_dir || ws, baseRef: p.base_ref || null });
      sendJson(res, contract.validation_status === 'valid' ? 200 : 422, { ok: contract.validation_status === 'valid', contract });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  }
  if (Object.hasOwn(postRoutes, key)) {
    const p = await readBoundedJson(req);
    const errStatus = key === 'POST /api/v4/steering/ack' ? 404 : 400;
    try { sendJson(res, 200, postRoutes[key](p)); }
    catch (err) { sendJson(res, err?.statusCode || errStatus, { error: String(err.message || err) }); }
    return true;
  }
  return false;
}

export default { handleV4Routes, buildV4DemoBundle };
