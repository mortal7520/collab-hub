import {
  buildDemoBlastRadius,
  buildDemoCompressResult,
  buildDemoEvidenceReceipts,
  buildDemoTaskSteps,
  buildDemoWorktreeFileDiff,
  buildDemoWorktreeManifest,
  createInitialDemoSandbox,
  DEMO_GUIDES,
  DEMO_MCP_TOOLS,
  DEMO_STATIC,
  DEMO_TIER_CONFIGS,
  runDemoTaintScan,
  runDemoTamperScan,
  type DemoSandboxState,
} from './demoData';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';
import { normalizeTaskLog } from './taskLogFeed';
import type { AttentionItem, LiveLogEntry, TaskRow, UiLayoutState, WorktreeCommentRow, WorktreeDiffManifest } from './types';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
let demoSandbox: DemoSandboxState | null = null;
const getSb = (): DemoSandboxState => (demoSandbox ??= createInitialDemoSandbox());

export const getDemoTaskLogs = (taskId: string): LiveLogEntry[] =>
  (getSb().logsByTask[taskId] || []).map((row) => normalizeTaskLog(taskId, row));

export function seedInitialDemoWorkbenchStore() {
  const store = useWorkbenchStore.getState();
  const sb = getSb();
  store.setSseStatus('demo');
  store.markHelloReceived('e12-l24');
  for (const tid of Object.keys(sb.logsByTask)) {
    const entries = getDemoTaskLogs(tid);
    if (entries.length > 0) store.seedTaskLogs(tid, entries);
  }
  const ev = sb.events[0];
  if (ev) store.pushEvent({ id: `demo-evt-${ev.id}`, cursor: 'e12-l24', type: ev.event_type, task_id: ev.task_id || null, actor: ev.actor, summary: 'Typed handoff contract validated for demo-run-01', at: ev.created_at });
}

export function resetDemoSandbox(): void {
  demoSandbox = createInitialDemoSandbox();
  useWorkbenchStore.getState().resetLogsAndEvents();
  seedInitialDemoWorkbenchStore();
}

function recordEvent(sb: DemoSandboxState, type: string, actor: string, summary: string, taskId: string | null = null) {
  sb.seq += 1;
  const nowIso = new Date().toISOString();
  sb.events.unshift({ id: sb.seq, event_type: type, actor, task_id: taskId, created_at: nowIso });
  if (sb.events.length > 40) sb.events.length = 40;
  useWorkbenchStore.getState().pushEvent({ id: `demo-evt-${sb.seq}`, cursor: `e${sb.seq}-l${sb.seq * 2}`, type, task_id: taskId, actor, summary, at: nowIso });
}

function appendLog(sb: DemoSandboxState, taskId: string, text: string, stream = 'stdout') {
  sb.seq += 1;
  const row = { id: sb.seq, ts: new Date().toISOString(), stream, text };
  (sb.logsByTask[taskId] ??= []).push(row);
  useWorkbenchStore.getState().pushTaskLog(normalizeTaskLog(taskId, row));
}

function recomputeMetrics(sb: DemoSandboxState) {
  const { p0, p1, p2 } = sb.reviewInbox;
  sb.reviewInbox.counts = { p0: p0.length, p1: p1.length, p2: p2.length, total: p0.length + p1.length + p2.length };
  sb.reviewInbox.generated_at = new Date().toISOString();
  const activeWts = sb.overview.worktrees.filter((w) => w.state !== 'cleaned');
  Object.assign(sb.overview.metrics, {
    tasks_total: sb.overview.tasks.length,
    tasks_completed: sb.overview.tasks.filter((t) => t.state === 'completed').length,
    tasks_active: sb.overview.tasks.filter((t) => ['running', 'dispatched', 'dispatching', 'created'].includes(t.state)).length,
    tasks_failed: sb.overview.tasks.filter((t) => t.state === 'failed').length,
    active_worktrees: activeWts.length,
  });
  sb.worktreeCollisions.active_worktrees = activeWts.length;
  sb.worktreeCollisions.worktrees = activeWts.map((w) => ({ ...w }));
  sb.overview.generated_at = new Date().toISOString();
}

function syncManifestComments(sb: DemoSandboxState, taskId: string) {
  const manifest = sb.manifestsByTask[taskId];
  if (!manifest) return;
  const list = sb.commentsByTask[taskId] || [];
  for (const f of manifest.files) {
    const fc = list.filter((c) => c.file_path === f.path);
    f.open_comments = fc.filter((c) => c.status === 'open').length;
    f.sent_comments = fc.filter((c) => c.status === 'sent').length;
    f.resolved_comments = fc.filter((c) => c.status === 'resolved').length;
  }
}

function getOrBuildManifest(sb: DemoSandboxState, taskId: string): WorktreeDiffManifest {
  if (!sb.manifestsByTask[taskId]) {
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    const base = buildDemoWorktreeManifest(taskId);
    if (wt) Object.assign(base, { task_id: wt.task_id, member: wt.member, branch_name: wt.branch_name, verify_status: wt.verify_status });
    sb.manifestsByTask[taskId] = base;
  }
  syncManifestComments(sb, taskId);
  return sb.manifestsByTask[taskId];
}

function pushSteer(sb: DemoSandboxState, taskId: string, actor: string, instruction: string, priority: string, nowIso: string) {
  sb.seq += 1;
  const note = { steering_id: `str_${sb.seq}`, task_id: taskId, priority, actor, instruction, status: 'pending', created_at: nowIso };
  sb.steeringNotes.unshift(note);
  return note;
}

function removeGate(sb: DemoSandboxState, gateId: string) {
  sb.topology.nodes = sb.topology.nodes.filter((n) => n.id !== gateId);
  sb.topology.edges = sb.topology.edges.filter((e) => e.target !== gateId);
}

function completeTask(sb: DemoSandboxState, taskId: string, nowIso: string) {
  const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
  if (wt) wt.state = 'cleaned';
  const task = sb.overview.tasks.find((t) => t.task_id === taskId);
  if (task) Object.assign(task, { state: 'completed', completed_at: nowIso, updated_at: nowIso });
  return wt;
}

function spawnTask(sb: DemoSandboxState, opts: { prefix: string; member: string; title: string; prompt: string; batchId: string; projectDir: string; role?: string; parentId?: string; branch?: string | null; withTopo?: boolean }, nowIso: string) {
  sb.seq += 1;
  const taskId = `${opts.prefix}-${sb.seq}`;
  const branch = opts.branch ?? null;
  const wtPath = branch ? `/workspace/worktrees/${taskId}` : null;
  const task: TaskRow = {
    task_id: taskId, batch_id: opts.batchId, parent_task_id: opts.parentId, depends_on: opts.parentId ? [opts.parentId] : undefined,
    project_dir: opts.projectDir, member: opts.member, role: opts.role || 'implementer', channel: 'desktop-native',
    title: opts.title, prompt: opts.prompt, state: 'running', branch_name: branch, worktree_path: wtPath, created_at: nowIso, updated_at: nowIso,
  };
  sb.overview.tasks.unshift(task);
  if (branch && wtPath) {
    sb.overview.worktrees.unshift({ task_id: taskId, member: opts.member, branch_name: branch, worktree_path: wtPath, state: 'active', isolated_port: 24000 + (sb.seq % 900), verify_status: 'pending', touched_files: ['src/routes-v4.mjs'] });
  }
  if (opts.withTopo && branch) {
    sb.topology.nodes.push(
      { id: `task:${taskId}`, kind: 'task', label: task.title, status: 'running', meta: { task_id: taskId, member: opts.member, branch_name: branch, log_count: 1, steps_total: 4, steps_done: 1, steps_errors: 0 } },
      { id: `worktree:${taskId}`, kind: 'worktree', label: branch, status: 'pending', meta: { task_id: taskId, member: opts.member, branch_name: branch, verify_status: 'pending' } },
    );
    if (opts.parentId) sb.topology.edges.push({ id: `fork:${opts.parentId}:${taskId}`, kind: 'depends_on', source: `task:${opts.parentId}`, target: `task:${taskId}`, label: 'fork', animated: true });
    sb.topology.edges.push({ id: `wt:${taskId}`, kind: 'edits_worktree', source: `task:${taskId}`, target: `worktree:${taskId}`, animated: false });
    Object.assign(sb.topology.summary, { nodes_count: sb.topology.nodes.length, edges_count: sb.topology.edges.length, active_worktrees: sb.overview.worktrees.filter((w) => w.state !== 'cleaned').length });
  }
  return task;
}

function addComment(sb: DemoSandboxState, taskId: string, body: Record<string, unknown>, nowIso: string) {
  sb.seq += 1;
  const comment: WorktreeCommentRow = { id: sb.seq, task_id: taskId, file_path: String(body.file_path || 'src/routes-v4.mjs'), line_no: Math.max(1, Number(body.line_no || 1)), side: body.side === 'old' ? 'old' : 'new', author: String(body.author || 'reviewer'), body: String(body.body || '').trim(), status: 'open', created_at: nowIso };
  (sb.commentsByTask[taskId] ??= []).push(comment);
  syncManifestComments(sb, taskId);
  recordEvent(sb, 'comment.added', comment.author, `Commented on ${comment.file_path}:L${comment.line_no}`, taskId);
  return clone({ ok: true, comment });
}

type PostHandler = (sb: DemoSandboxState, body: Record<string, unknown>, nowIso: string) => unknown;
type GetHandler = (sb: DemoSandboxState, qs: URLSearchParams) => unknown;

const ROUTE_RULES: Array<[RegExp, string, string, string]> = [
  [/ui|css|layout|design|contrast|drawer|theme/, 'claude', 'aesthetics_ui', 'Matched frontend UI, CSS tokens, or visual accessibility scope.'],
  [/test|wsl|linux|cli|bench|regression/, 'dsh', 'grunt_ops', 'Matched Linux test suite or CLI verification lane.'],
  [/research|survey|compare|audit|critique/, 'muse', 'research_critique', 'Matched independent research and adversarial critique lane.'],
  [/readme|doc|copy|zh|bilingual/, 'agy', 'copywriting_docs', 'Matched bilingual copywriting and documentation lane.'],
];

const POST_ROUTES: Record<string, PostHandler> = {
  '/api/graph/blast-radius': (_sb, b) => clone(buildDemoBlastRadius(Array.isArray(b.target_assets) ? String(b.target_assets[0] || '') : '')),
  '/api/context/compress': (_sb, b) => clone(buildDemoCompressResult(String(b.payload ?? b.text ?? ''))),
  '/api/v4/diff/tamper-check': (_sb, b) => runDemoTamperScan(String(b.diff_text || b.diff || '')),
  '/api/v4/tamper-scan': (_sb, b) => runDemoTamperScan(String(b.diff_text || b.diff || '')),
  '/api/graph/scan-assets': () => ({ ok: true, assets_upserted: 5, edges_upserted: 5 }),
  '/api/mcp-hub/import': (sb) => ({ ok: true, imported: sb.mcpServers.length }),
  '/api/setup/apply': () => ({ ok: true, applied: true, synced_clients: ['claude-code', 'codex', 'antigravity'] }),
  '/api/system/bootstrap': (_sb, _b, nowIso) => ({ ok: true, hydrated_at: nowIso, projects_scanned: 2, total_assets_scanned: 148, total_edges_scanned: 312, recipes_total: 20, brakes_added: 3, triggers_added: 3, memories_seeded: 2 }),
  '/api/probe': (sb) => {
    recordEvent(sb, 'member.probed', 'operator', 'Probed all 5 assistants (all healthy)');
    return clone({ ok: true, members: sb.overview.members });
  },
  '/api/v4/trace-replay/fork': (sb, body, nowIso) => {
    const sourceId = String(body.source_task_id || 'demo-run-01');
    const src = sb.overview.tasks.find((t) => t.task_id === sourceId) || sb.overview.tasks[0];
    const member = String(body.override_member || src?.member || 'codex');
    const task = spawnTask(sb, { prefix: 'demo-fork', member, role: src?.role, parentId: sourceId, batchId: src?.batch_id || 'demo-batch-01', projectDir: src?.project_dir || '/workspace/collab-demo', title: `Forked checkpoint: ${src?.title || sourceId}`, prompt: String(body.override_prompt || src?.prompt || 'Explore alternate path from checkpoint.'), branch: `collab/fork/demo-fork-${sb.seq + 1}`, withTopo: true }, nowIso);
    const steerNote = typeof body.inject_steering === 'string' && body.inject_steering.trim() ? pushSteer(sb, task.task_id, 'operator', body.inject_steering.trim(), 'high', nowIso) : null;
    sb.traceReplay.steps.push({ ts: nowIso, kind: 'task_spawn', task_id: task.task_id, actor: member, label: `[${member}] Forked checkpoint from ${sourceId} (${String(body.from_step || 'head')})`, state: 'running', forkable: true });
    sb.traceReplay.steps_count = sb.traceReplay.steps.length;
    sb.traceReplay.tasks_count += 1;
    appendLog(sb, task.task_id, `[${member}] forked isolated checkpoint worktree ${task.branch_name} from ${sourceId}`);
    recomputeMetrics(sb);
    recordEvent(sb, 'task.forked', member, `Forked checkpoint ${task.task_id} from ${sourceId}`, task.task_id);
    return clone({ ok: true, task, worktree: { task_id: task.task_id, branch_name: task.branch_name, worktree_path: task.worktree_path }, checkpoint_ref: 'HEAD', checkpoint_sha: '3c82b1d70e11a8c44521', steering_note: steerNote });
  },
  '/api/tasks/dispatch': (sb, body, nowIso) => {
    const member = String(body.member || 'auto') === 'auto' ? 'codex' : String(body.member);
    const task = spawnTask(sb, { prefix: 'demo-task', member, batchId: typeof body.batch_id === 'string' && body.batch_id ? body.batch_id : 'demo-batch-01', projectDir: String(body.project_dir || '/workspace/collab-demo'), title: String(body.title || String(body.prompt || 'New Task').slice(0, 48)), prompt: String(body.prompt || ''), branch: body.worktree ? `collab/feat/demo-task-${sb.seq + 1}` : null }, nowIso);
    appendLog(sb, task.task_id, `[${member}] dispatched: ${task.title}`);
    recomputeMetrics(sb);
    recordEvent(sb, 'task.dispatched', member, `Dispatched ${task.task_id}: ${task.title}`, task.task_id);
    return clone({ ok: true, task });
  },
  '/api/playbooks/run': (sb, body, nowIso) => {
    const pb = String(body.playbook || 'team-sprint');
    const goal = String(body.goal || 'Multi-agent workflow');
    const task = spawnTask(sb, { prefix: 'demo-pb', member: 'codex', batchId: `batch_${pb}`, projectDir: String(body.project_dir || '/workspace/collab-demo'), title: `[${pb}] ${goal.slice(0, 44)}`, prompt: goal }, nowIso);
    recomputeMetrics(sb);
    recordEvent(sb, 'playbook.started', 'operator', `Started workflow ${pb}`, task.task_id);
    return clone({ ok: true, task });
  },
  '/api/tasks/resolve': (sb, body, nowIso) => {
    const taskId = String(body.task_id || '');
    const res = String(body.resolution || 'completed');
    const nextState = res === 'acknowledged' ? 'completed' : res;
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) Object.assign(task, { state: nextState, updated_at: nowIso, ...(nextState === 'completed' ? { completed_at: nowIso } : {}) });
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((i) => i.task_id !== taskId && i.id !== taskId);
    sb.reviewInbox.p1 = sb.reviewInbox.p1.filter((i) => i.task_id !== taskId && i.id !== taskId);
    removeGate(sb, `gate:needs_input:${taskId}`);
    const tn = sb.topology.nodes.find((n) => n.id === `task:${taskId}`);
    if (tn) tn.status = nextState;
    recomputeMetrics(sb);
    recordEvent(sb, 'task.resolved', 'operator', `Resolved ${taskId} (${nextState})`, taskId);
    return { ok: true, task_id: taskId, state: nextState };
  },
  '/api/tasks/cancel': (sb, body, nowIso) => {
    const taskId = String(body.task_id || '');
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) Object.assign(task, { state: 'cancelled', updated_at: nowIso });
    const tn = sb.topology.nodes.find((n) => n.id === `task:${taskId}`);
    if (tn) tn.status = 'cancelled';
    recomputeMetrics(sb);
    recordEvent(sb, 'task.cancelled', 'operator', `Cancelled task ${taskId}`, taskId);
    return { ok: true, task_id: taskId, state: 'cancelled' };
  },
  '/api/tasks/dependencies': (sb, body) => {
    const taskId = String(body.task_id || '');
    const deps = Array.isArray(body.depends_on) ? body.depends_on.map(String) : [];
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) task.depends_on = deps;
    recordEvent(sb, 'task.dependencies_updated', 'operator', `Updated dependencies on ${taskId}`, taskId);
    return { ok: true, task_id: taskId, depends_on: deps };
  },
  '/api/tasks/steer': (sb, body, nowIso) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const note = pushSteer(sb, taskId, String(body.actor || 'operator'), String(body.instruction || '').trim(), String(body.priority || 'high'), nowIso);
    sb.traceReplay.steps.push({ ts: nowIso, kind: 'steering', task_id: taskId, actor: note.actor, label: `Mid-flight steer: ${note.instruction.slice(0, 72)}`, state: 'pending', forkable: false });
    sb.traceReplay.steps_count = sb.traceReplay.steps.length;
    appendLog(sb, taskId, `[steer:${note.priority}] ${note.instruction}`);
    recordEvent(sb, 'steering.created', note.actor, `Queued steering note on ${taskId}`, taskId);
    return clone({ ok: true, note });
  },
  '/api/v4/steering/ack': (sb, body) => {
    const id = String(body.steering_id || '');
    const note = sb.steeringNotes.find((n) => n.steering_id === id);
    if (note) note.status = 'acknowledged';
    recordEvent(sb, 'steering.acknowledged', 'operator', `Acknowledged steering ${id}`);
    return { ok: true, steering_id: id, status: 'acknowledged' };
  },
  '/api/v4/inbox/dismiss': (sb, body) => {
    const id = String(body.target_id || '');
    sb.reviewInbox.p1 = sb.reviewInbox.p1.filter((i) => i.id !== id);
    sb.reviewInbox.p2 = sb.reviewInbox.p2.filter((i) => i.id !== id);
    recomputeMetrics(sb);
    return { ok: true, dismissed: id };
  },
  '/api/v4/parallelism/check': (_sb, body) => {
    const files = Array.isArray(body.files) ? body.files.map(String).filter(Boolean) : [];
    const agents = Math.max(1, Number(body.agents_count || 2));
    const core = files.filter((f) => /dashboard\.mjs|db\.mjs|routes-v4\.mjs|App\.tsx/i.test(f));
    const score = Math.min(100, agents <= 1 || files.length <= 1 ? 0 : core.length * 32 + Math.max(0, files.length - 1) * 14);
    const recommendation = score >= 55 ? 'prefer_single_agent' : score >= 22 ? 'caution_shared_core' : 'parallel_safe';
    const reason = recommendation === 'prefer_single_agent' ? `High coupling (${score}/100) across shared core files (${core.join(', ') || files.join(', ')}); sequential single-agent run avoids merge rework.` : recommendation === 'caution_shared_core' ? `Moderate coupling (${score}/100) across ${files.length} files; claim strict file ownership leases before parallel edits.` : `Low coupling (${score}/100); safe to run across isolated Git worktrees.`;
    return { recommendation, coupling_score: score, shared_hubs: core.map((p) => ({ path: p, touched_dependents: 2 })), reason };
  },
  '/api/route/recommend': (_sb, body) => {
    const text = `${String(body.prompt || '')} ${String(body.role || '')}`.toLowerCase();
    const [, recommended_member, lane, reason] = ROUTE_RULES.find(([re]) => re.test(text)) || [null, 'codex', 'backend_core', 'Matched backend, concurrency, or verification scope.'];
    return { ok: true, recommended_member, lane, reason };
  },
  '/api/worktrees/comments/add': (sb, b, nowIso) => addComment(sb, String(b.task_id || 'demo-run-01'), b, nowIso),
  '/api/worktrees/comments/resolve': (sb, body, nowIso) => {
    const id = Number(body.comment_id);
    const status = body.status === 'open' ? 'open' : 'resolved';
    for (const [tid, list] of Object.entries(sb.commentsByTask)) {
      const hit = list.find((c) => c.id === id);
      if (hit) {
        Object.assign(hit, { status, updated_at: nowIso });
        syncManifestComments(sb, tid);
        break;
      }
    }
    return { ok: true, comment_id: id, status };
  },
  '/api/worktrees/verify': (sb, body) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt) wt.verify_status = 'passed';
    const m = getOrBuildManifest(sb, taskId);
    m.verify_status = 'passed';
    m.verified_head_sha = m.head_sha || '3c82b1d70e11a8c44521';
    const wn = sb.topology.nodes.find((n) => n.id === `worktree:${taskId}`);
    if (wn) {
      wn.status = 'passed';
      wn.meta.verify_status = 'passed';
    }
    appendLog(sb, taskId, `[verify] checks passed on ${m.branch_name} (${m.verified_head_sha?.slice(0, 7)})`);
    recomputeMetrics(sb);
    recordEvent(sb, 'worktree.verified', 'verifier', `Branch ${m.branch_name} verified clean`, taskId);
    return { ok: true, task_id: taskId, verify_status: 'passed' };
  },
  '/api/worktrees/review': (sb, body) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const m = getOrBuildManifest(sb, taskId);
    m.review_status = 'reviewed_current';
    m.reviewed_head_sha = m.head_sha || '3c82b1d70e11a8c44521';
    recordEvent(sb, 'worktree.reviewed', 'operator', `Signed off HEAD on ${m.branch_name}`, taskId);
    return { ok: true, task_id: taskId, review_status: 'reviewed_current', reviewed_head_sha: m.reviewed_head_sha };
  },
  '/api/worktrees/rework': (sb, body, nowIso) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const extra = String(body.extra_note || '').trim();
    let sent = 0;
    for (const c of sb.commentsByTask[taskId] || []) {
      if (c.status === 'open') {
        c.status = 'sent';
        sent += 1;
      }
    }
    syncManifestComments(sb, taskId);
    if (extra) pushSteer(sb, taskId, 'reviewer', extra, 'high', nowIso);
    appendLog(sb, taskId, `[rework] sent ${sent} comment(s)${extra ? ` + note: ${extra}` : ''}`);
    recordEvent(sb, 'worktree.rework_dispatched', 'reviewer', `Sent rework feedback for ${taskId}`, taskId);
    return { ok: true, task_id: taskId, sent_comments: sent };
  },
  '/api/worktrees/merge': (sb, body, nowIso) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const wt = completeTask(sb, taskId, nowIso);
    sb.overview.merge_queue = sb.overview.merge_queue.filter((m) => m.task_id !== taskId);
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((i) => i.task_id !== taskId);
    recomputeMetrics(sb);
    recordEvent(sb, 'worktree.merged', 'operator', `Verified & merged ${wt?.branch_name || taskId}`, taskId);
    return { ok: true, task_id: taskId, merged: true };
  },
  '/api/merge-queue/enqueue': (sb, body) => {
    const taskId = String(body.task_id || '');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt && !sb.overview.merge_queue.some((m) => m.task_id === taskId)) {
      sb.seq += 1;
      sb.overview.merge_queue.push({ id: sb.seq, task_id: taskId, repo_dir: '/workspace/collab-demo', branch_name: wt.branch_name, status: 'ready', priority: 100, check_summary: wt.verify_status === 'passed' ? 'Verified checks pass' : 'Awaiting verify' });
    }
    recordEvent(sb, 'merge_queue.enqueued', 'operator', `Enqueued ${wt?.branch_name || taskId} into merge queue`, taskId);
    return { ok: true, task_id: taskId };
  },
  '/api/merge-queue/validate': (sb) => ({ ok: true, valid: true, queue_length: sb.overview.merge_queue.length, conflicts: 0 }),
  '/api/merge-queue/process': (sb, _b, nowIso) => {
    const merged = sb.overview.merge_queue.map((m) => ({ task_id: m.task_id, branch_name: m.branch_name }));
    for (const item of merged) completeTask(sb, item.task_id, nowIso);
    sb.overview.merge_queue = [];
    recomputeMetrics(sb);
    recordEvent(sb, 'merge_queue.processed', 'operator', `Merged ${merged.length} verified branch(es)`);
    return { ok: true, merged, failed: [] };
  },
  '/api/rooms/create': (sb, body, nowIso) => {
    sb.seq += 1;
    const raw = String(body.name || `room-${sb.seq}`).trim();
    const room = { room_id: `room_${raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`, name: raw, room_dir: String(body.project_dir || '/workspace/collab-demo'), goal: String(body.goal || 'Coordinate shared edits and file leases across active agents.'), active_claims: [], logs: [{ id: sb.seq, actor: 'operator', kind: 'decision', message: `Created shared room ${raw}.`, created_at: nowIso }] };
    sb.rooms.unshift(room);
    recordEvent(sb, 'room.created', 'operator', `Created shared room ${raw}`);
    return clone({ ok: true, room });
  },
  '/api/rooms/log': (sb, body, nowIso) => {
    sb.seq += 1;
    const room = sb.rooms.find((r) => r.room_id === String(body.room_id || '')) || sb.rooms[0];
    const entry = { id: sb.seq, actor: String(body.actor || 'operator'), kind: String(body.kind || 'decision'), message: String(body.message || '').trim(), created_at: nowIso };
    if (room && entry.message) room.logs.unshift(entry);
    recordEvent(sb, 'room.logged', entry.actor, entry.message);
    return clone({ ok: true, entry });
  },
  '/api/v4/batch-budgets': (sb, body, nowIso) => {
    const batchId = String(body.batch_id || 'batch-new');
    const ex = sb.batchBudgets.find((b) => b.batch_id === batchId);
    const next = { batch_id: batchId, project_dir: String(body.project_dir || '/workspace/collab-demo'), max_tokens: Number(body.max_tokens || 400000), max_cost_usd: Number(body.max_cost_usd || 12), max_loop_steps: 24, status: 'active', spent_tokens: ex ? Number(ex.spent_tokens || 0) : 0, spent_cost_usd: ex ? Number(ex.spent_cost_usd || 0) : 0, paused_reason: null, updated_at: nowIso };
    if (ex) Object.assign(ex, next);
    else sb.batchBudgets.unshift(next);
    return clone({ ok: true, budget: next });
  },
  '/api/mcp-hub/register': (sb, body) => {
    const id = String(body.id || `mcp-${++sb.seq}`);
    const srv = { id, name: id, transport: String(body.transport || 'stdio'), enabled: true, status: 'healthy', tools_count: 4, client_presence: { antigravity: 'present', claude: 'present', codex: 'present' } };
    sb.mcpServers.push(srv);
    return clone({ ok: true, server: srv });
  },
  '/api/memory/write': (sb, body, nowIso) => {
    const slug = String(body.slug || `note-${++sb.seq}`);
    const [title, project, trust_tier] = [String(body.title || slug), String(body.project || 'collab-demo'), String(body.trust_tier || 'observed')];
    sb.memoryResults.unshift({ slug, project, title, trust_tier, preview: String(body.content || '').slice(0, 180), updated_at: nowIso });
    sb.memoryFreshness.notes.unshift({ slug, project, title, trust_tier, updated_at: nowIso, referenced_paths: 0, missing_paths: [], freshness_status: 'fresh' });
    sb.memoryFreshness.total_notes = sb.memoryFreshness.notes.length;
    return { ok: true, slug };
  },
  '/api/toolkit/ast': (_sb, b) => ({ ok: true, engine: 'ast-grep (demo)', pattern: String(b.pattern || ''), matches: [{ file: 'src/routes-v4.mjs', line: 231, snippet: `// matched "${String(b.pattern || '')}" in route handler` }, { file: 'src/collab-v6.mjs', line: 493, snippet: `// matched "${String(b.pattern || '')}" in governance core` }] }),
  '/api/v6/governance/pause': (sb, body) => {
    const paused = Boolean(body.paused);
    Object.assign(sb.v6.governance, { fleet_paused: paused, fleet_pause_reason: String(body.reason || (paused ? 'Global pause triggered' : '')) });
    sb.v6.fleet.totals.paused_workers = paused ? sb.v6.fleet.totals.total_workers : 10;
    sb.v6.fleet.totals.active_workers = paused ? 0 : 184;
    recordEvent(sb, paused ? 'v6.fleet.paused' : 'v6.fleet.resumed', 'operator', paused ? 'Global Fleet Pause engaged' : 'Global Fleet resumed');
    return { ok: true, paused, reason: sb.v6.governance.fleet_pause_reason };
  },
  '/api/v6/governance/tier': (sb, body) => {
    const tier = String(body.tier || 'tier_2_risk_gated');
    const cfg = DEMO_TIER_CONFIGS[tier] || DEMO_TIER_CONFIGS.tier_2_risk_gated;
    Object.assign(sb.v6.governance, { active_tier: tier, tier_config: { ...cfg }, process_tax_pct: Number(cfg.max_process_tax_pct || 15) });
    recordEvent(sb, 'v6.governance.tier_changed', 'operator', `Switched governance tier to ${tier}`);
    return clone({ ok: true, active_tier: tier, tier_config: cfg });
  },
  '/api/v6/governance/taint-check': (sb, body) => {
    const res = runDemoTaintScan(String(body.content ?? body.text ?? ''), String(body.source_kind ?? body.sourceKind ?? 'external_untrusted'));
    if (res.injection_detected) {
      const rule = (sb.v6.governance.charter as Array<Record<string, unknown>>).find((r) => r.rule_id === 'never-tainted-control-exec');
      if (rule) rule.hit_count = Number(rule.hit_count || 0) + 1;
      recordEvent(sb, 'v6.taint.blocked', 'camel-guard', `Blocked ${res.findings.length} control-plane taint finding(s)`);
    }
    return res;
  },
  '/api/v6/escalations/decide': (sb, body) => {
    const key = String(body.cluster_key || '');
    const decision = String(body.decision || 'approve');
    const idx = sb.v6.escalations.clusters.findIndex((c) => c.cluster_key === key);
    const resolved = idx >= 0 ? Number(sb.v6.escalations.clusters.splice(idx, 1)[0].count || 1) : 0;
    sb.v6.escalations.total_open = Math.max(0, sb.v6.escalations.total_open - resolved);
    sb.v6.escalations.cluster_count = sb.v6.escalations.clusters.length;
    const ratio = sb.v6.escalations.cluster_count > 0 ? Number((sb.v6.escalations.total_open / sb.v6.escalations.cluster_count).toFixed(1)) : 1.0;
    sb.v6.escalations.compression_ratio = ratio;
    sb.v6.governance.compression_ratio = ratio;
    for (const fc of sb.v6.fleet.clusters) {
      if ((key === 'auth-middleware-schema' && fc.cluster_key === 'backend-core') || (key === 'external-doc-taint' && fc.cluster_key === 'research-scouts')) fc.open_escalations = 0;
    }
    recordEvent(sb, 'v6.escalation.decided', 'operator', `Batch ${decision} on ${key} (${resolved} items)`);
    return { ok: true, cluster_key: key, decision, resolved_count: resolved };
  },
  '/api/v6/institutions/compile': (sb, body) => {
    sb.seq += 1;
    const item = { institution_id: `inst-${sb.seq}`, tier: String(body.tier || 'L2_automated_check'), title: String(body.title || 'Compiled Invariant').trim(), trigger_pattern: String(body.trigger_pattern || 'operator-compiled'), executable_check: String(body.executable_check || 'npm test'), rationale: String(body.rationale || '').trim(), hit_count: 1, false_positive_count: 0, status: 'active' };
    sb.v6.institutions.items.unshift(item);
    sb.v6.institutions.rot_audit.total_active = sb.v6.institutions.items.length;
    recordEvent(sb, 'v6.institution.compiled', 'operator', `Compiled ${item.tier}: ${item.title}`);
    return clone({ ok: true, institution: item });
  },
  '/api/v6/routines/trigger': (sb, body, nowIso) => {
    const id = String(body.routine_id || '');
    const rt = sb.v6.routines.routines.find((r) => r.routine_id === id);
    if (!rt) return { ok: true, coalesced: false, status: 'triggered' };
    if (Date.now() - (Date.parse(String(rt.last_fired_at || '')) || 0) < Number(rt.coalesce_window_ms || 30000)) {
      rt.coalesced_skips = Number(rt.coalesced_skips || 0) + 1;
      recordEvent(sb, 'v6.routine.coalesced', 'scheduler', `Coalesced routine ${id} inside dedup window`);
      return { ok: true, routine_id: id, coalesced: true, status: 'coalesced' };
    }
    Object.assign(rt, { fire_count: Number(rt.fire_count || 0) + 1, spent_usd: Number((Number(rt.spent_usd || 0) + 0.02).toFixed(2)), last_fired_at: nowIso });
    recordEvent(sb, 'v6.routine.triggered', 'scheduler', `Triggered routine ${id}`);
    return { ok: true, routine_id: id, coalesced: false, status: 'triggered' };
  },
};
POST_ROUTES['/api/v4/steering'] = POST_ROUTES['/api/tasks/steer'];
POST_ROUTES['/api/rooms'] = POST_ROUTES['/api/rooms/create'];
POST_ROUTES['/api/v6/governance/taint-scan'] = POST_ROUTES['/api/v6/governance/taint-check'];

const V6_GET_KEYS: Record<string, keyof DemoSandboxState['v6']> = {
  '/api/v6/governance/overview': 'governance', '/api/v6/escalations': 'escalations', '/api/v6/institutions': 'institutions',
  '/api/v6/fleet/overview': 'fleet', '/api/v6/arena': 'arena', '/api/v6/war-rooms': 'war_rooms',
  '/api/v6/routines': 'routines', '/api/v6/microapps': 'microapps', '/api/v6/finops/cache-flamegraph': 'finops', '/api/v6/protocols': 'protocols',
};

const GET_ROUTES: Record<string, GetHandler> = {
  '/api/overview': (sb) => sb.overview,
  '/api/workspaces': (sb) => ({ projects: sb.overview.workspaces }),
  '/api/glance': (sb) => sb.overview.glance,
  '/api/evidence': (_sb, qs) => ({ receipts: buildDemoEvidenceReceipts(qs.get('task_id') || undefined) }),
  '/api/v4/demo-bundle': (sb) => ({ review_inbox: sb.reviewInbox, worktree_collisions: sb.worktreeCollisions, handoff_contracts: sb.handoffContracts, steering_notes: sb.steeringNotes, trace_replay: sb.traceReplay, memory_freshness: sb.memoryFreshness, rule_parity: sb.ruleParity, batch_budgets: sb.batchBudgets, mcp_token_budget: sb.mcpTokenBudget, deferred_resumes: sb.deferredResumes }),
  '/api/v4/review-inbox': (sb, qs) => {
    const proj = (qs.get('project_dir') || '').trim().toLowerCase();
    if (!proj) return sb.reviewInbox;
    const taskProj = new Map(sb.overview.tasks.map((t) => [t.task_id, (t.project_dir || '').toLowerCase()]));
    const keep = (i: AttentionItem) => !i.task_id || !taskProj.has(i.task_id) || taskProj.get(i.task_id) === proj;
    const [p0, p1, p2] = [sb.reviewInbox.p0.filter(keep), sb.reviewInbox.p1.filter(keep), sb.reviewInbox.p2.filter(keep)];
    return { ...sb.reviewInbox, counts: { p0: p0.length, p1: p1.length, p2: p2.length, total: p0.length + p1.length + p2.length }, p0, p1, p2 };
  },
  '/api/v4/worktrees/collisions': (sb) => sb.worktreeCollisions,
  '/api/v4/handoffs': (sb, qs) => ({ handoffs: qs.get('task_id') ? sb.handoffContracts.filter((h) => h.from_task_id === qs.get('task_id') || h.to_task_id === qs.get('task_id')) : sb.handoffContracts }),
  '/api/v4/steering': (sb, qs) => ({ notes: qs.get('task_id') ? sb.steeringNotes.filter((n) => n.task_id === qs.get('task_id')) : sb.steeringNotes }),
  '/api/v4/trace-replay': (sb, qs) => {
    const tid = qs.get('task_id');
    if (!tid) return sb.traceReplay;
    const steps = sb.traceReplay.steps.some((s) => s.task_id === tid) ? sb.traceReplay.steps.filter((s) => s.task_id === tid) : sb.traceReplay.steps;
    return { batch_id: sb.traceReplay.batch_id, tasks_count: sb.traceReplay.tasks_count, steps_count: steps.length, steps };
  },
  '/api/v4/memory/freshness': (sb) => sb.memoryFreshness,
  '/api/v4/rules/parity': (sb) => sb.ruleParity,
  '/api/v4/batch-budgets': (sb) => ({ budgets: sb.batchBudgets }),
  '/api/v4/mcp/token-budget': (sb) => sb.mcpTokenBudget,
  '/api/v4/deferred-resumes': (sb) => ({ resumes: sb.deferredResumes }),
  '/api/v5/topology': (sb) => sb.topology,
  '/api/v5/worktrees/diff': (sb, qs) => getOrBuildManifest(sb, qs.get('task_id') || 'demo-run-01'),
  '/api/v5/worktrees/file-diff': (sb, qs) => {
    const tid = qs.get('task_id') || 'demo-run-01';
    const fp = qs.get('path') || 'src/routes-v4.mjs';
    const diff = buildDemoWorktreeFileDiff(tid, fp);
    diff.comments = (sb.commentsByTask[tid] || []).filter((c) => c.file_path === fp);
    return diff;
  },
  '/api/worktrees/comments': (sb, qs) => ({ comments: sb.commentsByTask[qs.get('task_id') || 'demo-run-01'] || [] }),
  '/api/v5/tasks/steps': (_sb, qs) => buildDemoTaskSteps(qs.get('task_id') || 'demo-run-01'),
  '/api/v5/ui-layout': (sb, qs) => ({ scope: qs.get('scope') || 'topology:global', layout: sb.uiLayouts[qs.get('scope') || 'topology:global'] || { pinnedNodes: {} }, updated_at: null }),
  '/api/mcp-hub': (sb) => ({ servers: sb.mcpServers }),
  '/api/mcp-hub/tools': (_sb, qs) => {
    const q = (qs.get('q') || '').trim().toLowerCase();
    return { matches: q ? DEMO_MCP_TOOLS.filter((t) => `${t.server} ${t.name} ${t.description}`.toLowerCase().includes(q)) : DEMO_MCP_TOOLS };
  },
  '/api/skills/guides': (_sb, qs) => {
    const q = (qs.get('q') || '').trim().toLowerCase();
    return { local_guides_loaded: true, matches: q ? DEMO_GUIDES.filter((g) => `${g.name} ${g.topic} ${g.when_to_use} ${g.tags.join(' ')}`.toLowerCase().includes(q)) : DEMO_GUIDES };
  },
  '/api/approvals': (sb) => ({ approvals: sb.approvalsList, brakes: sb.brakes }),
  '/api/rooms': (sb, qs) => (qs.get('room_id') ? { room: sb.rooms.find((r) => r.room_id === qs.get('room_id')) || sb.rooms[0] || null } : { rooms: sb.rooms }),
  '/api/tasks/logs': (sb, qs) => ({ logs: sb.logsByTask[qs.get('task_id') || 'demo-run-01'] || [] }),
  '/api/events': (sb) => ({ events: sb.events }),
  '/api/memory': (sb, qs) => {
    const p = (qs.get('project') || '').trim().toLowerCase();
    const matched = p ? sb.memoryResults.filter((m) => m.project.toLowerCase().includes(p) || p === 'collab-hub') : sb.memoryResults;
    return { results: matched.length > 0 ? matched : sb.memoryResults };
  },
};

export function resolveDemoPut(url: string, body: Record<string, unknown>): unknown {
  const sb = getSb();
  const pathOnly = url.split('?')[0];
  const scope = String(body.scope || (pathOnly === '/api/v5/ui-layout' ? 'topology:global' : ''));
  const layout = (body.layout || (pathOnly === '/api/v5/ui-layout' ? { pinnedNodes: {} } : null)) as UiLayoutState | null;
  if (pathOnly === '/api/v5/ui-layout' && layout) sb.uiLayouts[scope] = clone(layout);
  return clone({ ok: true, scope, layout, updated_at: new Date().toISOString() });
}

export function resolveDemoPost(url: string, body: Record<string, unknown>): unknown {
  const sb = getSb();
  const pathOnly = url.split('?')[0];
  const nowIso = new Date().toISOString();
  if (POST_ROUTES[pathOnly]) return POST_ROUTES[pathOnly](sb, body, nowIso);
  if (pathOnly in DEMO_STATIC) return clone(DEMO_STATIC[pathOnly]);
  if (pathOnly.startsWith('/api/approvals/')) {
    const id = String(body.approval_id || body.id || 'demo-apr-v4');
    const approved = ['approved', 'approve'].includes(String(body.decision || 'approved').toLowerCase());
    for (const a of sb.approvalsList) if (a.approval_id === id) a.status = approved ? 'approved' : 'rejected';
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((i) => i.id !== id);
    const glance = sb.overview.glance as { attention_queue?: AttentionItem[] };
    if (Array.isArray(glance.attention_queue)) glance.attention_queue = glance.attention_queue.filter((i) => i.id !== id);
    sb.overview.approvals.pending = Math.max(0, sb.overview.approvals.pending - 1);
    sb.overview.approvals[approved ? 'approved' : 'rejected'] += 1;
    removeGate(sb, `gate:approval:${id}`);
    sb.topology.summary.blocking_gates = sb.reviewInbox.p0.length;
    recomputeMetrics(sb);
    recordEvent(sb, approved ? 'approval.approved' : 'approval.rejected', 'operator', `${approved ? 'Approved' : 'Rejected'} gate ${id}`);
    return { ok: true, approval_id: id, status: approved ? 'approved' : 'rejected' };
  }
  const m = /^\/api\/worktrees\/([^/]+)\/comments$/.exec(pathOnly);
  return m ? addComment(sb, String(body.task_id || m[1]), body, nowIso) : { ok: true, demo_sandbox: true };
}

export function resolveDemoGet(url: string): unknown {
  const sb = getSb();
  const [pathOnly, qs = ''] = url.split('?');
  if (pathOnly in DEMO_STATIC) return clone(DEMO_STATIC[pathOnly]);
  if (pathOnly in V6_GET_KEYS) return clone(sb.v6[V6_GET_KEYS[pathOnly]]);
  if (pathOnly.startsWith('/api/v6/')) return clone(sb.v6);
  const handler = GET_ROUTES[pathOnly];
  return handler ? clone(handler(sb, new URLSearchParams(qs))) : {};
}
