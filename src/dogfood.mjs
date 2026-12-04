/**
 * CollabHub v3.4 — Post-Usage Dogfood Verification & Adversarial Review Loop (`src/dogfood.mjs`)
 *
 * Probes live runtime routes (or boots an ephemeral HTTP server on port 0), checks UI HTML/assets
 * for broken controls, leaked secrets, middle-dot clutter, or latency spikes, audits deliverable
 * quality, logs real findings into `improvement_items`, and emits a pragmatic cross-family
 * Adversarial Review Brief with an explicit anti-over-defensiveness rule.
 */
import path from 'node:path';
import { WORKSPACE_ROOT } from './config.mjs';
import { buildGlanceState } from './hud.mjs';
import { detectInlineSecret } from './mcp-hub.mjs';
import { auditDeliverableQuality, buildAdversarialReviewBrief } from './quality-gate.mjs';
import { recordImprovementItem } from './evolution-api.mjs';

const PROBE_ROUTES = [
  { path: '/', kind: 'html', slowMs: 1200 },
  { path: '/cockpit', kind: 'html', slowMs: 1200 },
  { path: '/api/health', kind: 'json', slowMs: 1200 },
  { path: '/api/glance', kind: 'json', slowMs: 1200 },
  { path: '/api/overview', kind: 'json', slowMs: 4000 },
  { path: '/api/doctor', kind: 'json', slowMs: 4000 },
  { path: '/api/usage/live?scan=0', kind: 'json', slowMs: 1200 },
];

async function probeEndpoint(baseUrl, routeSpec, { ephemeral = false } = {}) {
  const t0 = Date.now();
  const url = `${baseUrl.replace(/\/+$/, '')}${routeSpec.path}`;
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const text = await resp.text();
    const latencyMs = Date.now() - t0;
    const issues = [];
    if (!resp.ok) issues.push(`http_${resp.status}`);
    if (latencyMs > (routeSpec.slowMs || 1200)) issues.push(`slow_${latencyMs}ms`);
    if (detectInlineSecret(text)) issues.push('secret_leak');

    if (routeSpec.kind === 'json') {
      try {
        const parsed = JSON.parse(text);
        if (routeSpec.path === '/api/health' && parsed?.ok === false) {
          issues.push('health_unhealthy');
        }
        if (routeSpec.path === '/api/doctor') {
          const failedChecks = Array.isArray(parsed?.checks)
            ? parsed.checks.filter((c) => c && c.status === 'fail')
            : [];
          const relevantFails = ephemeral
            ? failedChecks.filter((c) => !['agent_roster', 'agent_mail_hub'].includes(c.id))
            : failedChecks;
          if (relevantFails.length > 0 || (!ephemeral && parsed?.overall === 'unhealthy')) {
            issues.push(`doctor_unhealthy:${relevantFails.map((c) => c.id || 'check').slice(0, 3).join(',') || 'overall'}`);
          }
        }
      } catch {
        issues.push('invalid_json');
      }
    } else {
      if (!/<html/i.test(text) || !/name=["']viewport["']/i.test(text)) {
        issues.push('missing_html_viewport');
      }
      if (text.includes('\u00b7')) {
        issues.push('middle_dot_in_html');
      }
    }

    return {
      path: routeSpec.path,
      kind: routeSpec.kind,
      status: resp.status,
      ok: resp.ok && issues.length === 0,
      latency_ms: latencyMs,
      bytes: Buffer.byteLength(text, 'utf8'),
      issues,
    };
  } catch (err) {
    return {
      path: routeSpec.path,
      kind: routeSpec.kind,
      status: 0,
      ok: false,
      latency_ms: Date.now() - t0,
      bytes: 0,
      issues: [`fetch_error:${String(err.message || err).slice(0, 80)}`],
    };
  }
}

/**
 * Execute an end-to-end live dogfood audit: HTTP runtime probes + quality gate + glance check
 * + automatic deduplicated `improvement_items` logging + cross-family adversarial review prompt.
 */
export async function runDogfoodAudit(db, {
  projectDir = WORKSPACE_ROOT,
  baseUrl = null,
  recordItems = true,
  includeArchHealth = false,
  spawnEphemeralServer = false,
  authorFamily = 'gemini',
  reviewerFamily = 'auto',
} = {}) {
  let effectiveUrl = baseUrl ? String(baseUrl).trim() : null;
  let ephemeralServer = null;

  try {
    if (!effectiveUrl && spawnEphemeralServer) {
      const { createDashboardServer } = await import('./dashboard.mjs');
      ephemeralServer = createDashboardServer(db, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: projectDir } });
      await new Promise((resolve, reject) => {
        ephemeralServer.once('error', reject);
        ephemeralServer.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = ephemeralServer.address();
      effectiveUrl = `http://127.0.0.1:${addr.port}`;
    }

    const runtimeProbes = [];
    if (effectiveUrl) {
      const isEphemeral = Boolean(ephemeralServer);
      for (const spec of PROBE_ROUTES) {
        runtimeProbes.push(await probeEndpoint(effectiveUrl, spec, { ephemeral: isEphemeral }));
      }
    }

    const qualityAudit = auditDeliverableQuality(db, {
      projectDir,
      strict: false,
      recordReceipt: false,
      includeArchHealth: Boolean(includeArchHealth),
    });

    const glance = buildGlanceState(db);
    const allIssues = [];

    for (const p of runtimeProbes) {
      if (!p.ok) {
        allIssues.push({
          severity: p.status === 0 || p.issues.includes('secret_leak') || p.status >= 500 ? 'critical' : 'medium',
          category: 'reliability',
          component: p.path,
          file: p.path,
          line: 1,
          title: `Live route probe issue on ${p.path}: ${p.issues.join(', ')}`,
          message: `HTTP ${p.status} (${p.latency_ms}ms) issues=${p.issues.join(', ')}`,
        });
      }
    }

    for (const f of qualityAudit.findings || []) {
      if (!['critical', 'high', 'medium'].includes(f.severity)) continue;
      allIssues.push({
        severity: f.severity,
        category: f.dimension === 'ui_anti_slop' ? 'tool_ux' : 'architecture',
        component: path.basename(String(f.file || 'project')),
        file: f.file || '.',
        line: f.line || 1,
        title: f.message,
        message: `${f.rule}: ${f.message}`,
      });
    }

    if ((glance.counts?.needs_you || 0) > 0) {
      allIssues.push({
        severity: 'low',
        category: 'reliability',
        component: 'glance',
        file: '.',
        line: 1,
        title: `${glance.counts.needs_you} attention item(s) waiting in live glance queue`,
        message: glance.attention_queue.slice(0, 3).map((q) => `[${q.agent}] ${q.one_liner}`).join(' | '),
      });
    }

    const recordedImprovements = [];
    if (recordItems && db) {
      const projName = path.basename(path.resolve(projectDir || WORKSPACE_ROOT)) || '*';
      for (const iss of allIssues.slice(0, 8)) {
        if (!['critical', 'high', 'medium'].includes(iss.severity)) continue;
        try {
          recordedImprovements.push(recordImprovementItem(db, {
            source: 'dogfood',
            category: iss.category,
            severity: iss.severity,
            project: projName,
            component: iss.component,
            title: iss.title,
            evidenceSummary: iss.message,
            proposedFix: 'Inspect finding in collab_evolve and patch cleanly.',
          }));
        } catch { /* best-effort */ }
      }
    }

    const probeFailures = runtimeProbes.filter((p) => !p.ok).length;
    const criticalOrHigh = allIssues.filter((i) => i.severity === 'critical' || i.severity === 'high').length;
    const score = Math.max(0, Math.min(100, qualityAudit.score - probeFailures * 12));
    const grade = score >= 90 ? 'A' : (score >= 78 ? 'B' : (score >= 65 ? 'C' : 'D'));
    const ok = probeFailures === 0 && criticalOrHigh === 0 && score >= 82;

    const adversarialBrief = buildAdversarialReviewBrief({
      projectDir,
      summary: `Live dogfood audit: probes=${runtimeProbes.length} (fail=${probeFailures}), quality=${qualityAudit.score}/100 (${qualityAudit.grade}), glance_attention=${glance.counts?.needs_you || 0}`,
      files: allIssues.map((i) => i.file).filter((v, idx, a) => v && v !== '.' && a.indexOf(v) === idx),
      authorFamily,
      reviewerFamily,
      findings: allIssues,
      strictScope: 'local-tool',
    });

    return {
      ok,
      score,
      grade,
      project_dir: path.resolve(projectDir || WORKSPACE_ROOT),
      probed_url: effectiveUrl,
      runtime_probes: runtimeProbes,
      glance_counts: glance.counts,
      quality_summary: {
        score: qualityAudit.score,
        grade: qualityAudit.grade,
        verdict: qualityAudit.verdict,
        scanned_files: qualityAudit.scanned_files,
        findings_count: (qualityAudit.findings || []).length,
      },
      issues_detected: allIssues.length,
      issues: allIssues,
      recorded_improvements: recordedImprovements.map((r) => ({ item_id: r.item_id, severity: r.severity, title: r.title })),
      adversarial_brief: adversarialBrief,
    };
  } finally {
    if (ephemeralServer) {
      try { await ephemeralServer.shutdown(); } catch {}
    }
  }
}

export default { runDogfoodAudit };
