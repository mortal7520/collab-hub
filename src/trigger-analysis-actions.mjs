import { logEvent } from './db.mjs';
import { analyzeEvolutionOpportunities, recordImprovementItem } from './evolution-api.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';

export const analysisActions = {
  evolve_analyze(db, { workspaceRoot, now }) {
    const res = { note: 'Queued evolution analysis', ts: now };
    Promise.resolve().then(() => analyzeEvolutionOpportunities(db, { projectDir: workspaceRoot })).catch(() => {});
    const summary = 'Triggered evolution telemetry analysis';
    const detail = res;
    return { summary, detail };
  },
  stuck_loop_scan(db) {
    const stuck = detectStuckPatterns(db);
    let recorded = 0;
    for (const p of stuck.patterns) {
      if (!['critical', 'high'].includes(p.severity)) continue;
      try {
        recordImprovementItem(db, {
          source: 'stuck_detector',
          category: 'reliability',
          severity: p.severity,
          project: p.project_dir ? p.project_dir.split(/[\\/]/).pop() || '*' : '*',
          component: p.member || p.type,
          title: p.summary,
          evidenceSummary: JSON.stringify({ type: p.type, count: p.count, task_ids: p.task_ids || [] }),
          proposedFix: `Apply stuck_brake or execute recommended action: ${p.recommended_action}`,
        });
        recorded += 1;
      } catch { /* best-effort */ }
    }
    if (stuck.count > 0) {
      logEvent(db, { eventType: 'system.stuck_detected', actor: 'collab-hub', payload: { count: stuck.count, recorded, types: stuck.patterns.map((p) => p.type) } });
    }
    const summary = `Stuck scan: ${stuck.count} pattern(s) (${recorded} logged to evolution backlog)`;
    const detail = { count: stuck.count, critical_count: stuck.critical_count, high_count: stuck.high_count, recorded };
    return { summary, detail };
  },
};
