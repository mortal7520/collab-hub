import {
  buildDemoArchHealth,
  buildDemoBlastRadius,
  buildDemoCompressResult,
  buildDemoEvidenceReceipts,
  buildDemoEvolution,
  buildDemoPreflight,
  buildDemoQualityAudit,
  buildDemoTaskSteps,
  buildDemoWorktreeFileDiff,
  buildDemoWorktreeManifest,
} from './demoV5Fixtures';
import {
  createInitialDemoSandbox,
  DEMO_MCP_TOOLS,
  DEMO_TIER_CONFIGS,
  runDemoTaintScan,
  runDemoTamperScan,
  type DemoSandboxState,
} from './demoSandboxSeed';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';
import type {
  AttentionItem,
  LiveLogEntry,
  TaskRow,
  UiLayoutState,
  WorktreeCommentRow,
  WorktreeDiffManifest,
} from './types';

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let demoSandbox: DemoSandboxState | null = null;

function getDemoSandbox(): DemoSandboxState {
  if (!demoSandbox) {
    demoSandbox = createInitialDemoSandbox();
  }
  return demoSandbox;
}

export function getDemoTaskLogs(taskId: string): LiveLogEntry[] {
  const sb = getDemoSandbox();
  const rows = sb.logsByTask[taskId] || [];
  return rows.map((row) => ({
    id: `log:${row.id}`,
    log_id: row.id,
    task_id: taskId,
    stream: row.stream,
    text: row.text,
    at: row.ts,
  }));
}

export function seedInitialDemoWorkbenchStore() {
  const store = useWorkbenchStore.getState();
  const sb = getDemoSandbox();
  store.setSseStatus('demo');
  store.markHelloReceived('e12-l24');
  for (const tid of Object.keys(sb.logsByTask)) {
    const entries = getDemoTaskLogs(tid);
    if (entries.length > 0) store.seedTaskLogs(tid, entries);
  }
  const latestEv = sb.events[0];
  if (latestEv) {
    store.pushEvent({
      id: `demo-evt-${latestEv.id}`,
      cursor: 'e12-l24',
      type: latestEv.event_type,
      task_id: latestEv.task_id || null,
      actor: latestEv.actor,
      summary: 'Typed handoff contract validated for demo-run-01',
      at: latestEv.created_at,
    });
  }
}

export function resetDemoSandbox(): void {
  demoSandbox = createInitialDemoSandbox();
  const store = useWorkbenchStore.getState();
  store.resetLogsAndEvents();
  seedInitialDemoWorkbenchStore();
}

function recordDemoEvent(sb: DemoSandboxState, type: string, actor: string, summary: string, taskId: string | null = null) {
  sb.seq += 1;
  const nowIso = new Date().toISOString();
  sb.events.unshift({ id: sb.seq, event_type: type, actor, task_id: taskId, created_at: nowIso });
  if (sb.events.length > 40) sb.events.length = 40;
  useWorkbenchStore.getState().pushEvent({
    id: `demo-evt-${sb.seq}`,
    cursor: `e${sb.seq}-l${sb.seq * 2}`,
    type,
    task_id: taskId,
    actor,
    summary,
    at: nowIso,
  });
}

function recomputeDemoInboxAndMetrics(sb: DemoSandboxState) {
  sb.reviewInbox.counts = {
    p0: sb.reviewInbox.p0.length,
    p1: sb.reviewInbox.p1.length,
    p2: sb.reviewInbox.p2.length,
    total: sb.reviewInbox.p0.length + sb.reviewInbox.p1.length + sb.reviewInbox.p2.length,
  };
  sb.reviewInbox.generated_at = new Date().toISOString();
  const activeWts = sb.overview.worktrees.filter((w) => w.state !== 'cleaned');
  sb.overview.metrics.tasks_total = sb.overview.tasks.length;
  sb.overview.metrics.tasks_completed = sb.overview.tasks.filter((t) => t.state === 'completed').length;
  sb.overview.metrics.tasks_active = sb.overview.tasks.filter((t) => ['running', 'dispatched', 'dispatching', 'created'].includes(t.state)).length;
  sb.overview.metrics.tasks_failed = sb.overview.tasks.filter((t) => t.state === 'failed').length;
  sb.overview.metrics.active_worktrees = activeWts.length;
  sb.worktreeCollisions.active_worktrees = activeWts.length;
  sb.worktreeCollisions.worktrees = activeWts.map((w) => ({ ...w }));
  sb.overview.generated_at = new Date().toISOString();
}

function syncDemoManifestComments(sb: DemoSandboxState, taskId: string) {
  const manifest = sb.manifestsByTask[taskId];
  if (!manifest) return;
  const list = sb.commentsByTask[taskId] || [];
  for (const f of manifest.files) {
    const fileComments = list.filter((c) => c.file_path === f.path);
    f.open_comments = fileComments.filter((c) => c.status === 'open').length;
    f.sent_comments = fileComments.filter((c) => c.status === 'sent').length;
    f.resolved_comments = fileComments.filter((c) => c.status === 'resolved').length;
  }
}

function getOrBuildManifest(sb: DemoSandboxState, taskId: string): WorktreeDiffManifest {
  if (!sb.manifestsByTask[taskId]) {
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    const base = buildDemoWorktreeManifest(taskId);
    if (wt) {
      base.task_id = wt.task_id;
      base.member = wt.member;
      base.branch_name = wt.branch_name;
      base.verify_status = wt.verify_status;
    }
    sb.manifestsByTask[taskId] = base;
  }
  syncDemoManifestComments(sb, taskId);
  return sb.manifestsByTask[taskId];
}

function appendDemoLog(sb: DemoSandboxState, taskId: string, text: string, stream = 'stdout') {
  sb.seq += 1;
  const ts = new Date().toISOString();
  const row = { id: sb.seq, ts, stream, text };
  if (!sb.logsByTask[taskId]) sb.logsByTask[taskId] = [];
  sb.logsByTask[taskId].push(row);
  useWorkbenchStore.getState().pushTaskLog({
    id: `log:${row.id}`,
    log_id: row.id,
    task_id: taskId,
    stream,
    text,
    at: ts,
  });
}

export function resolveDemoPut(url: string, body: Record<string, unknown>): unknown {
  const sb = getDemoSandbox();
  const pathOnly = url.split('?')[0];
  if (pathOnly === '/api/v5/ui-layout') {
    const scope = String(body.scope || 'topology:global');
    const layout = (body.layout || { pinnedNodes: {} }) as UiLayoutState;
    sb.uiLayouts[scope] = cloneJson(layout);
    return cloneJson({ ok: true, scope, layout, updated_at: new Date().toISOString() });
  }
  return cloneJson({
    ok: true,
    scope: String(body.scope || ''),
    layout: body.layout || null,
    updated_at: new Date().toISOString(),
  });
}

export function resolveDemoPost(url: string, body: Record<string, unknown>): unknown {
  const sb = getDemoSandbox();
  const pathOnly = url.split('?')[0];
  const nowIso = new Date().toISOString();

  if (pathOnly === '/api/graph/blast-radius') {
    const target = Array.isArray(body.target_assets) ? String(body.target_assets[0] || '') : '';
    return cloneJson(buildDemoBlastRadius(target));
  }
  if (pathOnly === '/api/graph/arch-health') return cloneJson(buildDemoArchHealth());
  if (pathOnly === '/api/v5/worktrees/preflight') return cloneJson(buildDemoPreflight());
  if (pathOnly === '/api/quality/audit') return cloneJson(buildDemoQualityAudit());
  if (pathOnly === '/api/system/evolve') return cloneJson(buildDemoEvolution());
  if (pathOnly === '/api/context/compress') return cloneJson(buildDemoCompressResult(String(body.payload ?? body.text ?? '')));

  if (pathOnly === '/api/v4/trace-replay/fork') {
    sb.seq += 1;
    const sourceId = String(body.source_task_id || 'demo-run-01');
    const source = sb.overview.tasks.find((t) => t.task_id === sourceId) || sb.overview.tasks[0];
    const forkId = `demo-fork-${sb.seq}`;
    const member = String(body.override_member || source?.member || 'codex');
    const branchName = `collab/fork/${forkId}`;
    const newTask: TaskRow = {
      task_id: forkId,
      batch_id: source?.batch_id || 'demo-batch-01',
      parent_task_id: sourceId,
      depends_on: [sourceId],
      project_dir: source?.project_dir || '/workspace/collab-demo',
      member,
      role: source?.role || 'implementer',
      channel: 'desktop-native',
      title: `Forked checkpoint: ${source?.title || sourceId}`,
      prompt: String(body.override_prompt || source?.prompt || 'Explore alternate path from checkpoint.'),
      state: 'running',
      branch_name: branchName,
      worktree_path: `/workspace/worktrees/${forkId}`,
      created_at: nowIso,
      updated_at: nowIso,
    };
    sb.overview.tasks.unshift(newTask);
    const newWt = {
      task_id: forkId,
      member,
      branch_name: branchName,
      worktree_path: newTask.worktree_path || `/workspace/worktrees/${forkId}`,
      state: 'active',
      isolated_port: 24000 + (sb.seq % 900),
      verify_status: 'pending',
      touched_files: ['src/routes-v4.mjs'],
    };
    sb.overview.worktrees.unshift(newWt);
    sb.topology.nodes.push(
      { id: `task:${forkId}`, kind: 'task', label: newTask.title, status: 'running', meta: { task_id: forkId, member, branch_name: branchName, log_count: 1, steps_total: 4, steps_done: 1, steps_errors: 0 } },
      { id: `worktree:${forkId}`, kind: 'worktree', label: branchName, status: 'pending', meta: { task_id: forkId, member, branch_name: branchName, verify_status: 'pending' } },
    );
    sb.topology.edges.push(
      { id: `fork:${sourceId}:${forkId}`, kind: 'depends_on', source: `task:${sourceId}`, target: `task:${forkId}`, label: 'fork', animated: true },
      { id: `wt:${forkId}`, kind: 'edits_worktree', source: `task:${forkId}`, target: `worktree:${forkId}`, animated: false },
    );
    sb.topology.summary.nodes_count = sb.topology.nodes.length;
    sb.topology.summary.edges_count = sb.topology.edges.length;
    sb.topology.summary.active_worktrees = sb.overview.worktrees.filter((w) => w.state !== 'cleaned').length;

    let steerNote: Record<string, unknown> | null = null;
    if (typeof body.inject_steering === 'string' && body.inject_steering.trim()) {
      steerNote = {
        steering_id: `str_${sb.seq}`,
        task_id: forkId,
        priority: 'high',
        actor: 'operator',
        instruction: body.inject_steering.trim(),
        status: 'pending',
        created_at: nowIso,
      };
      sb.steeringNotes.unshift(steerNote);
    }

    sb.traceReplay.steps.push({
      ts: nowIso,
      kind: 'task_spawn',
      task_id: forkId,
      actor: member,
      label: `[${member}] Forked checkpoint from ${sourceId} (${String(body.from_step || 'head')})`,
      state: 'running',
      forkable: true,
    });
    sb.traceReplay.steps_count = sb.traceReplay.steps.length;
    sb.traceReplay.tasks_count += 1;

    appendDemoLog(sb, forkId, `[${member}] forked isolated checkpoint worktree ${branchName} from ${sourceId}`);
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'task.forked', member, `Forked checkpoint ${forkId} from ${sourceId}`, forkId);
    return cloneJson({
      ok: true,
      task: newTask,
      worktree: { task_id: forkId, branch_name: branchName, worktree_path: newWt.worktree_path },
      checkpoint_ref: 'HEAD',
      checkpoint_sha: '3c82b1d70e11a8c44521',
      steering_note: steerNote,
    });
  }

  if (pathOnly.startsWith('/api/approvals/')) {
    const approvalId = String(body.approval_id || body.id || 'demo-apr-v4');
    const decision = String(body.decision || 'approved').toLowerCase();
    const approved = decision === 'approved' || decision === 'approve';
    for (const a of sb.approvalsList) {
      if (a.approval_id === approvalId) a.status = approved ? 'approved' : 'rejected';
    }
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((item) => item.id !== approvalId);
    const glance = sb.overview.glance as { attention_queue?: AttentionItem[] };
    if (Array.isArray(glance.attention_queue)) {
      glance.attention_queue = glance.attention_queue.filter((item) => item.id !== approvalId);
    }
    sb.overview.approvals.pending = Math.max(0, sb.overview.approvals.pending - 1);
    if (approved) sb.overview.approvals.approved += 1;
    else sb.overview.approvals.rejected += 1;
    sb.topology.nodes = sb.topology.nodes.filter((n) => n.id !== `gate:approval:${approvalId}`);
    sb.topology.edges = sb.topology.edges.filter((e) => e.target !== `gate:approval:${approvalId}`);
    sb.topology.summary.blocking_gates = sb.reviewInbox.p0.length;
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, approved ? 'approval.approved' : 'approval.rejected', 'operator', `${approved ? 'Approved' : 'Rejected'} gate ${approvalId}`);
    return { ok: true, approval_id: approvalId, status: approved ? 'approved' : 'rejected' };
  }

  if (pathOnly === '/api/tasks/resolve') {
    const taskId = String(body.task_id || '');
    const resolution = String(body.resolution || 'completed');
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) {
      task.state = resolution === 'acknowledged' ? 'completed' : resolution;
      task.updated_at = nowIso;
      if (task.state === 'completed') task.completed_at = nowIso;
    }
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((item) => item.task_id !== taskId && item.id !== taskId);
    sb.reviewInbox.p1 = sb.reviewInbox.p1.filter((item) => item.task_id !== taskId && item.id !== taskId);
    sb.topology.nodes = sb.topology.nodes.filter((n) => n.id !== `gate:needs_input:${taskId}`);
    sb.topology.edges = sb.topology.edges.filter((e) => e.target !== `gate:needs_input:${taskId}`);
    const tn = sb.topology.nodes.find((n) => n.id === `task:${taskId}`);
    if (tn) tn.status = task?.state || 'completed';
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'task.resolved', 'operator', `Resolved ${taskId} (${task?.state || 'completed'})`, taskId);
    return { ok: true, task_id: taskId, state: task?.state || 'completed' };
  }

  if (pathOnly === '/api/tasks/cancel') {
    const taskId = String(body.task_id || '');
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) {
      task.state = 'cancelled';
      task.updated_at = nowIso;
    }
    const tn = sb.topology.nodes.find((n) => n.id === `task:${taskId}`);
    if (tn) tn.status = 'cancelled';
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'task.cancelled', 'operator', `Cancelled task ${taskId}`, taskId);
    return { ok: true, task_id: taskId, state: 'cancelled' };
  }

  if (pathOnly === '/api/tasks/dispatch') {
    sb.seq += 1;
    const taskId = `demo-task-${sb.seq}`;
    const rawMember = String(body.member || 'auto');
    const chosenMember = rawMember === 'auto' ? 'codex' : rawMember;
    const useWorktree = Boolean(body.worktree);
    const branchName = useWorktree ? `collab/feat/${taskId}` : null;
    const newTask: TaskRow = {
      task_id: taskId,
      batch_id: typeof body.batch_id === 'string' && body.batch_id ? body.batch_id : 'demo-batch-01',
      project_dir: String(body.project_dir || '/workspace/collab-demo'),
      member: chosenMember,
      role: 'implementer',
      channel: 'desktop-native',
      title: String(body.title || String(body.prompt || 'New Task').slice(0, 48)),
      prompt: String(body.prompt || ''),
      state: 'running',
      branch_name: branchName,
      worktree_path: useWorktree ? `/workspace/worktrees/${taskId}` : null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    sb.overview.tasks.unshift(newTask);
    if (useWorktree && branchName) {
      sb.overview.worktrees.unshift({
        task_id: taskId,
        member: chosenMember,
        branch_name: branchName,
        worktree_path: `/workspace/worktrees/${taskId}`,
        state: 'active',
        isolated_port: 24500 + (sb.seq % 400),
        verify_status: 'pending',
        touched_files: ['src/routes-v4.mjs'],
      });
    }
    appendDemoLog(sb, taskId, `[${chosenMember}] dispatched: ${newTask.title}`);
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'task.dispatched', chosenMember, `Dispatched ${taskId}: ${newTask.title}`, taskId);
    return cloneJson({ ok: true, task: newTask });
  }

  if (pathOnly === '/api/tasks/dependencies') {
    const taskId = String(body.task_id || '');
    const deps = Array.isArray(body.depends_on) ? body.depends_on.map(String) : [];
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) task.depends_on = deps;
    recordDemoEvent(sb, 'task.dependencies_updated', 'operator', `Updated dependencies on ${taskId}`, taskId);
    return { ok: true, task_id: taskId, depends_on: deps };
  }

  if (pathOnly === '/api/tasks/steer' || pathOnly === '/api/v4/steering') {
    sb.seq += 1;
    const taskId = String(body.task_id || 'demo-run-01');
    const note = {
      steering_id: `str_${sb.seq}`,
      task_id: taskId,
      priority: String(body.priority || 'high'),
      actor: String(body.actor || 'operator'),
      instruction: String(body.instruction || '').trim(),
      status: 'pending',
      created_at: nowIso,
    };
    sb.steeringNotes.unshift(note);
    sb.traceReplay.steps.push({
      ts: nowIso,
      kind: 'steering',
      task_id: taskId,
      actor: note.actor,
      label: `Mid-flight steer: ${note.instruction.slice(0, 72)}`,
      state: 'pending',
      forkable: false,
    });
    sb.traceReplay.steps_count = sb.traceReplay.steps.length;
    appendDemoLog(sb, taskId, `[steer:${note.priority}] ${note.instruction}`);
    recordDemoEvent(sb, 'steering.created', note.actor, `Queued steering note on ${taskId}`, taskId);
    return cloneJson({ ok: true, note });
  }

  if (pathOnly === '/api/v4/steering/ack') {
    const steeringId = String(body.steering_id || '');
    const note = sb.steeringNotes.find((n) => n.steering_id === steeringId);
    if (note) note.status = 'acknowledged';
    recordDemoEvent(sb, 'steering.acknowledged', 'operator', `Acknowledged steering ${steeringId}`);
    return { ok: true, steering_id: steeringId, status: 'acknowledged' };
  }

  if (pathOnly === '/api/v4/inbox/dismiss') {
    const targetId = String(body.target_id || '');
    sb.reviewInbox.p1 = sb.reviewInbox.p1.filter((item) => item.id !== targetId);
    sb.reviewInbox.p2 = sb.reviewInbox.p2.filter((item) => item.id !== targetId);
    recomputeDemoInboxAndMetrics(sb);
    return { ok: true, dismissed: targetId };
  }

  if (pathOnly === '/api/v4/diff/tamper-check' || pathOnly === '/api/v4/tamper-scan') {
    return runDemoTamperScan(String(body.diff_text || body.diff || ''));
  }

  if (pathOnly === '/api/v4/parallelism/check') {
    const files = Array.isArray(body.files) ? body.files.map(String).filter(Boolean) : [];
    const agentsCount = Math.max(1, Number(body.agents_count || 2));
    const coreHits = files.filter((f) => /dashboard\.mjs|db\.mjs|routes-v4\.mjs|App\.tsx/i.test(f));
    const couplingScore = Math.min(100, agentsCount <= 1 || files.length <= 1 ? 0 : coreHits.length * 32 + Math.max(0, files.length - 1) * 14);
    const recommendation = couplingScore >= 55 ? 'prefer_single_agent' : (couplingScore >= 22 ? 'caution_shared_core' : 'parallel_safe');
    const reason = recommendation === 'prefer_single_agent'
      ? `High coupling (${couplingScore}/100) across shared core files (${coreHits.join(', ') || files.join(', ')}); sequential single-agent run avoids merge rework.`
      : recommendation === 'caution_shared_core'
        ? `Moderate coupling (${couplingScore}/100) across ${files.length} files; claim strict file ownership leases before parallel edits.`
        : `Low coupling (${couplingScore}/100); safe to run across isolated Git worktrees.`;
    return { recommendation, coupling_score: couplingScore, shared_hubs: coreHits.map((p) => ({ path: p, touched_dependents: 2 })), reason };
  }

  if (pathOnly === '/api/route/recommend') {
    const text = `${String(body.prompt || '')} ${String(body.role || '')}`.toLowerCase();
    let recommended = 'codex';
    let lane = 'backend_core';
    let reason = 'Matched backend, concurrency, or verification scope.';
    if (/ui|css|layout|design|contrast|drawer|theme/.test(text)) {
      recommended = 'claude';
      lane = 'aesthetics_ui';
      reason = 'Matched frontend UI, CSS tokens, or visual accessibility scope.';
    } else if (/test|wsl|linux|cli|bench|regression/.test(text)) {
      recommended = 'dsh';
      lane = 'grunt_ops';
      reason = 'Matched Linux test suite or CLI verification lane.';
    } else if (/research|survey|compare|audit|critique/.test(text)) {
      recommended = 'muse';
      lane = 'research_critique';
      reason = 'Matched independent research and adversarial critique lane.';
    } else if (/readme|doc|copy|zh|bilingual/.test(text)) {
      recommended = 'agy';
      lane = 'copywriting_docs';
      reason = 'Matched bilingual copywriting and documentation lane.';
    }
    return { ok: true, recommended_member: recommended, lane, reason };
  }

  if (pathOnly === '/api/worktrees/comments/add' || /^\/api\/worktrees\/[^/]+\/comments$/.test(pathOnly)) {
    sb.seq += 1;
    const match = /^\/api\/worktrees\/([^/]+)\/comments$/.exec(pathOnly);
    const taskId = String(body.task_id || match?.[1] || 'demo-run-01');
    const comment: WorktreeCommentRow = {
      id: sb.seq,
      task_id: taskId,
      file_path: String(body.file_path || 'src/routes-v4.mjs'),
      line_no: Math.max(1, Number(body.line_no || 1)),
      side: body.side === 'old' ? 'old' : 'new',
      author: String(body.author || 'reviewer'),
      body: String(body.body || '').trim(),
      status: 'open',
      created_at: nowIso,
    };
    if (!sb.commentsByTask[taskId]) sb.commentsByTask[taskId] = [];
    sb.commentsByTask[taskId].push(comment);
    syncDemoManifestComments(sb, taskId);
    recordDemoEvent(sb, 'comment.added', comment.author, `Commented on ${comment.file_path}:L${comment.line_no}`, taskId);
    return cloneJson({ ok: true, comment });
  }

  if (pathOnly === '/api/worktrees/comments/resolve') {
    const commentId = Number(body.comment_id);
    const nextStatus = body.status === 'open' ? 'open' : 'resolved';
    for (const [tid, list] of Object.entries(sb.commentsByTask)) {
      const target = list.find((c) => c.id === commentId);
      if (target) {
        target.status = nextStatus;
        target.updated_at = nowIso;
        syncDemoManifestComments(sb, tid);
        break;
      }
    }
    return { ok: true, comment_id: commentId, status: nextStatus };
  }

  if (pathOnly === '/api/worktrees/verify') {
    const taskId = String(body.task_id || 'demo-run-01');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt) wt.verify_status = 'passed';
    const manifest = getOrBuildManifest(sb, taskId);
    manifest.verify_status = 'passed';
    manifest.verified_head_sha = manifest.head_sha || '3c82b1d70e11a8c44521';
    const wn = sb.topology.nodes.find((n) => n.id === `worktree:${taskId}`);
    if (wn) {
      wn.status = 'passed';
      wn.meta.verify_status = 'passed';
    }
    appendDemoLog(sb, taskId, `[verify] checks passed on ${manifest.branch_name} (${manifest.verified_head_sha?.slice(0, 7)})`);
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'worktree.verified', 'verifier', `Branch ${manifest.branch_name} verified clean`, taskId);
    return { ok: true, task_id: taskId, verify_status: 'passed' };
  }

  if (pathOnly === '/api/worktrees/review') {
    const taskId = String(body.task_id || 'demo-run-01');
    const manifest = getOrBuildManifest(sb, taskId);
    manifest.review_status = 'reviewed_current';
    manifest.reviewed_head_sha = manifest.head_sha || '3c82b1d70e11a8c44521';
    recordDemoEvent(sb, 'worktree.reviewed', 'operator', `Signed off HEAD on ${manifest.branch_name}`, taskId);
    return { ok: true, task_id: taskId, review_status: 'reviewed_current', reviewed_head_sha: manifest.reviewed_head_sha };
  }

  if (pathOnly === '/api/worktrees/rework') {
    const taskId = String(body.task_id || 'demo-run-01');
    const extraNote = String(body.extra_note || '').trim();
    const list = sb.commentsByTask[taskId] || [];
    let sentCount = 0;
    for (const c of list) {
      if (c.status === 'open') {
        c.status = 'sent';
        sentCount += 1;
      }
    }
    syncDemoManifestComments(sb, taskId);
    if (extraNote) {
      sb.seq += 1;
      sb.steeringNotes.unshift({
        steering_id: `str_${sb.seq}`,
        task_id: taskId,
        priority: 'high',
        actor: 'reviewer',
        instruction: extraNote,
        status: 'pending',
        created_at: nowIso,
      });
    }
    appendDemoLog(sb, taskId, `[rework] sent ${sentCount} comment(s)${extraNote ? ` + note: ${extraNote}` : ''}`);
    recordDemoEvent(sb, 'worktree.rework_dispatched', 'reviewer', `Sent rework feedback for ${taskId}`, taskId);
    return { ok: true, task_id: taskId, sent_comments: sentCount };
  }

  if (pathOnly === '/api/worktrees/merge') {
    const taskId = String(body.task_id || 'demo-run-01');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt) wt.state = 'cleaned';
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) {
      task.state = 'completed';
      task.completed_at = nowIso;
      task.updated_at = nowIso;
    }
    sb.overview.merge_queue = sb.overview.merge_queue.filter((m) => m.task_id !== taskId);
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((item) => item.task_id !== taskId);
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'worktree.merged', 'operator', `Verified & merged ${wt?.branch_name || taskId}`, taskId);
    return { ok: true, task_id: taskId, merged: true };
  }

  if (pathOnly === '/api/merge-queue/enqueue') {
    const taskId = String(body.task_id || '');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt && !sb.overview.merge_queue.some((m) => m.task_id === taskId)) {
      sb.seq += 1;
      sb.overview.merge_queue.push({
        id: sb.seq,
        task_id: taskId,
        repo_dir: '/workspace/collab-demo',
        branch_name: wt.branch_name,
        status: 'ready',
        priority: 100,
        check_summary: wt.verify_status === 'passed' ? 'Verified checks pass' : 'Awaiting verify',
      });
    }
    recordDemoEvent(sb, 'merge_queue.enqueued', 'operator', `Enqueued ${wt?.branch_name || taskId} into merge queue`, taskId);
    return { ok: true, task_id: taskId };
  }

  if (pathOnly === '/api/merge-queue/validate') {
    return { ok: true, valid: true, queue_length: sb.overview.merge_queue.length, conflicts: 0 };
  }

  if (pathOnly === '/api/merge-queue/process') {
    const merged = sb.overview.merge_queue.map((m) => ({ task_id: m.task_id, branch_name: m.branch_name }));
    for (const item of merged) {
      const wt = sb.overview.worktrees.find((w) => w.task_id === item.task_id);
      if (wt) wt.state = 'cleaned';
      const task = sb.overview.tasks.find((t) => t.task_id === item.task_id);
      if (task) {
        task.state = 'completed';
        task.completed_at = nowIso;
        task.updated_at = nowIso;
      }
    }
    sb.overview.merge_queue = [];
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'merge_queue.processed', 'operator', `Merged ${merged.length} verified branch(es)`);
    return { ok: true, merged, failed: [] };
  }

  if (pathOnly === '/api/rooms/create' || pathOnly === '/api/rooms') {
    sb.seq += 1;
    const rawName = String(body.name || `room-${sb.seq}`).trim();
    const room = {
      room_id: `room_${rawName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`,
      name: rawName,
      room_dir: String(body.project_dir || '/workspace/collab-demo'),
      goal: String(body.goal || 'Coordinate shared edits and file leases across active agents.'),
      active_claims: [],
      logs: [{ id: sb.seq, actor: 'operator', kind: 'decision', message: `Created shared room ${rawName}.`, created_at: nowIso }],
    };
    sb.rooms.unshift(room);
    recordDemoEvent(sb, 'room.created', 'operator', `Created shared room ${rawName}`);
    return cloneJson({ ok: true, room });
  }

  if (pathOnly === '/api/rooms/log') {
    sb.seq += 1;
    const roomId = String(body.room_id || sb.rooms[0]?.room_id || '');
    const room = sb.rooms.find((r) => r.room_id === roomId) || sb.rooms[0];
    const entry = {
      id: sb.seq,
      actor: String(body.actor || 'operator'),
      kind: String(body.kind || 'decision'),
      message: String(body.message || '').trim(),
      created_at: nowIso,
    };
    if (room && entry.message) room.logs.unshift(entry);
    recordDemoEvent(sb, 'room.logged', entry.actor, entry.message);
    return cloneJson({ ok: true, entry });
  }

  if (pathOnly === '/api/playbooks/run') {
    sb.seq += 1;
    const taskId = `demo-pb-${sb.seq}`;
    const pb = String(body.playbook || 'team-sprint');
    const goal = String(body.goal || 'Multi-agent workflow');
    const newTask: TaskRow = {
      task_id: taskId,
      batch_id: `batch_${pb}`,
      project_dir: String(body.project_dir || '/workspace/collab-demo'),
      member: 'codex',
      role: 'implementer',
      channel: 'desktop-native',
      title: `[${pb}] ${goal.slice(0, 44)}`,
      prompt: goal,
      state: 'running',
      created_at: nowIso,
      updated_at: nowIso,
    };
    sb.overview.tasks.unshift(newTask);
    recomputeDemoInboxAndMetrics(sb);
    recordDemoEvent(sb, 'playbook.started', 'operator', `Started workflow ${pb}`, taskId);
    return cloneJson({ ok: true, task: newTask });
  }

  if (pathOnly === '/api/v4/batch-budgets') {
    const batchId = String(body.batch_id || 'batch-new');
    const existing = sb.batchBudgets.find((b) => b.batch_id === batchId);
    const nextRow = {
      batch_id: batchId,
      project_dir: String(body.project_dir || '/workspace/collab-demo'),
      max_tokens: Number(body.max_tokens || 400000),
      max_cost_usd: Number(body.max_cost_usd || 12),
      max_loop_steps: 24,
      status: 'active',
      spent_tokens: existing ? Number(existing.spent_tokens || 0) : 0,
      spent_cost_usd: existing ? Number(existing.spent_cost_usd || 0) : 0,
      paused_reason: null,
      updated_at: nowIso,
    };
    if (existing) Object.assign(existing, nextRow);
    else sb.batchBudgets.unshift(nextRow);
    return cloneJson({ ok: true, budget: nextRow });
  }

  if (pathOnly === '/api/mcp-hub/register') {
    const id = String(body.id || `mcp-${++sb.seq}`);
    const srv = {
      id,
      name: id,
      transport: String(body.transport || 'stdio'),
      enabled: true,
      status: 'healthy',
      tools_count: 4,
      client_presence: { antigravity: 'present', claude: 'present', codex: 'present' },
    };
    sb.mcpServers.push(srv);
    return cloneJson({ ok: true, server: srv });
  }

  if (pathOnly === '/api/mcp-hub/import') return { ok: true, imported: sb.mcpServers.length };

  if (pathOnly === '/api/memory/write') {
    const slug = String(body.slug || `note-${++sb.seq}`);
    const title = String(body.title || slug);
    const project = String(body.project || 'collab-demo');
    const content = String(body.content || '');
    const tier = String(body.trust_tier || 'observed');
    sb.memoryResults.unshift({ slug, project, title, trust_tier: tier, preview: content.slice(0, 180), updated_at: nowIso });
    sb.memoryFreshness.notes.unshift({
      slug,
      project,
      title,
      trust_tier: tier,
      updated_at: nowIso,
      referenced_paths: 0,
      missing_paths: [],
      freshness_status: 'fresh',
    });
    sb.memoryFreshness.total_notes = sb.memoryFreshness.notes.length;
    return { ok: true, slug };
  }

  if (pathOnly === '/api/toolkit/ast') {
    const pat = String(body.pattern || '');
    return {
      ok: true,
      engine: 'ast-grep (demo)',
      pattern: pat,
      matches: [
        { file: 'src/routes-v4.mjs', line: 231, snippet: `// matched "${pat}" in route handler` },
        { file: 'src/collab-v6.mjs', line: 493, snippet: `// matched "${pat}" in governance core` },
      ],
    };
  }

  if (pathOnly === '/api/graph/scan-assets') return { ok: true, assets_upserted: 5, edges_upserted: 5 };
  if (pathOnly === '/api/probe') {
    recordDemoEvent(sb, 'member.probed', 'operator', 'Probed all 5 assistants (all healthy)');
    return cloneJson({ ok: true, members: sb.overview.members });
  }
  if (pathOnly === '/api/setup/apply') return { ok: true, applied: true, synced_clients: ['claude-code', 'codex', 'antigravity'] };
  if (pathOnly === '/api/system/bootstrap') {
    return {
      ok: true,
      hydrated_at: nowIso,
      projects_scanned: 2,
      total_assets_scanned: 148,
      total_edges_scanned: 312,
      recipes_total: 20,
      brakes_added: 3,
      triggers_added: 3,
      memories_seeded: 2,
    };
  }

  // ---- v6 AI Governance Mutations ----
  if (pathOnly === '/api/v6/governance/pause') {
    const paused = Boolean(body.paused);
    sb.v6.governance.fleet_paused = paused;
    sb.v6.governance.fleet_pause_reason = String(body.reason || (paused ? 'Global pause triggered' : ''));
    if (paused) {
      sb.v6.fleet.totals.paused_workers = sb.v6.fleet.totals.total_workers;
      sb.v6.fleet.totals.active_workers = 0;
    } else {
      sb.v6.fleet.totals.paused_workers = 10;
      sb.v6.fleet.totals.active_workers = 184;
    }
    recordDemoEvent(sb, paused ? 'v6.fleet.paused' : 'v6.fleet.resumed', 'operator', paused ? 'Global Fleet Pause engaged' : 'Global Fleet resumed');
    return { ok: true, paused, reason: sb.v6.governance.fleet_pause_reason };
  }

  if (pathOnly === '/api/v6/governance/tier') {
    const tier = String(body.tier || 'tier_2_risk_gated');
    const cfg = DEMO_TIER_CONFIGS[tier] || DEMO_TIER_CONFIGS.tier_2_risk_gated;
    sb.v6.governance.active_tier = tier;
    sb.v6.governance.tier_config = { ...cfg };
    sb.v6.governance.process_tax_pct = Number(cfg.max_process_tax_pct || 15);
    recordDemoEvent(sb, 'v6.governance.tier_changed', 'operator', `Switched governance tier to ${tier}`);
    return cloneJson({ ok: true, active_tier: tier, tier_config: cfg });
  }

  if (pathOnly === '/api/v6/governance/taint-check' || pathOnly === '/api/v6/governance/taint-scan') {
    const result = runDemoTaintScan(String(body.content ?? body.text ?? ''), String(body.source_kind ?? body.sourceKind ?? 'external_untrusted'));
    if (result.injection_detected) {
      const charter = sb.v6.governance.charter as Array<Record<string, unknown>>;
      const rule = charter.find((r) => r.rule_id === 'never-tainted-control-exec');
      if (rule) rule.hit_count = Number(rule.hit_count || 0) + 1;
      recordDemoEvent(sb, 'v6.taint.blocked', 'camel-guard', `Blocked ${result.findings.length} control-plane taint finding(s)`);
    }
    return result;
  }

  if (pathOnly === '/api/v6/escalations/decide') {
    const clusterKey = String(body.cluster_key || '');
    const decision = String(body.decision || 'approve');
    const idx = sb.v6.escalations.clusters.findIndex((c) => c.cluster_key === clusterKey);
    let resolvedCount = 0;
    if (idx >= 0) {
      resolvedCount = Number(sb.v6.escalations.clusters[idx].count || 1);
      sb.v6.escalations.clusters.splice(idx, 1);
    }
    sb.v6.escalations.total_open = Math.max(0, sb.v6.escalations.total_open - resolvedCount);
    sb.v6.escalations.cluster_count = sb.v6.escalations.clusters.length;
    sb.v6.escalations.compression_ratio = sb.v6.escalations.cluster_count > 0
      ? Number((sb.v6.escalations.total_open / sb.v6.escalations.cluster_count).toFixed(1))
      : 1.0;
    sb.v6.governance.compression_ratio = sb.v6.escalations.compression_ratio;
    for (const fc of sb.v6.fleet.clusters) {
      if ((clusterKey === 'auth-middleware-schema' && fc.cluster_key === 'backend-core')
        || (clusterKey === 'external-doc-taint' && fc.cluster_key === 'research-scouts')) {
        fc.open_escalations = 0;
      }
    }
    recordDemoEvent(sb, 'v6.escalation.decided', 'operator', `Batch ${decision} on ${clusterKey} (${resolvedCount} items)`);
    return { ok: true, cluster_key: clusterKey, decision, resolved_count: resolvedCount };
  }

  if (pathOnly === '/api/v6/institutions/compile') {
    sb.seq += 1;
    const tier = String(body.tier || 'L2_automated_check');
    const item = {
      institution_id: `inst-${sb.seq}`,
      tier,
      title: String(body.title || 'Compiled Invariant').trim(),
      trigger_pattern: String(body.trigger_pattern || 'operator-compiled'),
      executable_check: String(body.executable_check || 'npm test'),
      rationale: String(body.rationale || '').trim(),
      hit_count: 1,
      false_positive_count: 0,
      status: 'active',
    };
    sb.v6.institutions.items.unshift(item);
    sb.v6.institutions.rot_audit.total_active = sb.v6.institutions.items.length;
    recordDemoEvent(sb, 'v6.institution.compiled', 'operator', `Compiled ${tier}: ${item.title}`);
    return cloneJson({ ok: true, institution: item });
  }

  if (pathOnly === '/api/v6/routines/trigger') {
    const routineId = String(body.routine_id || '');
    const rt = sb.v6.routines.routines.find((r) => r.routine_id === routineId);
    if (!rt) return { ok: true, coalesced: false, status: 'triggered' };
    const lastMs = Date.parse(String(rt.last_fired_at || '')) || 0;
    const windowMs = Number(rt.coalesce_window_ms || 30000);
    if (Date.now() - lastMs < windowMs) {
      rt.coalesced_skips = Number(rt.coalesced_skips || 0) + 1;
      recordDemoEvent(sb, 'v6.routine.coalesced', 'scheduler', `Coalesced routine ${routineId} inside dedup window`);
      return { ok: true, routine_id: routineId, coalesced: true, status: 'coalesced' };
    }
    rt.fire_count = Number(rt.fire_count || 0) + 1;
    rt.spent_usd = Number((Number(rt.spent_usd || 0) + 0.02).toFixed(2));
    rt.last_fired_at = nowIso;
    recordDemoEvent(sb, 'v6.routine.triggered', 'scheduler', `Triggered routine ${routineId}`);
    return { ok: true, routine_id: routineId, coalesced: false, status: 'triggered' };
  }

  return { ok: true, demo_sandbox: true };
}

export function resolveDemoGet(url: string): unknown {
  const sb = getDemoSandbox();
  const [pathOnly, queryStr = ''] = url.split('?');
  const qs = new URLSearchParams(queryStr);

  if (pathOnly === '/api/overview') return cloneJson(sb.overview);
  if (pathOnly === '/api/workspaces') return cloneJson({ projects: sb.overview.workspaces });
  if (pathOnly === '/api/glance') return cloneJson(sb.overview.glance);
  if (pathOnly === '/api/health') return { ok: true, version: '6.0.0', uptime_sec: 1420, db: 'demo' };
  if (pathOnly === '/api/setup/plan') {
    return {
      ok: true,
      dry_run: true,
      profile: 'cockpit',
      detected_clients: [
        { id: 'claude-code', name: 'Claude Code', exists: true, server_count: 3, will_sync: true },
        { id: 'codex', name: 'Codex', exists: true, server_count: 2, will_sync: true },
        { id: 'antigravity', name: 'Antigravity', exists: true, server_count: 3, will_sync: true },
        { id: 'cursor', name: 'Cursor', exists: false, server_count: 0, will_sync: false },
      ],
      target_clients: ['claude-code', 'codex', 'antigravity'],
    };
  }
  if (pathOnly === '/api/v5/worktrees/preflight') return cloneJson(buildDemoPreflight());
  if (pathOnly === '/api/evidence') {
    const taskId = qs.get('task_id') || undefined;
    return cloneJson({ receipts: buildDemoEvidenceReceipts(taskId) });
  }
  if (pathOnly === '/api/system/evolve') return cloneJson(buildDemoEvolution());
  if (pathOnly === '/api/v4/demo-bundle') {
    return cloneJson({
      review_inbox: sb.reviewInbox,
      worktree_collisions: sb.worktreeCollisions,
      handoff_contracts: sb.handoffContracts,
      steering_notes: sb.steeringNotes,
      trace_replay: sb.traceReplay,
      memory_freshness: sb.memoryFreshness,
      rule_parity: sb.ruleParity,
      batch_budgets: sb.batchBudgets,
      mcp_token_budget: sb.mcpTokenBudget,
      deferred_resumes: sb.deferredResumes,
    });
  }
  if (pathOnly === '/api/v4/review-inbox') {
    const proj = (qs.get('project_dir') || '').trim().toLowerCase();
    if (!proj) return cloneJson(sb.reviewInbox);
    const taskProj = new Map(sb.overview.tasks.map((t) => [t.task_id, (t.project_dir || '').toLowerCase()]));
    const keep = (item: AttentionItem) => !item.task_id || !taskProj.has(item.task_id) || taskProj.get(item.task_id) === proj;
    const p0 = sb.reviewInbox.p0.filter(keep);
    const p1 = sb.reviewInbox.p1.filter(keep);
    const p2 = sb.reviewInbox.p2.filter(keep);
    return cloneJson({
      ...sb.reviewInbox,
      counts: { p0: p0.length, p1: p1.length, p2: p2.length, total: p0.length + p1.length + p2.length },
      p0,
      p1,
      p2,
    });
  }
  if (pathOnly === '/api/v4/worktrees/collisions') return cloneJson(sb.worktreeCollisions);
  if (pathOnly === '/api/v4/handoffs') {
    const taskId = qs.get('task_id');
    const handoffs = taskId
      ? sb.handoffContracts.filter((h) => h.from_task_id === taskId || h.to_task_id === taskId)
      : sb.handoffContracts;
    return cloneJson({ handoffs });
  }
  if (pathOnly === '/api/v4/steering') {
    const taskId = qs.get('task_id');
    const notes = taskId ? sb.steeringNotes.filter((n) => n.task_id === taskId) : sb.steeringNotes;
    return cloneJson({ notes });
  }
  if (pathOnly === '/api/v4/trace-replay') {
    const taskId = qs.get('task_id');
    if (taskId) {
      const hasExact = sb.traceReplay.steps.some((s) => s.task_id === taskId);
      const filtered = hasExact ? sb.traceReplay.steps.filter((s) => s.task_id === taskId) : sb.traceReplay.steps;
      return cloneJson({
        batch_id: sb.traceReplay.batch_id,
        tasks_count: sb.traceReplay.tasks_count,
        steps_count: filtered.length,
        steps: filtered,
      });
    }
    return cloneJson(sb.traceReplay);
  }
  if (pathOnly === '/api/v4/memory/freshness') return cloneJson(sb.memoryFreshness);
  if (pathOnly === '/api/v4/rules/parity') return cloneJson(sb.ruleParity);
  if (pathOnly === '/api/v4/batch-budgets') return cloneJson({ budgets: sb.batchBudgets });
  if (pathOnly === '/api/v4/mcp/token-budget') return cloneJson(sb.mcpTokenBudget);
  if (pathOnly === '/api/v4/deferred-resumes') return cloneJson({ resumes: sb.deferredResumes });
  if (pathOnly === '/api/v5/topology') return cloneJson(sb.topology);
  if (pathOnly === '/api/v5/worktrees/diff') {
    const taskId = qs.get('task_id') || 'demo-run-01';
    return cloneJson(getOrBuildManifest(sb, taskId));
  }
  if (pathOnly === '/api/v5/worktrees/file-diff') {
    const taskId = qs.get('task_id') || 'demo-run-01';
    const filePath = qs.get('path') || 'src/routes-v4.mjs';
    const diff = buildDemoWorktreeFileDiff(taskId, filePath);
    diff.comments = (sb.commentsByTask[taskId] || []).filter((c) => c.file_path === filePath);
    return cloneJson(diff);
  }
  if (pathOnly === '/api/worktrees/comments') {
    const taskId = qs.get('task_id') || 'demo-run-01';
    return cloneJson({ comments: sb.commentsByTask[taskId] || [] });
  }
  if (pathOnly === '/api/v5/tasks/steps') {
    const taskId = qs.get('task_id') || 'demo-run-01';
    return cloneJson(buildDemoTaskSteps(taskId));
  }
  if (pathOnly === '/api/v5/ui-layout') {
    const scope = qs.get('scope') || 'topology:global';
    return cloneJson({ scope, layout: sb.uiLayouts[scope] || { pinnedNodes: {} }, updated_at: null });
  }
  if (pathOnly.startsWith('/api/v6/')) {
    if (pathOnly === '/api/v6/governance/overview') return cloneJson(sb.v6.governance);
    if (pathOnly === '/api/v6/escalations') return cloneJson(sb.v6.escalations);
    if (pathOnly === '/api/v6/institutions') return cloneJson(sb.v6.institutions);
    if (pathOnly === '/api/v6/fleet/overview') return cloneJson(sb.v6.fleet);
    if (pathOnly === '/api/v6/arena') return cloneJson(sb.v6.arena);
    if (pathOnly === '/api/v6/war-rooms') return cloneJson(sb.v6.war_rooms);
    if (pathOnly === '/api/v6/routines') return cloneJson(sb.v6.routines);
    if (pathOnly === '/api/v6/microapps') return cloneJson(sb.v6.microapps);
    if (pathOnly === '/api/v6/finops/cache-flamegraph') return cloneJson(sb.v6.finops);
    if (pathOnly === '/api/v6/protocols') return cloneJson(sb.v6.protocols);
    return cloneJson(sb.v6);
  }
  if (pathOnly === '/api/mcp-hub') return cloneJson({ servers: sb.mcpServers });
  if (pathOnly === '/api/mcp-hub/tools') {
    const q = (qs.get('q') || '').trim().toLowerCase();
    const matches = q
      ? DEMO_MCP_TOOLS.filter((t) =>
          t.server.toLowerCase().includes(q)
          || t.name.toLowerCase().includes(q)
          || t.description.toLowerCase().includes(q),
        )
      : DEMO_MCP_TOOLS;
    return cloneJson({ matches });
  }
  if (pathOnly === '/api/skills-hub') {
    return {
      skills: [
        { name: 'anti-slop-ui-craft', title: 'Anti-Slop UI Craft', description: 'DESIGN.md tokens and pre-delivery visual gates', canonical_client: 'claude', secret_inline: false },
        { name: 'vibe-coding-engineering-spec', title: 'Engineering Spec Loop', description: 'OpenSpec contract and verification checklist', canonical_client: 'antigravity', secret_inline: false },
        { name: 'humanizer-copy-craft', title: 'Humanizer Copy', description: 'Direct plain prose without AI cliches', canonical_client: 'codex', secret_inline: false },
      ],
    };
  }
  if (pathOnly === '/api/skills/guides') {
    const allGuides = [
      { id: 'ui-tokens', name: 'Monochrome Design Tokens', topic: 'ui-design', tags: ['linear', 'vercel'], when_to_use: 'Obsidian dark & crisp hairline card tokens', path: 'DESIGN.md' },
      { id: 'motion-rules', name: 'Spring Drawer & Motion Budget', topic: 'motion-ui', tags: ['motion', 'accessibility'], when_to_use: 'Sub-260ms drawer springs and 0ms cmdk', path: 'web/src/styles/app.css' },
      { id: 'copy-craft', name: 'Bilingual Engineering Copy Craft', topic: 'copywriting', tags: ['docs', 'i18n'], when_to_use: 'Direct technical prose across EN and ZH', path: 'README.md' },
    ];
    const q = (qs.get('q') || '').trim().toLowerCase();
    const matches = q
      ? allGuides.filter((g) =>
          g.name.toLowerCase().includes(q)
          || g.topic.toLowerCase().includes(q)
          || g.when_to_use.toLowerCase().includes(q)
          || g.tags.some((tag) => tag.toLowerCase().includes(q)),
        )
      : allGuides;
    return { local_guides_loaded: true, matches };
  }
  if (pathOnly === '/api/graph/assets' || pathOnly === '/api/graph/overview') {
    const assets = [
      { asset_id: 'ast_1', kind: 'module', name: 'dashboard.mjs', ref_path: 'src/dashboard.mjs', pagerank: 0.94, scope_status: 'in_scope' },
      { asset_id: 'ast_2', kind: 'module', name: 'collab-v4.mjs', ref_path: 'src/collab-v4.mjs', pagerank: 0.86, scope_status: 'in_scope' },
      { asset_id: 'ast_3', kind: 'module', name: 'routes-v4.mjs', ref_path: 'src/routes-v4.mjs', pagerank: 0.78, scope_status: 'in_scope' },
      { asset_id: 'ast_4', kind: 'module', name: 'db.mjs', ref_path: 'src/db.mjs', pagerank: 0.98, scope_status: 'in_scope' },
      { asset_id: 'ast_5', kind: 'module', name: 'TodayView.tsx', ref_path: 'web/src/views/TodayView.tsx', pagerank: 0.72, scope_status: 'in_scope' },
    ];
    const edges = [
      { from_asset_id: 'ast_1', to_asset_id: 'ast_3', relation: 'calls' },
      { from_asset_id: 'ast_3', to_asset_id: 'ast_2', relation: 'depends_on' },
      { from_asset_id: 'ast_2', to_asset_id: 'ast_4', relation: 'queries' },
      { from_asset_id: 'ast_1', to_asset_id: 'ast_4', relation: 'queries' },
      { from_asset_id: 'ast_5', to_asset_id: 'ast_1', relation: 'fetches' },
    ];
    return { assets, edges, asset_edges: edges };
  }
  if (pathOnly === '/api/graph/rank') {
    return {
      ranked: [
        { asset_id: 'ast_4', rank_score: 0.98 },
        { asset_id: 'ast_1', rank_score: 0.94 },
        { asset_id: 'ast_2', rank_score: 0.86 },
        { asset_id: 'ast_3', rank_score: 0.78 },
        { asset_id: 'ast_5', rank_score: 0.72 },
      ],
    };
  }
  if (pathOnly === '/api/approvals') return cloneJson({ approvals: sb.approvalsList, brakes: sb.brakes });
  if (pathOnly === '/api/rooms') {
    const roomId = qs.get('room_id');
    if (roomId) {
      const found = sb.rooms.find((r) => r.room_id === roomId) || sb.rooms[0];
      return cloneJson({ room: found || null });
    }
    return cloneJson({ rooms: sb.rooms });
  }
  if (pathOnly === '/api/tasks/logs') {
    const taskId = qs.get('task_id') || 'demo-run-01';
    return cloneJson({ logs: sb.logsByTask[taskId] || [] });
  }
  if (pathOnly === '/api/artifacts') return { artifacts: [] };
  if (pathOnly === '/api/doctor') {
    return {
      overall: 'healthy',
      pass_count: 8,
      total_checks: 8,
      checks: [
        { id: 'sqlite_integrity', status: 'pass', detail: 'integrity=ok' },
        { id: 'agent_mail_hub', status: 'pass', detail: 'mcp-agent-mail v0.3.41 online' },
        { id: 'agent_roster', status: 'pass', detail: '5/5 ready' },
      ],
    };
  }
  if (pathOnly === '/api/triggers') return { triggers: [{ trigger_id: 'trg_1', name: 'quiet-self-check', kind: 'interval', action: 'self_check', interval_sec: 900, enabled: true }] };
  if (pathOnly === '/api/webhooks') return { webhooks: [] };
  if (pathOnly === '/api/events') return cloneJson({ events: sb.events });
  if (pathOnly === '/api/recipes') return { recipes: [{ recipe_id: 'team-sprint', name: 'Team Sprint', description: '5-lane squad build + cross-family review', template: 'Plan -> Build -> Verify -> Review' }] };
  if (pathOnly === '/api/memory') {
    const project = (qs.get('project') || '').trim().toLowerCase();
    const results = project
      ? sb.memoryResults.filter((m) => m.project.toLowerCase().includes(project) || project === 'collab-hub')
      : sb.memoryResults;
    return cloneJson({ results: results.length > 0 ? results : sb.memoryResults });
  }
  return {};
}
