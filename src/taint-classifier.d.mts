export function classifyTaint(text: string, sourceKind: string): {
  source_kind: 'trusted' | 'workspace_untrusted' | 'external_untrusted';
  taint_level: 'clean' | 'moderate_taint' | 'high_taint';
  safe_for_control_plane: boolean;
  injection_detected: boolean;
  findings: Array<{ code: string; severity: string; detail: string; matched_excerpt: string }>;
  sanitized_preview: string;
};
