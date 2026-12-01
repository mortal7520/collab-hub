export interface MemberStatus {
  member: string;
  name?: string;
  channel: string;
  state: string;
  driver?: string;
  in_cooldown?: boolean;
  cooldown_until?: string | null;
  cooldown_reason?: string | null;
  detail?: string;
  last_seen?: string;
}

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
  error_code?: string | null;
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

export interface HerdRow {
  member: string;
  name: string;
  channel: string;
  status: string;
  status_color: string;
  current_task_id: string | null;
  branch: string | null;
  one_liner: string;
  step_pips: { done: number; total: number };
  elapsed_ms: number;
}

export interface ReviewInbox {
  generated_at: string;
  counts: { p0: number; p1: number; p2: number; total: number };
  p0: AttentionItem[];
  p1: AttentionItem[];
  p2: AttentionItem[];
  infographic_summary?: {
    title: string;
    desc: string;
    items: Array<{ label: string; value: string; desc: string }>;
  };
}

export type V5NodeKind = 'agent' | 'task' | 'worktree' | 'gate' | 'room_lock' | 'hot_module';

export type V5EdgeKind =
  | 'assigned_to'
  | 'depends_on'
  | 'handoff'
  | 'edits_worktree'
  | 'semantic_collision'
  | 'blocked_by_gate'
  | 'locks_path';

export interface V5TopologyNode {
  id: string;
  kind: V5NodeKind;
  label: string;
  status: string;
  meta: Record<string, unknown>;
}

export interface V5TopologyEdge {
  id: string;
  kind: V5EdgeKind;
  source: string;
  target: string;
  label?: string;
  animated?: boolean;
}

export interface V5TopologySummary {
  nodes_count: number;
  edges_count: number;
  agents_total: number;
  agents_ready: number;
  blocking_gates: number;
  active_worktrees: number;
  collisions_count: number;
}

export interface V5TopologyPayload {
  cursor: string;
  generated_at: string;
  project_dir: string | null;
  batch_id: string | null;
  summary: V5TopologySummary;
  nodes: V5TopologyNode[];
  edges: V5TopologyEdge[];
}

export type DiffRiskLevel = 'high' | 'medium' | 'low';

export interface TamperFinding {
  file?: string;
  rule: string;
  severity?: string;
  line_text?: string;
  excerpt?: string;
}

export interface TamperScanResult {
  tampered: boolean;
  severity: string;
  findings_count: number;
  findings: TamperFinding[];
  files_checked: number;
}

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
  merge_base?: string;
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

export interface LiveLogEntry {
  id: string;
  log_id?: number;
  task_id: string;
  stream: string;
  text: string;
  at: string;
}

export interface LiveEventEntry {
  id: string;
  cursor?: string;
  type: string;
  task_id?: string | null;
  actor?: string | null;
  summary: string;
  at: string;
}

export interface TaskStepRow {
  step_id: number;
  task_id: string;
  log_id?: number | null;
  kind: string;
  tool_name?: string | null;
  file_path?: string | null;
  summary: string;
  status: string;
  duration_ms?: number | null;
  tokens_delta?: number | null;
  created_at: string;
}

export interface TaskStepStats {
  total: number;
  done: number;
  errors: number;
  latest_kind?: string | null;
  latest_summary?: string | null;
}

export interface UiLayoutState {
  pinnedNodes?: Record<string, { x: number; y: number }>;
  collapsedBatches?: string[];
}

export interface UiLayoutPayload {
  scope: string;
  layout: UiLayoutState | null;
  updated_at: string | null;
}

export interface BlastAssetNode {
  asset_id: string;
  project?: string;
  kind: string;
  name: string;
  ref_path?: string;
  pagerank?: number;
}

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
  assets_truncated?: boolean;
  edges_truncated?: boolean;
  truncated?: boolean;
}

export interface ArchHealthResponse {
  circular_count?: number;
  cycles?: Array<string[] | { cycle?: string[] }>;
  hotspots?: Array<{ file?: string; name?: string; complexity?: number; lines?: number }>;
  god_modules?: Array<{ file?: string; name?: string; fan_out?: number }>;
  duplicates?: Array<unknown>;
  summary?: string;
}

export interface ForkCheckpointResponse {
  task: TaskRow;
  worktree: { task_id: string; branch_name: string; worktree_path: string } | null;
  checkpoint_ref: string | null;
  checkpoint_sha: string | null;
  steering_note: Record<string, unknown> | null;
}

export interface WorktreePreflightBaseConflict {
  task_id: string;
  branch_name: string;
  member: string;
  base_ref: string;
  conflict_files: string[];
  error?: string | null;
}

export interface WorktreePreflightConflict {
  worktree_a: { task_id: string; branch_name: string; member: string };
  worktree_b: { task_id: string; branch_name: string; member: string };
  kind: 'merge_tree_conflict' | 'uncommitted_overlap';
  conflict_files: string[];
  error?: string | null;
}

export interface WorktreePreflightResponse {
  checked_at: string;
  worktrees_checked: number;
  pairs_checked: number;
  base_conflicts: WorktreePreflightBaseConflict[];
  pair_conflicts: WorktreePreflightConflict[];
  total_conflicts: number;
  status: 'clean' | 'conflict';
}

export interface EvidenceReceiptRow {
  receipt_id: string;
  mission_id?: string | null;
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

export interface EvolutionImprovementItem {
  item_id: string;
  source: string;
  category: string;
  severity: string;
  component?: string;
  title: string;
  status: string;
  evidence_summary?: string;
  proposed_fix?: string;
  created_at?: string;
}

export interface EvolutionSummaryResponse {
  summary: {
    counts: Record<string, number>;
    open_total: number;
    applied_total: number;
    calibrated_pairs: number;
  };
  items: EvolutionImprovementItem[];
}
