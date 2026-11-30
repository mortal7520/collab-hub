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
