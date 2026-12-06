export interface MemberStatus { member: string; name?: string; channel: string; state: string; detail?: string }

export interface TaskRow {
  task_id: string;
  batch_id?: string | null;
  parent_task_id?: string | null;
  depends_on?: string[];
  project_dir: string;
  member: string;
  role: string;
  channel: string;
  title: string;
  prompt: string;
  state: string;
  branch_name?: string | null;
  worktree_path?: string | null;
  result_text?: string | null;
  error_message?: string | null;
  evidence?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  completed_at?: string | null;
}

export interface AttentionItem {
  priority?: 'P0' | 'P1' | 'P2';
  kind: string;
  id: string;
  task_id?: string | null;
  agent: string;
  risk?: string;
  one_liner: string;
  wait_ms: number;
  actions?: string[];
  reroute?: { suggested_member: string; suggested_state: string } | null;
}

export interface ReviewInbox {
  generated_at: string;
  counts: { p0: number; p1: number; p2: number; total: number };
  p0: AttentionItem[];
  p1: AttentionItem[];
  p2: AttentionItem[];
  infographic_summary?: { title: string; desc: string; items: Array<{ label: string; value: string; desc: string }> };
}

export type V5NodeKind = 'agent' | 'task' | 'worktree' | 'gate' | 'room_lock' | 'hot_module';
export type V5EdgeKind = 'assigned_to' | 'depends_on' | 'handoff' | 'edits_worktree' | 'semantic_collision' | 'blocked_by_gate' | 'locks_path';
export interface V5TopologyNode { id: string; kind: V5NodeKind; label: string; status: string; meta: Record<string, unknown> }
export interface V5TopologyEdge { id: string; kind: V5EdgeKind; source: string; target: string; label?: string; animated?: boolean }

export interface V5TopologyPayload {
  cursor: string;
  generated_at: string;
  project_dir: string | null;
  batch_id: string | null;
  summary: { nodes_count: number; edges_count: number; agents_total: number; agents_ready: number; blocking_gates: number; active_worktrees: number; collisions_count: number };
  nodes: V5TopologyNode[];
  edges: V5TopologyEdge[];
}

export type DiffRiskLevel = 'high' | 'medium' | 'low';
export interface TamperFinding { file?: string; rule: string; severity?: string; line?: number; line_text?: string; excerpt?: string; snippet?: string }
export interface TamperScanResult { tampered: boolean; severity: string; findings_count: number; findings: TamperFinding[]; files_checked: number }

export interface WorktreeDiffFile {
  path: string;
  prev_path: string | null;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
  binary: boolean;
  risk: DiffRiskLevel;
  risk_reason: string;
  open_comments: number;
  sent_comments: number;
  resolved_comments: number;
}

export interface WorktreeDiffManifest {
  task_id: string;
  member: string;
  branch_name: string;
  base_ref: string;
  head_sha?: string;
  reviewed_head_sha?: string | null;
  verified_head_sha?: string | null;
  verify_status?: string;
  review_status: 'unreviewed' | 'reviewed_current' | 'stale_head' | 'missing';
  exists: boolean;
  dirty?: boolean;
  commits: string[];
  files_count?: number;
  total_additions?: number;
  total_deletions?: number;
  files: WorktreeDiffFile[];
  tamper_scan: TamperScanResult;
}

export interface WorktreeCommentRow {
  id: number;
  task_id: string;
  file_path: string;
  line_no: number | null;
  side: 'old' | 'new';
  author: string;
  body: string;
  status: 'open' | 'sent' | 'resolved';
  created_at: string;
  updated_at?: string;
}

export interface WorktreeFileDiffPayload {
  task_id: string;
  path: string;
  prev_path: string | null;
  status: 'modified' | 'added' | 'deleted';
  binary: boolean;
  truncated: boolean;
  oldContent: string;
  newContent: string;
  patch: string;
  comments: WorktreeCommentRow[];
}

export interface LiveLogEntry { id: string; log_id?: number; task_id: string; stream: string; text: string; at: string }
export interface LiveEventEntry { id: string; cursor?: string; type: string; task_id?: string | null; actor?: string | null; summary: string; at: string }
export interface TaskStepRow { step_id: number; task_id: string; kind: string; tool_name?: string | null; file_path?: string | null; summary: string; status: string; created_at: string }
export interface TaskStepStats { total: number; done: number; errors: number; latest_kind?: string | null; latest_summary?: string | null }
export interface SteerNote { steering_id: string; task_id?: string; priority: string; actor: string; instruction: string; status: string; created_at: string }
export interface HandoffContractRow { contract_id: string; from_task_id: string; to_task_id?: string | null; validation_status: string; contract_changes?: string[]; files_touched?: string[]; validation_errors?: string[] }
export interface TraceStep { ts: string; kind: string; task_id: string; actor: string; label: string; state: string; forkable?: boolean }
export interface UiLayoutState { pinnedNodes?: Record<string, { x: number; y: number }> }
export interface UiLayoutPayload { scope: string; layout: UiLayoutState | null; updated_at: string | null }
export interface BlastAssetNode { asset_id: string; kind: string; name: string; ref_path?: string; pagerank?: number }

export interface BlastRadiusResponse {
  project: string | null;
  targets: BlastAssetNode[];
  direct_dependents: BlastAssetNode[];
  transitive_dependents: BlastAssetNode[];
  affected_endpoints: BlastAssetNode[];
  affected_tables: BlastAssetNode[];
  required_tests: BlastAssetNode[];
  total_impacted: number;
  blast_risk_level: 'low' | 'medium' | 'high' | 'critical';
  truncated?: boolean;
}

export interface ArchHealthResponse {
  circular_count?: number;
  hotspots?: Array<{ file?: string; name?: string; complexity?: number; lines?: number }>;
  god_modules?: Array<{ file?: string; name?: string; fan_out?: number }>;
}

export interface ForkCheckpointResponse {
  task: TaskRow;
  worktree: { task_id: string; branch_name: string; worktree_path: string } | null;
  checkpoint_ref: string | null;
  checkpoint_sha: string | null;
  steering_note: Record<string, unknown> | null;
}

interface WorktreeRef { task_id: string; branch_name: string; member: string }
export interface WorktreePreflightResponse {
  checked_at: string;
  worktrees_checked: number;
  pairs_checked: number;
  base_conflicts: Array<WorktreeRef & { base_ref: string; conflict_files: string[]; error?: string | null }>;
  pair_conflicts: Array<{ worktree_a: WorktreeRef; worktree_b: WorktreeRef; kind: 'merge_tree_conflict' | 'uncommitted_overlap'; conflict_files: string[]; error?: string | null }>;
  total_conflicts: number;
  status: 'clean' | 'conflict';
}

export interface EvidenceReceiptRow {
  receipt_id: string;
  project?: string | null;
  task_id?: string | null;
  kind: string;
  actor: string;
  summary: string;
  command_or_ref?: string;
  exit_code?: number | null;
  payload_sha256: string;
  verified: boolean | number;
  created_at: string;
}

export interface QualityAuditReport {
  project: string;
  scanned_files: number;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  verdict: 'pass' | 'needs_rework' | 'reject';
  strict: boolean;
  summary: string;
  counts: { critical: number; high: number; medium: number; low: number; total: number };
  dimensions: {
    engineering_completeness: { score: number; findings: number };
    ui_anti_slop: { score: number; findings: number };
    copy_humanizer: { score: number; findings: number };
    proof_and_review: { has_tests: boolean; recent_receipts_count: number };
  };
}

export interface EvolutionSummaryResponse {
  summary: { counts: Record<string, number>; open_total: number; applied_total: number; calibrated_pairs: number };
  items: Array<{ item_id: string; source: string; category: string; severity: string; component?: string; title: string; status: string; proposed_fix?: string; created_at?: string }>;
}

export type SwarmMode = 'swarm' | 'boost' | 'single';
export type SwarmRunStatus = 'active' | 'paused' | 'completed' | 'retired';
export type SwarmMemberRole = 'coordinator' | 'author' | 'verifier' | 'monitor' | 'researcher';
export type SwarmMemberState = 'working' | 'waiting' | 'quota_paused' | 'retired' | 'killed';
export type SwarmPostKind =
  | 'brief'
  | 'signal'
  | 'question'
  | 'verify'
  | 'handoff'
  | 'monitor_nudge'
  | 'decision'
  | 'quota_swap'
  | 'salvage';
export type SwarmTicketStatus = 'open' | 'claimed' | 'in_review' | 'verified' | 'landed' | 'failed' | 'blocked';

export interface SwarmRunSummary {
  swarm_id: string;
  title: string;
  goal: string;
  project_dir?: string;
  coordinator?: string;
  mode: SwarmMode;
  status: SwarmRunStatus | string;
  max_compactions?: number;
  stall_threshold_sec?: number;
  last_activity_at: string;
  created_at?: string;
  updated_at?: string;
  member_counts: Record<string, number>;
  ticket_counts: Record<string, number>;
}

export interface SwarmListResponse {
  ok: boolean;
  detached?: boolean;
  status?: string;
  module_id?: string;
  capability?: string;
  runs?: SwarmRunSummary[];
}

export interface SwarmMember {
  swarm_id?: string;
  handle: string;
  role: SwarmMemberRole | string;
  provider: string;
  provider_family?: string;
  model?: string | null;
  workspace_mode?: string;
  worktree_path?: string | null;
  state: SwarmMemberState | string;
  owned_paths: string[];
  last_read_post_id: number;
  compaction_count: number;
  turns_completed: number;
  heartbeat_at?: string;
  meta?: Record<string, unknown>;
  updated_at?: string;
}

export interface SwarmVerifyReceipt {
  swarm_id?: string;
  ticket_id?: string;
  verifier?: string;
  provider?: string;
  verdict?: 'pass' | 'fail' | string;
  summary?: string;
  checks_passed?: boolean;
  test_cmd?: string;
  verified_at?: string;
  receipt_sha256?: string;
}

export interface SwarmTicket {
  ticket_id: string;
  swarm_id?: string;
  title: string;
  slice_spec?: string;
  owned_paths: string[];
  depends_on: string[];
  status: SwarmTicketStatus | string;
  assignee: string | null;
  verifier: string | null;
  verify_status: string;
  verify_receipt?: SwarmVerifyReceipt;
  verify_actor?: string | null;
  verify_provider?: string | null;
  worktree_path?: string | null;
  branch_name?: string | null;
  attempt_count: number;
  salvage_context?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface SwarmPost {
  post_id: number;
  swarm_id?: string;
  sender: string;
  kind: SwarmPostKind | string;
  mentions: string[];
  body: string;
  redacted_secrets: number;
  taint_level: 'clean' | 'untrusted' | 'tainted' | string;
  ticket_id: string | null;
  created_at: string;
}

export interface SwarmBoardPayload {
  ok?: boolean;
  swarm_id?: string;
  mode?: string;
  unread_boundary_post_id: number;
  unread_count: number;
  posts: SwarmPost[];
}

export interface SwarmLivenessAlert {
  code: string;
  severity: 'high' | 'medium' | 'low' | string;
  detail: string;
  handle?: string;
  silent_sec?: number;
  threshold_sec?: number;
  unfinished_tickets?: number;
  compaction_count?: number;
  max_compactions?: number;
  paused_handles?: string[];
  unstick_target?: string | null;
  suggested_swap_providers?: string[];
}

export interface SwarmLiveness {
  ok?: boolean;
  detached?: boolean;
  swarm_id?: string;
  status: 'healthy' | 'degraded' | 'stalled' | 'empty' | string;
  silent_sec: number;
  working_count: number;
  waiting_count: number;
  quota_paused_count: number;
  unfinished_tickets: number;
  unstick_target: string | null;
  alerts: SwarmLivenessAlert[];
  nudge_sent?: boolean;
  woken_members?: string[];
}

export interface SwarmMentionNode {
  handle: string;
  role: string;
  provider: string;
  state: string;
  posts_sent: number;
  compaction_count: number;
}

export interface SwarmMentionEdge {
  from: string;
  to: string;
  weight: number;
  kinds: string[];
  last_post_id: number;
}

export interface SwarmMentionGraph {
  ok?: boolean;
  detached?: boolean;
  swarm_id?: string;
  up_to_post_id: number;
  max_post_id: number;
  post_ids?: number[];
  post_count: number;
  nodes: SwarmMentionNode[];
  edges: SwarmMentionEdge[];
  latest_post?: SwarmPost | null;
}

export interface SwarmRunDetail {
  swarm_id: string;
  title: string;
  goal: string;
  project_dir: string;
  coordinator: string;
  mode: SwarmMode;
  status: SwarmRunStatus | string;
  max_compactions: number;
  stall_threshold_sec: number;
  last_activity_at: string;
  created_at?: string;
  updated_at?: string;
  members: SwarmMember[];
  tickets: SwarmTicket[];
  board: SwarmBoardPayload;
  liveness: SwarmLiveness;
  mention_graph: SwarmMentionGraph;
}

export interface SwarmRunDetailResponse {
  ok: boolean;
  detached?: boolean;
  status?: string;
  module_id?: string;
  swarm?: SwarmRunDetail | null;
}

export interface SwarmAdmitShard {
  handle: string;
  title: string;
  provider: string;
  workspace_mode?: string;
  owned_paths: string[];
  forbidden_paths?: string[];
  slice_spec?: string;
}

export interface SwarmAdmitResponse {
  ok: boolean;
  detached?: boolean;
  should_swarm: boolean;
  recommended_mode: SwarmMode;
  file_count: number;
  edge_count: number;
  edge_density?: number;
  disjoint_clusters: number;
  coupling_ratio: number;
  largest_cluster_share?: number;
  max_concurrency?: number;
  rationale: string;
  shards: SwarmAdmitShard[];
  verifier: { handle: string; role: string; provider: string; workspace_mode?: string; read_only?: boolean } | null;
  verifiers?: Array<{ handle: string; role: string; provider: string; workspace_mode?: string; read_only?: boolean }>;
  monitor: { handle: string; role: string; state: string; token_cost_while_idle?: number } | null;
}

export interface SwarmCreateResponse {
  ok: boolean;
  detached?: boolean;
  swarm?: SwarmRunDetail;
}

export interface SwarmPostResponse {
  ok: boolean;
  detached?: boolean;
  post?: SwarmPost;
  resolved_targets?: string[];
  woken_members?: string[];
  skipped_quota_paused?: string[];
  truncated?: boolean;
}

export interface SwarmMemberActionResponse {
  ok: boolean;
  detached?: boolean;
  action?: string;
  member?: SwarmMember;
  previous_provider?: string;
  retired_handle?: string;
  replacement?: SwarmMember;
}

export interface SwarmClaimResponse {
  ok: boolean;
  detached?: boolean;
  claimed?: boolean;
  ticket?: SwarmTicket | null;
  reason?: string;
}

export interface SwarmSubmitReviewResponse {
  ok: boolean;
  detached?: boolean;
  ticket?: SwarmTicket;
  woken_members?: string[];
}

export interface SwarmVerifyResponse {
  ok: boolean;
  detached?: boolean;
  cross_family?: boolean;
  receipt?: SwarmVerifyReceipt;
  ticket?: SwarmTicket;
  woken_members?: string[];
}

export interface SwarmLandResponse {
  ok: boolean;
  detached?: boolean;
  swarm_completed?: boolean;
  ticket?: SwarmTicket;
  woken_members?: string[];
}
