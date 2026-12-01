import type {
  ArchHealthResponse,
  BlastRadiusResponse,
  EvolutionSummaryResponse,
  EvidenceReceiptRow,
  QualityAuditReport,
  TaskStepRow,
  TaskStepStats,
  V5TopologyPayload,
  WorktreeCommentRow,
  WorktreeDiffManifest,
  WorktreeFileDiffPayload,
  WorktreePreflightResponse,
} from './types';

export function buildDemoComments(taskId: string): WorktreeCommentRow[] {
  const now = new Date().toISOString();
  if (taskId === 'demo-ui-02') {
    return [
      {
        id: 201,
        task_id: taskId,
        file_path: 'web/src/components/DiffReviewPane.tsx',
        line_no: 8,
        side: 'new',
        author: 'reviewer',
        body: 'Verify WCAG AA contrast for muted tokens in light theme.',
        status: 'open',
        created_at: now,
      },
    ];
  }
  return [
    {
      id: 101,
      task_id: taskId,
      file_path: 'src/routes-v4.mjs',
      line_no: 12,
      side: 'new',
      author: 'reviewer',
      body: 'Confirm HTTP 409 response includes lock reason code for UI retry state.',
      status: 'open',
      created_at: now,
    },
    {
      id: 102,
      task_id: taskId,
      file_path: 'test/v4-collab-core.test.mjs',
      line_no: 6,
      side: 'new',
      author: 'muse',
      body: 'Checked assertions remain strict without test skip flags.',
      status: 'resolved',
      created_at: now,
    },
  ];
}

export function buildDemoWorktreeManifest(taskId: string): WorktreeDiffManifest {
  if (taskId === 'demo-ui-02') {
    return {
      task_id: taskId,
      member: 'claude',
      branch_name: 'collab/ui/inbox-drawer',
      base_ref: 'main',
      head_sha: '9f4a21c8e70b4d12aa90',
      reviewed_head_sha: null,
      verified_head_sha: null,
      verify_status: 'pending',
      review_status: 'unreviewed',
      exists: true,
      dirty: true,
      commits: ['9f4a21c refine contrast borders and focus rings'],
      files_count: 2,
      total_additions: 14,
      total_deletions: 4,
      files: [
        {
          path: 'web/src/components/DiffReviewPane.tsx',
          prev_path: null,
          status: 'modified',
          additions: 9,
          deletions: 2,
          binary: false,
          risk: 'medium',
          risk_reason: 'UI interaction component',
          open_comments: 1,
          sent_comments: 0,
          resolved_comments: 0,
        },
        {
          path: 'src/dashboard.mjs',
          prev_path: null,
          status: 'modified',
          additions: 5,
          deletions: 2,
          binary: false,
          risk: 'high',
          risk_reason: 'HTTP security & SSE surface',
          open_comments: 0,
          sent_comments: 0,
          resolved_comments: 0,
        },
      ],
      tamper_scan: { tampered: false, severity: 'none', findings_count: 0, findings: [], files_checked: 0 },
    };
  }
  return {
    task_id: taskId || 'demo-run-01',
    member: 'codex',
    branch_name: 'collab/fix/rate-limiter',
    base_ref: 'main',
    head_sha: '3c82b1d70e11a8c44521',
    reviewed_head_sha: null,
    verified_head_sha: '3c82b1d70e11a8c44521',
    verify_status: 'passed',
    review_status: 'unreviewed',
    exists: true,
    dirty: false,
    commits: [
      '3c82b1d enforce HTTP 409 lock guard on terminal tasks',
      'a91c040 add typed handoff schema contract assertions',
    ],
    files_count: 3,
    total_additions: 22,
    total_deletions: 7,
    files: [
      {
        path: 'src/routes-v4.mjs',
        prev_path: null,
        status: 'modified',
        additions: 11,
        deletions: 4,
        binary: false,
        risk: 'high',
        risk_reason: 'HTTP route & lock guard surface',
        open_comments: 1,
        sent_comments: 0,
        resolved_comments: 0,
      },
      {
        path: 'test/v4-collab-core.test.mjs',
        prev_path: null,
        status: 'modified',
        additions: 7,
        deletions: 1,
        binary: false,
        risk: 'high',
        risk_reason: 'Test suite file (auto tamper check)',
        open_comments: 0,
        sent_comments: 0,
        resolved_comments: 1,
      },
      {
        path: 'src/collab-v4.mjs',
        prev_path: null,
        status: 'modified',
        additions: 4,
        deletions: 2,
        binary: false,
        risk: 'medium',
        risk_reason: 'Core coordination module',
        open_comments: 0,
        sent_comments: 0,
        resolved_comments: 0,
      },
    ],
    tamper_scan: { tampered: false, severity: 'none', findings_count: 0, findings: [], files_checked: 1 },
  };
}

export function buildDemoWorktreeFileDiff(taskId: string, filePath: string): WorktreeFileDiffPayload {
  const comments = buildDemoComments(taskId).filter((c) => c.file_path === filePath);
  if (filePath.includes('test/v4-collab-core.test.mjs')) {
    return {
      task_id: taskId,
      path: filePath,
      prev_path: null,
      status: 'modified',
      binary: false,
      truncated: false,
      oldContent: `test('steer guard accepts active tasks', async () => {\n  const res = await steerTask(db, { taskId: 't_1', instruction: 'focus' });\n  assert.equal(res.status, 'pending');\n});\n`,
      newContent: `test('steer guard returns HTTP 409 on locked terminal state', async () => {\n  const res = await apiSteer(db, { taskId: 't_done', instruction: 'focus' });\n  assert.equal(res.statusCode, 409);\n  assert.equal(res.code, 'TASK_LOCKED');\n  assert.equal(res.retryable, false);\n});\n`,
      patch: '',
      comments,
    };
  }
  if (filePath.includes('DiffReviewPane.tsx')) {
    return {
      task_id: taskId,
      path: filePath,
      prev_path: null,
      status: 'modified',
      binary: false,
      truncated: false,
      oldContent: `export function ReviewBanner({ status }: { status: string }) {\n  return <span className="text-zinc-500">{status}</span>;\n}\n`,
      newContent: `export function ReviewBanner({ status }: { status: string }) {\n  const tone = status === 'reviewed_current'\n    ? 'text-emerald-700 dark:text-emerald-300'\n    : 'text-amber-700 dark:text-amber-300';\n  return <span className={\`font-mono text-xs \${tone}\`}>{status}</span>;\n}\n`,
      patch: '',
      comments,
    };
  }
  return {
    task_id: taskId,
    path: filePath,
    prev_path: null,
    status: 'modified',
    binary: false,
    truncated: false,
    oldContent: `export async function handleSteerRoute(req, res, db, parsed) {\n  const note = await steerTask(db, {\n    taskId: parsed.task_id,\n    instruction: parsed.instruction,\n  });\n  return sendJson(res, 200, { ok: true, note });\n}\n`,
    newContent: `const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);\n\nexport async function handleSteerRoute(req, res, db, parsed) {\n  const task = getTask(db, parsed.task_id);\n  if (!task) return sendJson(res, 404, { error: 'Task not found' });\n  if (TERMINAL_STATES.has(task.state)) {\n    return sendJson(res, 409, {\n      error: 'Task is already terminal and locked for steering',\n      code: 'TASK_LOCKED',\n      state: task.state,\n    });\n  }\n  const note = await steerTask(db, {\n    taskId: parsed.task_id,\n    instruction: parsed.instruction,\n  });\n  return sendJson(res, 200, { ok: true, note });\n}\n`,
    patch: '',
    comments,
  };
}

export function buildDemoV5Topology(): V5TopologyPayload {
  const now = new Date().toISOString();
  return {
    cursor: 'e12-l24',
    generated_at: now,
    project_dir: '/workspace/collab-demo',
    batch_id: 'demo-batch-01',
    summary: {
      nodes_count: 14,
      edges_count: 12,
      agents_total: 5,
      agents_ready: 4,
      blocking_gates: 2,
      active_worktrees: 2,
      collisions_count: 1,
    },
    nodes: [
      { id: 'agent:codex', kind: 'agent', label: 'Codex', status: 'working', meta: { member: 'codex', channel: 'desktop-native', active_tasks: 1, primary_task_id: 'demo-run-01' } },
      { id: 'agent:claude', kind: 'agent', label: 'Claude', status: 'working', meta: { member: 'claude', channel: 'desktop-native', active_tasks: 1, primary_task_id: 'demo-ui-02' } },
      { id: 'agent:agy', kind: 'agent', label: 'Antigravity', status: 'needs_input', meta: { member: 'agy', channel: 'desktop-native', active_tasks: 1, primary_task_id: 'demo-queue-01' } },
      { id: 'agent:dsh', kind: 'agent', label: 'DSH', status: 'online', meta: { member: 'dsh', channel: 'dsh-baton', active_tasks: 0, primary_task_id: 'demo-done-01' } },
      { id: 'agent:muse', kind: 'agent', label: 'Muse', status: 'online', meta: { member: 'muse', channel: 'tailnet-tincan', active_tasks: 0, primary_task_id: 'demo-done-02' } },
      { id: 'task:demo-done-02', kind: 'task', label: 'Critique MAST failure modes', status: 'completed', meta: { task_id: 'demo-done-02', member: 'muse', log_count: 18, steps_total: 4, steps_done: 4, steps_errors: 0, latest_step_kind: 'test_run', pending_steers: 0 } },
      { id: 'task:demo-run-01', kind: 'task', label: 'Implement typed handoff & rate limiter', status: 'running', meta: { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter', log_count: 42, steps_total: 6, steps_done: 5, steps_errors: 0, latest_step_kind: 'test_run', pending_steers: 0 } },
      { id: 'task:demo-ui-02', kind: 'task', label: 'Polish drawer motion & contrast pass', status: 'running', meta: { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer', log_count: 27, steps_total: 5, steps_done: 3, steps_errors: 0, latest_step_kind: 'file_edit', pending_steers: 0 } },
      { id: 'task:demo-queue-01', kind: 'task', label: 'Confirm staging OAuth session', status: 'needs_input', meta: { task_id: 'demo-queue-01', member: 'agy', log_count: 9, steps_total: 3, steps_done: 2, steps_errors: 0, latest_step_kind: 'tool_call', pending_steers: 1 } },
      { id: 'worktree:demo-run-01', kind: 'worktree', label: 'collab/fix/rate-limiter', status: 'passed', meta: { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter', verify_status: 'passed', reviewed_head_sha: null } },
      { id: 'worktree:demo-ui-02', kind: 'worktree', label: 'collab/ui/inbox-drawer', status: 'pending', meta: { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer', verify_status: 'pending', reviewed_head_sha: null } },
      { id: 'gate:approval:demo-apr-v4', kind: 'gate', label: 'Merge fix/rate-limiter into main', status: 'approval', meta: { gate_id: 'demo-apr-v4', gate_kind: 'approval', task_id: 'demo-run-01', agent: 'codex', risk: 'high' } },
      { id: 'gate:needs_input:demo-queue-01', kind: 'gate', label: 'Staging OAuth take-control required', status: 'needs_input', meta: { gate_id: 'demo-queue-01', gate_kind: 'needs_input', task_id: 'demo-queue-01', agent: 'agy', risk: 'high' } },
      { id: 'lock:clm_demo_1', kind: 'room_lock', label: 'src/collab-v4.mjs', status: 'locked', meta: { claim_id: 'clm_demo_1', owner_agent: 'codex', task_scope: 'rate-limiter' } },
    ],
    edges: [
      { id: 'assigned:codex:demo-run-01', kind: 'assigned_to', source: 'agent:codex', target: 'task:demo-run-01', animated: true },
      { id: 'assigned:claude:demo-ui-02', kind: 'assigned_to', source: 'agent:claude', target: 'task:demo-ui-02', animated: true },
      { id: 'assigned:agy:demo-queue-01', kind: 'assigned_to', source: 'agent:agy', target: 'task:demo-queue-01', animated: true },
      { id: 'handoff:hfc_demo_1', kind: 'handoff', source: 'task:demo-done-02', target: 'task:demo-run-01', label: 'valid', animated: true },
      { id: 'dep:demo-run-01:demo-queue-01', kind: 'depends_on', source: 'task:demo-run-01', target: 'task:demo-queue-01', animated: false },
      { id: 'wt:demo-run-01', kind: 'edits_worktree', source: 'task:demo-run-01', target: 'worktree:demo-run-01', animated: false },
      { id: 'wt:demo-ui-02', kind: 'edits_worktree', source: 'task:demo-ui-02', target: 'worktree:demo-ui-02', animated: false },
      { id: 'collision:demo-run-01:demo-ui-02', kind: 'semantic_collision', source: 'worktree:demo-run-01', target: 'worktree:demo-ui-02', label: 'semantic_collision', animated: true },
      { id: 'gate:demo-apr-v4', kind: 'blocked_by_gate', source: 'task:demo-run-01', target: 'gate:approval:demo-apr-v4', animated: true },
      { id: 'gate:demo-queue-01', kind: 'blocked_by_gate', source: 'task:demo-queue-01', target: 'gate:needs_input:demo-queue-01', animated: true },
      { id: 'lock:clm_demo_1', kind: 'locks_path', source: 'agent:codex', target: 'lock:clm_demo_1', animated: false },
    ],
  };
}

export function buildDemoTaskSteps(taskId: string): { task_id: string; steps: TaskStepRow[]; stats: TaskStepStats } {
  const now = new Date().toISOString();
  const steps: TaskStepRow[] = [
    { step_id: 1, task_id: taskId, kind: 'tool_call', tool_name: 'search_code', file_path: 'src/routes-v4.mjs', summary: 'tool: search_code handleSteerRoute in src/routes-v4.mjs', status: 'ok', created_at: now },
    { step_id: 2, task_id: taskId, kind: 'file_edit', tool_name: 'edit_file', file_path: 'src/routes-v4.mjs', summary: 'editing src/routes-v4.mjs with TERMINAL_STATES 409 lock guard', status: 'ok', created_at: now },
    { step_id: 3, task_id: taskId, kind: 'file_edit', tool_name: 'edit_file', file_path: 'test/v4-collab-core.test.mjs', summary: 'updating test/v4-collab-core.test.mjs assertions', status: 'ok', created_at: now },
    { step_id: 4, task_id: taskId, kind: 'test_run', tool_name: 'node --test', file_path: 'test/v4-collab-core.test.mjs', summary: '[verify] node --test test/v4-collab-core.test.mjs -> 14/14 passed', status: 'ok', created_at: now },
  ];
  return {
    task_id: taskId,
    steps,
    stats: { total: steps.length, done: steps.length, errors: 0, latest_kind: 'test_run', latest_summary: steps[3].summary },
  };
}

export function buildDemoBlastRadius(targetAsset?: string): BlastRadiusResponse {
  const targetName = targetAsset || 'src/collab-v4.mjs';
  return {
    project: 'collab-demo',
    targets: [{ asset_id: 'ast_2', kind: 'module', name: targetName.split('/').pop() || targetName, ref_path: targetName, pagerank: 0.86 }],
    direct_dependents: [
      { asset_id: 'ast_3', kind: 'module', name: 'routes-v4.mjs', ref_path: 'src/routes-v4.mjs', pagerank: 0.78 },
      { asset_id: 'ast_1', kind: 'module', name: 'dashboard.mjs', ref_path: 'src/dashboard.mjs', pagerank: 0.94 },
    ],
    transitive_dependents: [
      { asset_id: 'ast_5', kind: 'module', name: 'TodayView.tsx', ref_path: 'web/src/views/TodayView.tsx', pagerank: 0.72 },
    ],
    affected_endpoints: [
      { asset_id: 'ep_1', kind: 'endpoint', name: 'POST /api/tasks/steer', ref_path: 'POST /api/tasks/steer' },
      { asset_id: 'ep_2', kind: 'endpoint', name: 'GET /api/v5/topology', ref_path: 'GET /api/v5/topology' },
    ],
    affected_tables: [
      { asset_id: 'tbl_1', kind: 'table', name: 'task_steering', ref_path: 'task_steering' },
    ],
    required_tests: [
      { asset_id: 'tst_1', kind: 'test', name: 'v4-collab-core.test.mjs', ref_path: 'test/v4-collab-core.test.mjs' },
    ],
    total_impacted: 6,
    blast_risk_level: 'high',
  };
}

export function buildDemoArchHealth(): ArchHealthResponse {
  return {
    circular_count: 0,
    cycles: [],
    hotspots: [
      { file: 'src/dashboard.mjs', name: 'createDashboardServer', complexity: 32, lines: 1840 },
      { file: 'src/worktree.mjs', name: 'mergeWorktree', complexity: 18, lines: 190 },
    ],
    god_modules: [
      { file: 'src/db.mjs', name: 'db.mjs', fan_out: 22 },
      { file: 'src/collab-v4.mjs', name: 'collab-v4.mjs', fan_out: 14 },
    ],
    duplicates: [],
  };
}

export function buildDemoPreflight(): WorktreePreflightResponse {
  return {
    checked_at: new Date().toISOString(),
    worktrees_checked: 2,
    pairs_checked: 1,
    base_conflicts: [],
    pair_conflicts: [
      {
        worktree_a: { task_id: 'demo-run-01', branch_name: 'collab/fix/rate-limiter', member: 'codex' },
        worktree_b: { task_id: 'demo-ui-02', branch_name: 'collab/ui/inbox-drawer', member: 'claude' },
        kind: 'merge_tree_conflict',
        conflict_files: ['src/dashboard.mjs'],
        error: null,
      },
    ],
    total_conflicts: 1,
    status: 'conflict',
  };
}

export function buildDemoEvidenceReceipts(taskId?: string): EvidenceReceiptRow[] {
  const tid = taskId || 'demo-run-01';
  const now = new Date().toISOString();
  return [
    {
      receipt_id: `rcp_demo_${tid}_1`,
      project: 'collab-demo',
      task_id: tid,
      kind: 'test_run',
      actor: 'codex',
      summary: 'node --test test/v4-collab-core.test.mjs -> 14/14 passed',
      command_or_ref: 'node --test test/v4-collab-core.test.mjs',
      exit_code: 0,
      payload_sha256: '4a9f7e2d18bc6039b114d28a7c0519fe3a08b9214f66a21c8e40b19f08aa312c',
      verified: 1,
      created_at: now,
    },
    {
      receipt_id: `rcp_demo_${tid}_2`,
      project: 'collab-demo',
      task_id: tid,
      kind: 'quality_audit',
      actor: 'collab-hub',
      summary: 'Quality pass (96/100, grade A) across 148 files',
      command_or_ref: 'quality_audit:collab-demo',
      exit_code: 0,
      payload_sha256: '9b22c4f10e83a9140b7c218d5411ab66ee9c78f2108a4e93c6d42917b8249d01',
      verified: 1,
      created_at: now,
    },
  ];
}

export function buildDemoQualityAudit(): QualityAuditReport {
  return {
    project: 'collab-demo',
    scanned_files: 148,
    score: 96,
    grade: 'A',
    verdict: 'pass',
    strict: true,
    summary: 'Quality pass (96/100, grade A) across 148 files: 0 critical, 0 high, 0 medium, 1 low.',
    counts: { critical: 0, high: 0, medium: 0, low: 1, total: 1 },
    dimensions: {
      engineering_completeness: { score: 98, findings: 0 },
      ui_anti_slop: { score: 100, findings: 0 },
      copy_humanizer: { score: 100, findings: 0 },
      proof_and_review: { has_tests: true, recent_receipts_count: 6 },
    },
  };
}

export function buildDemoEvolution(): EvolutionSummaryResponse {
  const now = new Date().toISOString();
  return {
    summary: {
      counts: { open: 1, tuned: 1, in_progress: 0, ready_to_merge: 0, applied: 2, dismissed: 0 },
      open_total: 1,
      applied_total: 3,
      calibrated_pairs: 4,
    },
    items: [
      {
        item_id: 'imp_demo_1',
        source: 'merge_conflict',
        category: 'merge_conflict',
        severity: 'medium',
        component: 'src/dashboard.mjs',
        title: 'Run speculative merge-tree preflight before queuing dashboard edits',
        status: 'open',
        proposed_fix: 'Claim path lease in room before starting parallel branch edits.',
        created_at: now,
      },
      {
        item_id: 'imp_demo_2',
        source: 'verify_gate',
        category: 'reliability',
        severity: 'low',
        component: 'test/v5-wave3-core.test.mjs',
        title: 'Ignore transient directory metadata ticks inside Windows fs.watch',
        status: 'applied',
        proposed_fix: 'Guard directory stats inside createWorktreeWatcher.',
        created_at: now,
      },
    ],
  };
}

export function buildDemoCompressResult(rawText: string) {
  const clean = String(rawText || '');
  const lines = clean.split(/\r?\n/);
  const kept = lines.filter((line, idx) => idx === 0 || idx === lines.length - 1 || /error|fail|warn|diff|pass/i.test(line));
  const compressed = kept.join('\n').slice(0, Math.max(64, Math.floor(clean.length * 0.45)));
  const originalChars = clean.length;
  const compressedChars = Math.min(originalChars, compressed.length || originalChars);
  const savedChars = Math.max(0, originalChars - compressedChars);
  const savedPct = originalChars > 0 ? Number(((savedChars / originalChars) * 100).toFixed(1)) : 0;
  return {
    mode_used: 'logs',
    original_chars: originalChars,
    compressed_chars: compressedChars,
    saved_chars: savedChars,
    saved_pct: savedPct,
    original_tokens_est: Math.ceil(originalChars / 4),
    compressed_tokens_est: Math.ceil(compressedChars / 4),
    saved_tokens_est: Math.max(0, Math.ceil(savedChars / 4)),
    techniques: ['log_dedupe', 'error_anchor_preserve'],
    text: compressed || clean,
  };
}
