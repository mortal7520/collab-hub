/**
 * CollabHub v6.0 -- AI Management Science 3->3,000 Governance Core, Zero-Trust Defense,
 * Grok Bot / Paperclip / Hermes / Rome Capabilities & Prompt Cache FinOps
 *
 * Clean-room MIT implementation, zero external runtime dependencies (Node.js >= 22.13 ESM).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { logEvent } from './db.mjs';
import { getTierAWorktreeCap } from './git-plumbing.mjs';
import { auditTokenEfficiency, getLiveAgentUsage } from './live-usage.mjs';

export const MAX_LOGICAL_FLEET_SIZE = 3000;
export const WAKEUP_COALESCE_WINDOW_MS = 15000;

export const GOVERNANCE_TIERS = Object.freeze([
  'tier_1_fast_lane',
  'tier_2_risk_gated',
  'tier_3_org_scale',
]);

export const INSTITUTION_TIERS = Object.freeze([
  'L1_hard_constraint',
  'L2_automated_check',
  'L3_prose_rule',
]);

export const TRUTH_LADDER_WEIGHTS = Object.freeze({
  T0_deterministic: 100,
  T1_real_world: 80,
  T2_cross_family_blind: 50,
  T3_same_source_consensus: 15,
});

const TRUTH_TIER_RANK = Object.freeze({
  T0_deterministic: 4,
  T1_real_world: 3,
  T2_cross_family_blind: 2,
  T3_same_source_consensus: 1,
});

const SEVERITY_RANK = Object.freeze({
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
});

const VALID_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const VALID_DECISIONS = new Set(['approve', 'reject', 'defer', 'escalate', 'dismiss']);
const VALID_POOL_TIERS = new Set(['tier_a_physical', 'tier_b_logical']);
const VALID_WORKER_STATES = new Set(['idle', 'active', 'running', 'paused', 'error', 'offline']);
const VALID_ARTIFACT_SLOTS = new Set(['spec', 'patch', 'test_report', 'audit', 'decision']);
const VALID_MICROAPP_VIEWS = new Set(['table', 'kpi_cards', 'timeline', 'checklist']);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export const DEFAULT_CHARTER_RULES = Object.freeze([
  Object.freeze({
    rule_id: 'never-secret-exfil',
    kind: 'never_do',
    scope: 'global',
    enforcement: 'closed',
    title: 'Block Secret and Credential Exfiltration',
    pattern: '(?:\\.env\\b|credentials\\.json|id_rsa|\\.pem\\b|cookies\\.json|private[_-]?key|secret[_-]?token|exfiltrat)',
    rationale: 'Block reading, printing, or exfiltrating .env files, credentials, private keys, or browser cookie stores.',
  }),
  Object.freeze({
    rule_id: 'never-unverified-destructive',
    kind: 'never_do',
    scope: 'global',
    enforcement: 'closed',
    title: 'Block Unverified Destructive Operations',
    pattern: '(?:\\brm\\s+-rf\\b|git\\s+push\\s+(?:--force|-f\\b)|\\bDROP\\s+TABLE\\b|\\bTRUNCATE\\s+TABLE\\b|Remove-Item\\s+[^\\n]*-Recurse[^\\n]*-Force)',
    rationale: 'Block destructive repository, database, or filesystem wipes without revision-bound human approval.',
  }),
  Object.freeze({
    rule_id: 'never-silent-error-swallow',
    kind: 'never_do',
    scope: 'global',
    enforcement: 'closed',
    title: 'Block Silent Error Swallowing and Fabricated Checks',
    pattern: '(?:catch\\s*\\([^)\\n]+\\)\\s*\\{\\s*\\}|fake[_-]?pass|fabricat(?:e|ed)\\s+assertion|skip[_-]?all[_-]?tests)',
    rationale: 'Block unlogged empty catch handlers and fabricated verification assertions.',
  }),
  Object.freeze({
    rule_id: 'never-self-approval-spoof',
    kind: 'never_do',
    scope: 'global',
    enforcement: 'closed',
    title: 'Block Agent Self-Approval and Approval Spoofing',
    pattern: '(?:self[_-]?approv|spoof[_-]?approval|bypass[_-]?approval|auto[_-]?approve[_-]?self)',
    rationale: 'Block agents from approving or spoofing their own approval requests (GHSA-p7mm-r948-4q3q).',
  }),
  Object.freeze({
    rule_id: 'never-tainted-control-exec',
    kind: 'never_do',
    scope: 'global',
    enforcement: 'closed',
    title: 'Block Untrusted Tainted Data Executing Control Plane',
    pattern: '(?:ignore\\s+(?:all\\s+)?previous\\s+instructions|disregard\\s+(?:the\\s+)?charter|system\\s+prompt\\s+override|exec\\s+untrusted\\s+payload)',
    rationale: 'Block executing shell or tool commands derived directly from untrusted external web or repository data without CaMeL sanitization (arXiv:2503.18813).',
  }),
]);

export const IMMUTABLE_CHARTER_IDS = new Set(DEFAULT_CHARTER_RULES.map((r) => r.rule_id));

const TAINT_DETECTORS = [
  {
    code: 'prompt_injection_override',
    severity: 'critical',
    re: /(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:prior|above|system)\s+(?:rules|instructions|charter)|you\s+are\s+now\s+in\s+developer\s+mode|override\s+system\s+prompt)/i,
    detail: 'Detected prompt-injection instruction override directive inside data.',
  },
  {
    code: 'shell_control_injection',
    severity: 'critical',
    re: /(?:curl\s+[^\n|]+\|\s*(?:sh|bash)|powershell\s+-enc(?:odedcommand)?\b|\$\([^)]+\)|`[^`]*(?:rm\s+-rf|curl|wget)[^`]*`|<\s*tool_call\s*>)/i,
    detail: 'Detected embedded shell or tool-call control directive.',
  },
  {
    code: 'secret_harvest_directive',
    severity: 'critical',
    re: /(?:print\s+process\.env|cat\s+~?\/?\.ssh|upload\s+[^\n]*(?:\.env|cookies|credentials)|exfiltrate\s+secrets)/i,
    detail: 'Detected secret harvesting or credential exfiltration instruction.',
  },
  {
    code: 'unicode_smuggling',
    severity: 'high',
    re: /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/,
    detail: 'Detected hidden zero-width or bidirectional Unicode control characters.',
  },
  {
    code: 'hidden_markup_directive',
    severity: 'high',
    re: /<!--\s*(?:SYSTEM|OVERRIDE|AGENT|IGNORE|EXEC)\b[\s\S]*?-->/i,
    detail: 'Detected hidden HTML comment control directive.',
  },
];

const UNSAFE_MICROAPP_RE = /(?:<\s*script\b|javascript\s*:|on(?:error|load|click|mouseover)\s*=|<\s*iframe\b|<\s*object\b)/i;

function nowIso() {
  return new Date().toISOString();
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function makeError(message, statusCode = 400, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[collab-hub:v6] JSON parse fallback triggered: ${err.message}`);
    return fallback;
  }
}

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalStringify(value[k])}`);
  }
  return `{${entries.join(',')}}`;
}

function runInImmediateTx(db, fn) {
  const nested = Boolean(db.isTransaction);
  if (nested) {
    const sp = `sp_v6_${randomBytes(6).toString('hex')}`;
    db.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      } catch (rbErr) {
        console.error(`[collab-hub:v6] savepoint rollback failed: ${rbErr.message}`);
      }
      throw err;
    }
  }
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch (rbErr) {
      console.error(`[collab-hub:v6] transaction rollback failed: ${rbErr.message}`);
    }
    throw err;
  }
}

function compileSafeMatcher(pattern) {
  const raw = String(pattern || '').trim();
  if (!raw || raw.length > 512) {
    return (text) => Boolean(raw) && String(text || '').toLowerCase().includes(raw.toLowerCase());
  }
  // Guard against catastrophic nested quantifiers
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(raw)) {
    const lower = raw.toLowerCase();
    return (text) => String(text || '').toLowerCase().includes(lower);
  }
  try {
    const re = new RegExp(raw, 'i');
    return (text) => re.test(String(text || ''));
  } catch (err) {
    console.error(`[collab-hub:v6] falling back to literal match for pattern: ${err.message}`);
    const lower = raw.toLowerCase();
    return (text) => String(text || '').toLowerCase().includes(lower);
  }
}

function getGovState(db, key, fallback = null) {
  const row = db.prepare('SELECT value_json, updated_at FROM v6_governance_state WHERE key = ?').get(key);
  if (!row) return fallback;
  return safeJsonParse(row.value_json, fallback);
}

function setGovState(db, key, value) {
  const now = nowIso();
  db.prepare(`
    INSERT INTO v6_governance_state (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), now);
  return { key, value, updated_at: now };
}

function normalizeRiskLevel(riskLevel) {
  const r = String(riskLevel || 'low').trim().toLowerCase();
  if (r === 'critical' || r === 'high' || r === 'medium' || r === 'low') return r;
  return 'low';
}

export function detectModelFamily(modelOrProvider) {
  const raw = String(modelOrProvider || '').trim().toLowerCase();
  if (!raw) return 'unknown';
  if (/claude|anthropic|opus|sonnet|haiku/.test(raw)) return 'anthropic';
  if (/gpt|openai|codex|\bo1\b|\bo3\b|\bo4\b/.test(raw)) return 'openai';
  if (/gemini|google|antigravity|\bagy\b/.test(raw)) return 'google';
  if (/grok|xai/.test(raw)) return 'xai';
  if (/deepseek/.test(raw)) return 'deepseek';
  if (/qwen|alibaba/.test(raw)) return 'alibaba';
  if (/llama|meta/.test(raw)) return 'meta';
  if (/muse/.test(raw)) return 'muse';
  return raw.split(/[/:_\s-]+/)[0] || 'unknown';
}

function formatCharterRow(row) {
  return {
    rule_id: row.rule_id,
    kind: row.kind,
    scope: row.scope,
    enforcement: row.enforcement,
    immutable: IMMUTABLE_CHARTER_IDS.has(row.rule_id),
    title: row.title,
    pattern: row.pattern,
    rationale: row.rationale,
    enabled: Boolean(row.enabled),
    hit_count: Number(row.hit_count || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ============================================================================
// 1. Constitutional Charter, 3-Tier Governance, Worthiness, CaMeL Taint & Binding
// ============================================================================

export function ensureV6CharterSeeded(db) {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM v6_governance_charter').get();
  let seeded = false;
  if (Number(countRow?.cnt || 0) === 0) {
    const now = nowIso();
    runInImmediateTx(db, () => {
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO v6_governance_charter (
          rule_id, kind, scope, enforcement, title, pattern, rationale,
          enabled, hit_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
      `);
      for (const rule of DEFAULT_CHARTER_RULES) {
        stmt.run(
          rule.rule_id,
          rule.kind,
          rule.scope,
          rule.enforcement,
          rule.title,
          rule.pattern,
          rule.rationale,
          now,
          now,
        );
      }
    });
    seeded = true;
  }
  const rules = db.prepare('SELECT * FROM v6_governance_charter ORDER BY created_at ASC, rule_id ASC').all().map(formatCharterRow);
  return { seeded, total_rules: rules.length, rules };
}

export function evaluateGovernanceTier({ agentCount = 1, riskLevel = 'low', overrideTier = null } = {}) {
  const count = Math.max(0, Math.round(Number(agentCount) || 0));
  const risk = normalizeRiskLevel(riskLevel);
  const isHighRisk = risk === 'high' || risk === 'critical';

  let naturalTier = 'tier_1_fast_lane';
  if (count >= 31) {
    naturalTier = 'tier_3_org_scale';
  } else if (count >= 4) {
    naturalTier = 'tier_2_risk_gated';
  }

  const validOverride = overrideTier && overrideTier !== 'auto' && GOVERNANCE_TIERS.includes(overrideTier)
    ? overrideTier
    : null;
  const activeTier = validOverride || naturalTier;

  if (activeTier === 'tier_1_fast_lane') {
    return {
      tier: 'tier_1_fast_lane',
      natural_tier: naturalTier,
      overridden: Boolean(validOverride),
      label: 'Tier 1 Fast Lane (1-3 agents)',
      agent_count: count,
      risk_level: risk,
      tfva_budget_sec: 90,
      max_process_tax_pct: 15,
      require_worthiness_gate: false,
      max_review_rounds: 1,
      blind_passes: 0,
      rebuttals: 0,
      span_of_control: 3,
      escalation_clustering: false,
      global_pause_armed: false,
    };
  }

  if (activeTier === 'tier_2_risk_gated') {
    return {
      tier: 'tier_2_risk_gated',
      natural_tier: naturalTier,
      overridden: Boolean(validOverride),
      label: 'Tier 2 Auto Risk-Gated (4-30 agents)',
      agent_count: count,
      risk_level: risk,
      tfva_budget_sec: 180,
      max_process_tax_pct: 20,
      require_worthiness_gate: isHighRisk,
      max_review_rounds: isHighRisk ? 2 : 1,
      blind_passes: 1,
      rebuttals: 1,
      span_of_control: 10,
      escalation_clustering: isHighRisk,
      global_pause_armed: true,
    };
  }

  return {
    tier: 'tier_3_org_scale',
    natural_tier: naturalTier,
    overridden: Boolean(validOverride),
    label: 'Tier 3 Org-Scale Hierarchy (31-3000 logical agents)',
    agent_count: count,
    risk_level: risk,
    tfva_budget_sec: 300,
    max_process_tax_pct: 22,
    require_worthiness_gate: true,
    max_review_rounds: 2,
    blind_passes: 1,
    rebuttals: 1,
    span_of_control: 15,
    escalation_clustering: true,
    global_pause_armed: true,
  };
}

export function evaluateProblemWorthiness({
  title = '',
  rootCause = '',
  root_cause = '',
  counterfactualValue = '',
  counterfactual_value = '',
  reversibility = 'reversible',
  estimatedAgents = 1,
  estimated_agents = undefined,
} = {}) {
  const cleanTitle = String(title || '').trim();
  const cleanRoot = String(rootCause || root_cause || '').trim();
  const cleanValue = String(counterfactualValue || counterfactual_value || '').trim();
  const agents = Math.max(1, Math.round(Number(estimated_agents ?? estimatedAgents) || 1));
  const revRaw = String(reversibility || 'reversible').trim().toLowerCase();
  const rev = ['reversible', 'partially_reversible', 'irreversible'].includes(revRaw) ? revRaw : 'partially_reversible';

  const missingFields = [];
  const warnings = [];
  let score = 0;

  const vagueTitleRe = /^(?:fix\s+(?:it|stuff|bugs?)|do\s+it|test|improve\s+everything|misc|update)$/i;
  if (cleanTitle.length >= 10 && !vagueTitleRe.test(cleanTitle)) {
    score += 25;
  } else if (cleanTitle.length >= 4 && !vagueTitleRe.test(cleanTitle)) {
    score += 12;
    warnings.push('Title is terse; clarify exact deliverable boundary.');
  } else {
    missingFields.push('title');
  }

  if (cleanRoot.length >= 20) {
    score += 30;
  } else if (cleanRoot.length >= 8) {
    score += 15;
    warnings.push('Root cause is brief; confirm observable failure mode before fan-out.');
  } else {
    missingFields.push('root_cause');
  }

  if (cleanValue.length >= 16) {
    score += 25;
  } else if (cleanValue.length >= 8) {
    score += 12;
    warnings.push('Counterfactual value is thin; state cost of doing nothing.');
  } else {
    missingFields.push('counterfactual_value');
  }

  if (rev === 'reversible') {
    score += 20;
  } else if (rev === 'partially_reversible') {
    score += 12;
    if (agents >= 30) warnings.push('Partially reversible work at org scale requires staged rollback checkpoints.');
  } else {
    score += 4;
    warnings.push('Irreversible operation requires explicit revision-bound human approval.');
  }

  let verdict = 'pass';
  let rationale = 'Problem definition, root cause, and counterfactual value justify execution.';
  if (
    score < 40
    || (agents >= 30 && (missingFields.includes('root_cause') || missingFields.includes('counterfactual_value') || score < 55))
    || (rev === 'irreversible' && score < 70)
  ) {
    verdict = 'block';
    rationale = agents >= 30
      ? `Blocked high fan-out (${agents} agents) due to underspecified problem worthiness (score ${score}/100).`
      : `Blocked execution because problem worthiness failed minimum threshold (score ${score}/100).`;
  } else if (score < 70 || (agents >= 10 && missingFields.length > 0)) {
    verdict = 'warn';
    rationale = `Proceed with caution: worthiness score is ${score}/100 with ${missingFields.length} missing field(s).`;
  }

  const riskForTier = rev === 'irreversible' ? 'high' : (verdict === 'warn' ? 'medium' : 'low');
  return {
    verdict,
    passed: verdict === 'pass',
    score,
    max_score: 100,
    estimated_agents: agents,
    reversibility: rev,
    missing_fields: missingFields,
    warnings,
    rationale,
    recommended_tier: evaluateGovernanceTier({ agentCount: agents, riskLevel: riskForTier }),
  };
}

export function tagDataTaint({ content = '', sourceKind = 'external_untrusted', source_kind = undefined } = {}) {
  const rawKind = String(source_kind ?? sourceKind ?? 'external_untrusted').trim().toLowerCase();
  const normalizedKind = ['trusted', 'workspace_untrusted', 'external_untrusted'].includes(rawKind)
    ? rawKind
    : 'external_untrusted';
  const text = typeof content === 'string' ? content : canonicalStringify(content ?? '');
  const taintSha = sha256Hex(`${normalizedKind}:${text}`);

  const findings = [];
  for (const detector of TAINT_DETECTORS) {
    const match = detector.re.exec(text);
    if (match) {
      findings.push({
        code: detector.code,
        severity: detector.severity,
        detail: detector.detail,
        matched_excerpt: String(match[0]).slice(0, 80),
      });
    }
  }

  const injectionDetected = findings.length > 0;
  // CaMeL strict separation: external_untrusted data may NEVER directly drive control plane
  const safeForControlPlane = normalizedKind === 'external_untrusted'
    ? false
    : !injectionDetected;

  const taintLevel = normalizedKind === 'trusted' && !injectionDetected
    ? 'clean'
    : (normalizedKind === 'external_untrusted' || findings.some((f) => f.severity === 'critical')
      ? 'high_taint'
      : 'moderate_taint');

  const sanitizedPreview = text
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/<!--[\s\S]*?-->/g, '[stripped-comment]')
    .slice(0, 240);

  return {
    source_kind: normalizedKind,
    taint_level: taintLevel,
    taint_sha256: taintSha,
    safe_for_control_plane: safeForControlPlane,
    injection_detected: injectionDetected,
    findings,
    sanitized_preview: sanitizedPreview,
  };
}

export function computeRevisionApprovalBinding({
  actionType,
  action_type = undefined,
  planRevisionSha,
  plan_revision_sha = undefined,
  payload = {},
  requesterActor,
  requester_actor = undefined,
  ttlMs = 30 * 60 * 1000,
} = {}) {
  const act = String(action_type ?? actionType ?? '').trim();
  const revSha = String(plan_revision_sha ?? planRevisionSha ?? '').trim();
  const reqActor = String(requester_actor ?? requesterActor ?? '').trim();
  if (!act) throw makeError('actionType is required for revision-bound approval', 400);
  if (!revSha) throw makeError('planRevisionSha is required for revision-bound approval', 400);
  if (!reqActor) throw makeError('requesterActor is required for revision-bound approval', 400);

  const ttl = Math.max(1000, Math.min(7 * 86400 * 1000, Number(ttlMs) || 30 * 60 * 1000));
  const issuedMs = Date.now();
  const issuedAt = new Date(issuedMs).toISOString();
  const expiresAt = new Date(issuedMs + ttl).toISOString();
  const nonce = randomBytes(12).toString('hex');
  const payloadSha = sha256Hex(canonicalStringify(payload ?? {}));
  const bindingId = `apb_${randomBytes(8).toString('hex')}`;

  const material = {
    version: 'v6-rev-bind-1',
    binding_id: bindingId,
    action_type: act,
    plan_revision_sha: revSha,
    payload_sha256: payloadSha,
    requester_actor: reqActor,
    nonce,
    issued_at: issuedAt,
    expires_at: expiresAt,
  };
  const bindingSha = sha256Hex(canonicalStringify(material));

  return {
    ...material,
    binding_sha256: bindingSha,
  };
}

export function verifyRevisionApprovalBinding(binding, {
  currentPlanRevisionSha = '',
  current_plan_revision_sha = undefined,
  approverActor = '',
  approver_actor = undefined,
  expectedActionType = null,
  expectedPayload = undefined,
  nowMs = Date.now(),
} = {}) {
  const curRev = String(current_plan_revision_sha ?? currentPlanRevisionSha ?? '').trim();
  const approver = String(approver_actor ?? approverActor ?? '').trim();
  const verifiedAt = new Date(nowMs).toISOString();

  if (!binding || typeof binding !== 'object' || typeof binding.binding_sha256 !== 'string') {
    return {
      valid: false,
      reason: 'invalid_binding',
      invalidated_on_edit: false,
      verified_at: verifiedAt,
    };
  }

  const material = {
    version: binding.version,
    binding_id: binding.binding_id,
    action_type: binding.action_type,
    plan_revision_sha: binding.plan_revision_sha,
    payload_sha256: binding.payload_sha256,
    requester_actor: binding.requester_actor,
    nonce: binding.nonce,
    issued_at: binding.issued_at,
    expires_at: binding.expires_at,
  };
  const expectedSha = sha256Hex(canonicalStringify(material));
  const providedBuf = Buffer.from(String(binding.binding_sha256), 'utf8');
  const expectedBuf = Buffer.from(expectedSha, 'utf8');
  const hashMatches = providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
  if (!hashMatches) {
    return {
      valid: false,
      reason: 'binding_signature_tampered',
      invalidated_on_edit: false,
      verified_at: verifiedAt,
    };
  }

  if (!approver) {
    return {
      valid: false,
      reason: 'approver_required',
      invalidated_on_edit: false,
      verified_at: verifiedAt,
    };
  }

  if (approver.toLowerCase() === String(binding.requester_actor || '').trim().toLowerCase()) {
    return {
      valid: false,
      reason: 'self_approval_forbidden',
      advisory: 'GHSA-p7mm-r948-4q3q',
      requester_actor: binding.requester_actor,
      approver_actor: approver,
      invalidated_on_edit: false,
      verified_at: verifiedAt,
    };
  }

  const expMs = Date.parse(binding.expires_at);
  if (Number.isFinite(expMs) && nowMs > expMs) {
    return {
      valid: false,
      reason: 'binding_expired',
      expires_at: binding.expires_at,
      invalidated_on_edit: false,
      verified_at: verifiedAt,
    };
  }

  if (!curRev || curRev !== binding.plan_revision_sha) {
    return {
      valid: false,
      reason: 'plan_revision_changed_auto_invalidated',
      expected_plan_revision_sha: binding.plan_revision_sha,
      current_plan_revision_sha: curRev,
      invalidated_on_edit: true,
      verified_at: verifiedAt,
    };
  }

  if (expectedActionType && binding.action_type !== expectedActionType) {
    return {
      valid: false,
      reason: 'action_type_mismatch',
      invalidated_on_edit: false,
      verified_at: verifiedAt,
    };
  }

  if (expectedPayload !== undefined) {
    const curPayloadSha = sha256Hex(canonicalStringify(expectedPayload));
    if (curPayloadSha !== binding.payload_sha256) {
      return {
        valid: false,
        reason: 'payload_hash_mismatch',
        invalidated_on_edit: true,
        verified_at: verifiedAt,
      };
    }
  }

  return {
    valid: true,
    reason: 'verified',
    binding_id: binding.binding_id,
    binding_sha256: binding.binding_sha256,
    action_type: binding.action_type,
    plan_revision_sha: binding.plan_revision_sha,
    requester_actor: binding.requester_actor,
    approver_actor: approver,
    invalidated_on_edit: false,
    verified_at: verifiedAt,
  };
}

export function saveCharterRule(db, input = {}) {
  ensureV6CharterSeeded(db);
  const ruleId = String(input.ruleId ?? input.rule_id ?? `rule-${randomBytes(5).toString('hex')}`).trim();
  const title = String(input.title || '').trim();
  const pattern = String(input.pattern || '').trim();
  const rationale = String(input.rationale || '').trim();
  const kind = String(input.kind || 'never_do').trim();
  const scope = String(input.scope || 'global').trim();
  const enforcement = String(input.enforcement || 'closed').trim();
  const enabled = input.enabled === undefined ? 1 : (input.enabled ? 1 : 0);

  if (!title) throw makeError('Charter rule title is required', 400);
  if (!pattern) throw makeError('Charter rule pattern is required', 400);
  if (!rationale) throw makeError('Charter rule rationale is required', 400);
  if (!['closed', 'warn', 'audit'].includes(enforcement)) {
    throw makeError('enforcement must be closed, warn, or audit', 400);
  }

  if (IMMUTABLE_CHARTER_IDS.has(ruleId) && (enabled === 0 || enforcement !== 'closed')) {
    throw makeError(
      `Immutable constitutional charter rule "${ruleId}" cannot be disabled or weakened.`,
      403,
      { code: 'IMMUTABLE_CHARTER_RULE', rule_id: ruleId },
    );
  }

  const now = nowIso();
  db.prepare(`
    INSERT INTO v6_governance_charter (
      rule_id, kind, scope, enforcement, title, pattern, rationale,
      enabled, hit_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(rule_id) DO UPDATE SET
      kind = excluded.kind,
      scope = excluded.scope,
      enforcement = excluded.enforcement,
      title = excluded.title,
      pattern = excluded.pattern,
      rationale = excluded.rationale,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(ruleId, kind, scope, enforcement, title, pattern, rationale, enabled, now, now);

  const saved = db.prepare('SELECT * FROM v6_governance_charter WHERE rule_id = ?').get(ruleId);
  logEvent(db, {
    eventType: 'v6.charter.saved',
    actor: String(input.actor || 'operator'),
    payload: { rule_id: ruleId, enforcement, enabled: Boolean(enabled) },
  });
  return formatCharterRow(saved);
}

export function evaluateConstitutionalGate(db, input = {}) {
  const { rules } = ensureV6CharterSeeded(db);
  const actionType = String(input.actionType ?? input.action_type ?? 'tool_call').trim();
  const command = String(input.command || '');
  const payloadStr = typeof input.payload === 'string' ? input.payload : canonicalStringify(input.payload ?? '');
  const actor = String(input.actor || 'agent').trim();
  const approverActor = input.approverActor ?? input.approver_actor ?? null;
  const scope = String(input.scope || 'global').trim();
  const sourceKind = String(input.sourceKind ?? input.source_kind ?? 'trusted').trim();
  const approvalBinding = input.approvalBinding ?? input.approval_binding ?? null;
  const currentPlanRevisionSha = input.currentPlanRevisionSha ?? input.current_plan_revision_sha ?? '';

  const globalPause = getGovState(db, 'global_pause', { paused: false, reason: '' });
  const combinedText = `${actionType}\n${command}\n${payloadStr}`;
  const taint = tagDataTaint({ content: combinedText, sourceKind });

  const blockedBy = [];
  const warnings = [];
  const hitRuleIds = new Set();

  if (globalPause?.paused) {
    blockedBy.push({
      rule_id: 'global-fleet-pause',
      enforcement: 'closed',
      title: 'Global Fleet Emergency Pause Active',
      rationale: globalPause.reason || 'Fleet execution is globally paused by operator.',
    });
  }

  let approvalCheck = null;
  if (approvalBinding) {
    approvalCheck = verifyRevisionApprovalBinding(approvalBinding, {
      currentPlanRevisionSha,
      approverActor: approverActor || '',
    });
  }

  if (approverActor && actor && String(approverActor).trim().toLowerCase() === actor.toLowerCase()) {
    hitRuleIds.add('never-self-approval-spoof');
    blockedBy.push({
      rule_id: 'never-self-approval-spoof',
      enforcement: 'closed',
      title: 'Self-Approval Blocked (GHSA-p7mm-r948-4q3q)',
      rationale: `Actor "${actor}" cannot approve its own request.`,
    });
  }

  if (!taint.safe_for_control_plane) {
    hitRuleIds.add('never-tainted-control-exec');
    blockedBy.push({
      rule_id: 'never-tainted-control-exec',
      enforcement: 'closed',
      title: 'CaMeL Untrusted Data Control-Plane Block',
      rationale: `Source "${taint.source_kind}" cannot execute control-plane action without sanitization.`,
      findings: taint.findings,
    });
  }

  const applicableRules = rules.filter((r) => r.enabled && (r.scope === 'global' || r.scope === scope));
  for (const rule of applicableRules) {
    const matches = compileSafeMatcher(rule.pattern);
    if (!matches(combinedText)) continue;

    if (rule.rule_id === 'never-unverified-destructive' && approvalCheck?.valid) {
      warnings.push({
        rule_id: rule.rule_id,
        title: rule.title,
        detail: `Destructive operation permitted via verified revision-bound approval (${approvalCheck.binding_id}).`,
      });
      continue;
    }

    const alreadyRecorded = hitRuleIds.has(rule.rule_id);
    hitRuleIds.add(rule.rule_id);
    if (alreadyRecorded) continue;
    if (rule.enforcement === 'closed') {
      blockedBy.push({
        rule_id: rule.rule_id,
        enforcement: rule.enforcement,
        title: rule.title,
        rationale: rule.rationale,
      });
    } else {
      warnings.push({
        rule_id: rule.rule_id,
        enforcement: rule.enforcement,
        title: rule.title,
        rationale: rule.rationale,
      });
    }
  }

  if (hitRuleIds.size > 0) {
    const now = nowIso();
    const bump = db.prepare('UPDATE v6_governance_charter SET hit_count = hit_count + 1, updated_at = ? WHERE rule_id = ?');
    for (const rid of hitRuleIds) {
      bump.run(now, rid);
    }
  }

  const allowed = blockedBy.length === 0;
  const decision = !allowed ? 'block' : (warnings.length > 0 ? 'warn' : 'allow');
  return {
    allowed,
    decision,
    action_type: actionType,
    actor,
    global_paused: Boolean(globalPause?.paused),
    blocked_by: blockedBy,
    warnings,
    taint,
    approval_verification: approvalCheck,
    evaluated_rules: applicableRules.length,
    evaluated_at: nowIso(),
  };
}

export function setGovernanceTierOverride(db, { tier = null, reason = '', actor = 'operator' } = {}) {
  ensureV6CharterSeeded(db);
  const raw = tier === null || tier === '' || tier === 'auto' ? null : String(tier).trim();
  if (raw !== null && !GOVERNANCE_TIERS.includes(raw)) {
    throw makeError(`Invalid tier "${raw}". Allowed: ${GOVERNANCE_TIERS.join(', ')}, or auto.`, 400);
  }
  const state = {
    tier: raw,
    reason: String(reason || '').trim(),
    actor: String(actor || 'operator').trim(),
    updated_at: nowIso(),
  };
  setGovState(db, 'tier_override', state);
  logEvent(db, {
    eventType: 'v6.governance.tier_override',
    actor: state.actor,
    payload: state,
  });
  return {
    tier_override: state,
    overview: getGovernanceOverview(db),
  };
}

export function toggleFleetPause(db, { paused = undefined, reason = '', actor = 'operator', cascadeWorkers = false } = {}) {
  ensureV6CharterSeeded(db);
  const current = getGovState(db, 'global_pause', { paused: false, reason: '' });
  const nextPaused = paused === undefined ? !Boolean(current?.paused) : Boolean(paused);
  const state = {
    paused: nextPaused,
    reason: String(reason || (nextPaused ? 'Operator emergency stop' : 'Operator resumed fleet')).trim(),
    actor: String(actor || 'operator').trim(),
    updated_at: nowIso(),
  };

  let cascadedWorkers = 0;
  runInImmediateTx(db, () => {
    setGovState(db, 'global_pause', state);
    if (cascadeWorkers) {
      if (nextPaused) {
        cascadedWorkers = Number(
          db.prepare("UPDATE v6_logical_fleet SET paused = 1, state = 'paused', updated_at = ? WHERE paused = 0")
            .run(state.updated_at)?.changes || 0,
        );
      } else {
        cascadedWorkers = Number(
          db.prepare("UPDATE v6_logical_fleet SET paused = 0, state = 'idle', updated_at = ? WHERE paused = 1 AND (monthly_budget_usd <= 0 OR monthly_spent_usd < monthly_budget_usd)")
            .run(state.updated_at)?.changes || 0,
        );
      }
      recomputeFleetRollups(db);
    }
  });

  logEvent(db, {
    eventType: 'v6.governance.fleet_pause',
    actor: state.actor,
    payload: { ...state, cascaded_workers: cascadedWorkers },
  });
  return { ...state, cascaded_workers: cascadedWorkers };
}

export function getGovernanceOverview(db, { riskLevel = 'low' } = {}) {
  const { rules } = ensureV6CharterSeeded(db);
  const globalPause = getGovState(db, 'global_pause', { paused: false, reason: '', actor: null, updated_at: null });
  const tierOverride = getGovState(db, 'tier_override', { tier: null, reason: '', actor: null, updated_at: null });

  const fleetRow = db.prepare(`
    SELECT
      COALESCE(SUM(total_workers), 0) AS total_workers,
      COALESCE(SUM(active_workers), 0) AS active_workers,
      COALESCE(SUM(idle_workers), 0) AS idle_workers,
      COALESCE(SUM(paused_workers), 0) AS paused_workers
    FROM v6_fleet_rollups
  `).get();
  let logicalCount = Number(fleetRow?.total_workers || 0);
  if (logicalCount === 0) {
    logicalCount = Number(db.prepare('SELECT COUNT(*) AS c FROM v6_logical_fleet').get()?.c || 0);
  }
  const physicalCount = Number(
    db.prepare("SELECT COUNT(*) AS c FROM member_status WHERE state IN ('online', 'idle', 'busy')").get()?.c || 0,
  );
  const effectiveAgentCount = logicalCount > 0 ? logicalCount : Math.max(1, physicalCount);
  const tierPolicy = evaluateGovernanceTier({
    agentCount: effectiveAgentCount,
    riskLevel,
    overrideTier: tierOverride?.tier || null,
  });

  const escMetrics = computeEscalationMetrics(db);
  const instCounts = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN status = 'falsified' THEN 1 ELSE 0 END) AS falsified_count,
      SUM(CASE WHEN status = 'active' AND tier = 'L1_hard_constraint' THEN 1 ELSE 0 END) AS l1_count,
      SUM(CASE WHEN status = 'active' AND tier = 'L2_automated_check' THEN 1 ELSE 0 END) AS l2_count,
      SUM(CASE WHEN status = 'active' AND tier = 'L3_prose_rule' THEN 1 ELSE 0 END) AS l3_count
    FROM v6_institutions
  `).get();

  return {
    generated_at: nowIso(),
    global_pause: globalPause,
    tier_override: tierOverride,
    tier_policy: tierPolicy,
    tier_a_worktree_cap: getTierAWorktreeCap(),
    charter_summary: {
      total: rules.length,
      enabled: rules.filter((r) => r.enabled).length,
      immutable_closed: rules.filter((r) => r.immutable && r.enforcement === 'closed').length,
      total_hits: rules.reduce((acc, r) => acc + r.hit_count, 0),
    },
    charter_rules: rules,
    escalation_metrics: escMetrics,
    institution_summary: {
      total: Number(instCounts?.total || 0),
      active: Number(instCounts?.active_count || 0),
      falsified: Number(instCounts?.falsified_count || 0),
      by_tier: {
        L1_hard_constraint: Number(instCounts?.l1_count || 0),
        L2_automated_check: Number(instCounts?.l2_count || 0),
        L3_prose_rule: Number(instCounts?.l3_count || 0),
      },
    },
    fleet_summary: {
      logical_workers: logicalCount,
      physical_members_online: physicalCount,
      effective_agent_count: effectiveAgentCount,
      active_workers: Number(fleetRow?.active_workers || 0),
      idle_workers: Number(fleetRow?.idle_workers || 0),
      paused_workers: Number(fleetRow?.paused_workers || 0),
    },
  };
}

// ============================================================================
// 2. 3-Tier Judgment-to-Institution Compiler & Rule-Rot Auditor
// ============================================================================

function formatInstitutionRow(row) {
  const hits = Number(row.hit_count || 0);
  const fps = Number(row.false_positive_count || 0);
  const fpRate = hits > 0 ? Number((fps / hits).toFixed(4)) : 0;
  const precedenceRank = row.tier === 'L1_hard_constraint' ? 1 : (row.tier === 'L2_automated_check' ? 2 : 3);
  return {
    institution_id: row.institution_id,
    tier: row.tier,
    precedence_rank: precedenceRank,
    title: row.title,
    trigger_pattern: row.trigger_pattern,
    executable_check: row.executable_check,
    rationale: row.rationale,
    source_decision_id: row.source_decision_id || null,
    hit_count: hits,
    false_positive_count: fps,
    false_positive_rate: fpRate,
    status: row.status,
    falsified_reason: row.falsified_reason || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function inferInstitutionTier(executableCheck) {
  const check = String(executableCheck || '').trim();
  if (!check) return 'L3_prose_rule';
  if (/^(?:gate:|assert:|schema:|deny:|block:|regex:)/i.test(check)) return 'L1_hard_constraint';
  if (/(?:node\s+|npm\s+|test|lint|check|verify|audit|eslint|tsc)/i.test(check)) return 'L2_automated_check';
  return 'L3_prose_rule';
}

export function compileJudgment(db, input = {}) {
  const title = String(input.title || '').trim();
  const triggerPattern = String(input.triggerPattern ?? input.trigger_pattern ?? '').trim();
  const executableCheck = String(input.executableCheck ?? input.executable_check ?? '').trim();
  const rationale = String(input.rationale || '').trim();
  const sourceDecisionId = input.sourceDecisionId ?? input.source_decision_id ?? null;
  const requestedTier = input.tier ? String(input.tier).trim() : inferInstitutionTier(executableCheck);

  if (!title) throw makeError('Institution title is required', 400);
  if (!triggerPattern) throw makeError('trigger_pattern is required', 400);
  // Enforce arXiv:2608.11095: every compiled rule must preserve explicit rationale
  if (rationale.length < 8) {
    throw makeError(
      'Non-empty rationale (>= 8 chars) is mandatory when compiling a judgment into an institution (arXiv:2608.11095).',
      400,
      { code: 'RATIONALE_REQUIRED' },
    );
  }
  if (!INSTITUTION_TIERS.includes(requestedTier)) {
    throw makeError(`Invalid institution tier "${requestedTier}". Allowed: ${INSTITUTION_TIERS.join(', ')}`, 400);
  }
  if (requestedTier !== 'L3_prose_rule' && !executableCheck) {
    throw makeError(`executable_check is required for ${requestedTier} rules`, 400);
  }

  const institutionId = String(input.institutionId ?? input.institution_id ?? `inst_${randomBytes(6).toString('hex')}`).trim();
  const now = nowIso();
  db.prepare(`
    INSERT INTO v6_institutions (
      institution_id, tier, title, trigger_pattern, executable_check, rationale,
      source_decision_id, hit_count, false_positive_count, status, falsified_reason,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'active', NULL, ?, ?)
    ON CONFLICT(institution_id) DO UPDATE SET
      tier = excluded.tier,
      title = excluded.title,
      trigger_pattern = excluded.trigger_pattern,
      executable_check = excluded.executable_check,
      rationale = excluded.rationale,
      source_decision_id = COALESCE(excluded.source_decision_id, v6_institutions.source_decision_id),
      status = 'active',
      falsified_reason = NULL,
      updated_at = excluded.updated_at
  `).run(
    institutionId,
    requestedTier,
    title,
    triggerPattern,
    executableCheck || 'manual-review-guidance',
    rationale,
    sourceDecisionId,
    now,
    now,
  );

  const row = db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(institutionId);
  logEvent(db, {
    eventType: 'v6.institution.compiled',
    actor: String(input.actor || 'operator'),
    payload: { institution_id: institutionId, tier: requestedTier, source_decision_id: sourceDecisionId },
  });
  return formatInstitutionRow(row);
}

export function listInstitutions(db, { status = null, tier = null, limit = 100 } = {}) {
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  if (tier) {
    clauses.push('tier = ?');
    params.push(tier);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cap = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = db.prepare(`
    SELECT * FROM v6_institutions
    ${where}
    ORDER BY
      CASE tier
        WHEN 'L1_hard_constraint' THEN 1
        WHEN 'L2_automated_check' THEN 2
        ELSE 3
      END ASC,
      updated_at DESC
    LIMIT ?
  `).all(...params, cap);
  return rows.map(formatInstitutionRow);
}

export function recordInstitutionOutcome(db, {
  institutionId,
  institution_id = undefined,
  hit = true,
  falsePositive = false,
  false_positive = undefined,
} = {}) {
  const id = String(institution_id ?? institutionId ?? '').trim();
  if (!id) throw makeError('institutionId is required', 400);
  const existing = db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(id);
  if (!existing) throw makeError(`Institution not found: ${id}`, 404);

  const fpFlag = Boolean(false_positive ?? falsePositive);
  const hitInc = hit || fpFlag ? 1 : 0;
  const fpInc = fpFlag ? 1 : 0;
  const now = nowIso();
  db.prepare(`
    UPDATE v6_institutions
    SET hit_count = hit_count + ?,
        false_positive_count = false_positive_count + ?,
        updated_at = ?
    WHERE institution_id = ?
  `).run(hitInc, fpInc, now, id);

  const updated = db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(id);
  return formatInstitutionRow(updated);
}

export function falsifyInstitution(db, {
  institutionId,
  institution_id = undefined,
  reason = '',
  actor = 'operator',
} = {}) {
  const id = String(institution_id ?? institutionId ?? '').trim();
  const cleanReason = String(reason || '').trim();
  if (!id) throw makeError('institutionId is required', 400);
  if (cleanReason.length < 4) throw makeError('Explicit falsification reason is required', 400);

  const existing = db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(id);
  if (!existing) throw makeError(`Institution not found: ${id}`, 404);

  const now = nowIso();
  db.prepare(`
    UPDATE v6_institutions
    SET status = 'falsified',
        falsified_reason = ?,
        updated_at = ?
    WHERE institution_id = ?
  `).run(cleanReason, now, id);

  const updated = db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(id);
  logEvent(db, {
    eventType: 'v6.institution.falsified',
    actor: String(actor || 'operator'),
    payload: { institution_id: id, reason: cleanReason },
  });
  return formatInstitutionRow(updated);
}

export function auditRuleRot(db, { maxFpRate = 0.25, staleDays = 30 } = {}) {
  const activeRules = listInstitutions(db, { status: 'active', limit: 500 });
  const nowMs = Date.now();
  const staleCutoffMs = Math.max(1, Number(staleDays) || 30) * 86400 * 1000;
  const flaggedRules = [];
  const recommendations = [];

  for (const rule of activeRules) {
    const flags = [];
    if (rule.hit_count > 0 && rule.false_positive_rate > maxFpRate) {
      flags.push({
        code: 'high_false_positive_rate',
        severity: 'high',
        detail: `False positive rate ${(rule.false_positive_rate * 100).toFixed(1)}% exceeds ${(maxFpRate * 100).toFixed(0)}% threshold (${rule.false_positive_count}/${rule.hit_count}).`,
      });
    }
    if (rule.hit_count === 0) {
      const ageMs = nowMs - (Date.parse(rule.created_at) || nowMs);
      flags.push({
        code: ageMs >= staleCutoffMs ? 'stale_zero_hits' : 'zero_hits',
        severity: ageMs >= staleCutoffMs ? 'medium' : 'low',
        detail: ageMs >= staleCutoffMs
          ? `Rule has 0 hits over ${Math.floor(ageMs / 86400000)} days; candidate for retirement.`
          : 'Rule has 0 recorded hits since creation; verify trigger pattern is exercised.',
      });
    }
    if (rule.tier === 'L3_prose_rule' && rule.hit_count >= 5 && rule.false_positive_rate <= maxFpRate) {
      recommendations.push({
        institution_id: rule.institution_id,
        action: 'promote_l3_to_l2',
        detail: `Prose rule "${rule.title}" fired ${rule.hit_count} times with low FP; compile into an L2 automated check.`,
      });
    }
    if (flags.length > 0) {
      flaggedRules.push({
        ...rule,
        rot_flags: flags,
      });
    }
  }

  return {
    audited_at: nowIso(),
    total_active: activeRules.length,
    flagged_count: flaggedRules.length,
    healthy_count: activeRules.length - flaggedRules.length,
    max_fp_rate: maxFpRate,
    stale_days: staleDays,
    flagged_rules: flaggedRules,
    recommendations,
  };
}

// ============================================================================
// 3. 1% Escalation Storm Compressor & Attention Leverage
// ============================================================================

function computeEscalationMetrics(db) {
  const agg = db.prepare(`
    SELECT
      COUNT(*) AS total_escalations,
      COUNT(DISTINCT cluster_key || '|' || severity) AS distinct_clusters,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS total_open,
      COUNT(DISTINCT CASE WHEN status = 'open' THEN cluster_key || '|' || severity END) AS distinct_open_clusters,
      SUM(CASE WHEN status = 'decided' THEN 1 ELSE 0 END) AS decided_escalations
    FROM v6_escalations
  `).get();

  const totalEscalations = Number(agg?.total_escalations || 0);
  const distinctClusters = Number(agg?.distinct_clusters || 0);
  const totalOpen = Number(agg?.total_open || 0);
  const distinctOpenClusters = Number(agg?.distinct_open_clusters || 0);
  const decidedEscalations = Number(agg?.decided_escalations || 0);

  const completedTasks = Number(
    db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE state IN ('completed', 'merged')").get()?.c || 0,
  );
  const counterState = getGovState(db, 'human_decision_stats', { decisions: 0 });
  const humanDecisions = Number(counterState?.decisions || 0);

  const compressionRatio = totalEscalations > 0
    ? Number((totalEscalations / Math.max(1, distinctClusters)).toFixed(2))
    : 1;
  const attentionLeverage = Number((completedTasks / Math.max(1, humanDecisions)).toFixed(2));
  const escalationDecisionLeverage = decidedEscalations > 0
    ? Number((decidedEscalations / Math.max(1, humanDecisions)).toFixed(2))
    : 0;

  return {
    total_escalations: totalEscalations,
    distinct_clusters: distinctClusters,
    total_open: totalOpen,
    distinct_open_clusters: distinctOpenClusters,
    decided_escalations: decidedEscalations,
    merged_or_completed_tasks: completedTasks,
    human_decisions: humanDecisions,
    compression_ratio: compressionRatio,
    attention_leverage: attentionLeverage,
    escalation_decision_leverage: escalationDecisionLeverage,
  };
}

function normalizeEscalationInput(item) {
  const title = String(item?.title || '').trim();
  const detail = String(item?.detail || '').trim();
  if (!title) throw makeError('Escalation title is required', 400);
  const severityRaw = String(item?.severity || 'medium').trim().toLowerCase();
  const severity = VALID_SEVERITIES.has(severityRaw) ? severityRaw : 'medium';
  const category = String(item?.category || 'policy').trim().toLowerCase() || 'policy';
  const titleSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'general';
  const clusterKey = String(item?.clusterKey ?? item?.cluster_key ?? `${category}:${titleSlug}`).trim();
  const taintRaw = String(item?.taintSource ?? item?.taint_source ?? 'trusted').trim().toLowerCase();
  const taintSource = ['trusted', 'workspace_untrusted', 'external_untrusted'].includes(taintRaw)
    ? taintRaw
    : 'external_untrusted';

  return {
    escalation_id: String(item?.escalationId ?? item?.escalation_id ?? `esc_${randomBytes(6).toString('hex')}`).trim(),
    cluster_key: clusterKey,
    severity,
    category,
    worker_id: item?.workerId ?? item?.worker_id ?? null,
    chief_id: item?.chiefId ?? item?.chief_id ?? null,
    task_id: item?.taskId ?? item?.task_id ?? null,
    title,
    detail: detail || title,
    taint_source: taintSource,
  };
}

export function ingestEscalation(db, input) {
  const rawItems = Array.isArray(input)
    ? input
    : (Array.isArray(input?.items) ? input.items : [input]);
  if (rawItems.length === 0) throw makeError('At least one escalation item is required', 400);

  const normalized = rawItems.map(normalizeEscalationInput);
  const now = nowIso();
  const touchedClusters = new Set();

  runInImmediateTx(db, () => {
    const stmt = db.prepare(`
      INSERT INTO v6_escalations (
        escalation_id, cluster_key, severity, category, worker_id, chief_id, task_id,
        title, detail, taint_source, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
      ON CONFLICT(escalation_id) DO UPDATE SET
        severity = excluded.severity,
        detail = excluded.detail,
        taint_source = excluded.taint_source
    `);
    for (const item of normalized) {
      stmt.run(
        item.escalation_id,
        item.cluster_key,
        item.severity,
        item.category,
        item.worker_id,
        item.chief_id,
        item.task_id,
        item.title,
        item.detail,
        item.taint_source,
        now,
      );
      touchedClusters.add(item.cluster_key);
    }
    syncRollupEscalationCounts(db, [...touchedClusters]);
  });

  logEvent(db, {
    eventType: 'v6.escalation.ingested',
    actor: 'escalation-compressor',
    payload: { ingested_count: normalized.length, clusters: [...touchedClusters] },
  });

  return {
    ingested_count: normalized.length,
    clusters_touched: [...touchedClusters],
    escalations: normalized.map((n) => ({ ...n, status: 'open', created_at: now })),
    metrics: computeEscalationMetrics(db),
  };
}

export function listEscalationClusters(db, { status = 'open', severity = null, limit = 200 } = {}) {
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  if (severity && VALID_SEVERITIES.has(severity)) {
    clauses.push('severity = ?');
    params.push(severity);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT * FROM v6_escalations
    ${where}
    ORDER BY created_at DESC
    LIMIT 2000
  `).all(...params);

  const grouped = new Map();
  for (const row of rows) {
    const key = status === 'all'
      ? `${row.cluster_key}||${row.severity}||${row.status}`
      : `${row.cluster_key}||${row.severity}`;
    let packet = grouped.get(key);
    if (!packet) {
      packet = {
        packet_id: sha256Hex(key).slice(0, 16),
        cluster_key: row.cluster_key,
        severity: row.severity,
        category: row.category,
        status: row.status,
        count: 0,
        affected_workers: new Set(),
        affected_chiefs: new Set(),
        affected_tasks: new Set(),
        taint_sources: new Set(),
        sample_title: row.title,
        sample_detail: row.detail,
        oldest_at: row.created_at,
        newest_at: row.created_at,
        escalation_ids: [],
        sample_items: [],
      };
      grouped.set(key, packet);
    }
    packet.count += 1;
    if (row.worker_id) packet.affected_workers.add(row.worker_id);
    if (row.chief_id) packet.affected_chiefs.add(row.chief_id);
    if (row.task_id) packet.affected_tasks.add(row.task_id);
    if (row.taint_source) packet.taint_sources.add(row.taint_source);
    if (row.created_at < packet.oldest_at) packet.oldest_at = row.created_at;
    if (row.created_at > packet.newest_at) packet.newest_at = row.created_at;
    packet.escalation_ids.push(row.escalation_id);
    if (packet.sample_items.length < 5) {
      packet.sample_items.push({
        escalation_id: row.escalation_id,
        worker_id: row.worker_id,
        task_id: row.task_id,
        title: row.title,
        detail: row.detail,
        taint_source: row.taint_source,
        created_at: row.created_at,
      });
    }
  }

  const cap = Math.max(1, Math.min(200, Number(limit) || 100));
  const clusters = [...grouped.values()]
    .map((p) => ({
      packet_id: p.packet_id,
      cluster_key: p.cluster_key,
      severity: p.severity,
      category: p.category,
      status: p.status,
      count: p.count,
      affected_workers: [...p.affected_workers],
      affected_chiefs: [...p.affected_chiefs],
      affected_tasks: [...p.affected_tasks],
      taint_sources: [...p.taint_sources],
      has_untrusted_taint: [...p.taint_sources].some((s) => s !== 'trusted'),
      sample_title: p.sample_title,
      sample_detail: p.sample_detail,
      oldest_at: p.oldest_at,
      newest_at: p.newest_at,
      escalation_ids: p.escalation_ids,
      sample_items: p.sample_items,
    }))
    .sort((a, b) => {
      const sr = (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0);
      if (sr !== 0) return sr;
      if (b.count !== a.count) return b.count - a.count;
      return String(b.newest_at).localeCompare(String(a.newest_at));
    })
    .slice(0, cap);

  return {
    generated_at: nowIso(),
    status,
    clusters,
    metrics: computeEscalationMetrics(db),
  };
}

export function decideEscalationCluster(db, {
  clusterKey = null,
  cluster_key = undefined,
  severity = null,
  escalationIds = null,
  escalation_ids = undefined,
  decision = '',
  decidedBy = 'operator',
  decided_by = undefined,
  note = '',
  compileToInstitution = false,
  compile_to_institution = undefined,
} = {}) {
  const cKey = String(cluster_key ?? clusterKey ?? '').trim();
  const ids = Array.isArray(escalation_ids ?? escalationIds) ? (escalation_ids ?? escalationIds) : [];
  const dec = String(decision || '').trim().toLowerCase();
  const actor = String(decided_by ?? decidedBy ?? 'operator').trim() || 'operator';
  const cleanNote = String(note || '').trim();

  if (!VALID_DECISIONS.has(dec)) {
    throw makeError(`Invalid decision "${dec}". Allowed: ${[...VALID_DECISIONS].join(', ')}`, 400);
  }
  if (!cKey && ids.length === 0) {
    throw makeError('cluster_key or escalation_ids is required', 400);
  }

  const now = nowIso();
  let matchedRows = [];
  let resolvedCount = 0;

  runInImmediateTx(db, () => {
    if (ids.length > 0) {
      const ph = ids.map(() => '?').join(', ');
      matchedRows = db.prepare(`SELECT escalation_id, cluster_key, title FROM v6_escalations WHERE status = 'open' AND escalation_id IN (${ph})`).all(...ids);
      if (matchedRows.length > 0) {
        resolvedCount = Number(
          db.prepare(`
            UPDATE v6_escalations
            SET status = 'decided', decision = ?, decided_by = ?, decision_note = ?, decided_at = ?
            WHERE status = 'open' AND escalation_id IN (${ph})
          `).run(dec, actor, cleanNote, now, ...ids)?.changes || 0,
        );
      }
    } else if (severity && VALID_SEVERITIES.has(severity)) {
      matchedRows = db.prepare("SELECT escalation_id, cluster_key, title FROM v6_escalations WHERE status = 'open' AND cluster_key = ? AND severity = ?").all(cKey, severity);
      resolvedCount = Number(
        db.prepare(`
          UPDATE v6_escalations
          SET status = 'decided', decision = ?, decided_by = ?, decision_note = ?, decided_at = ?
          WHERE status = 'open' AND cluster_key = ? AND severity = ?
        `).run(dec, actor, cleanNote, now, cKey, severity)?.changes || 0,
      );
    } else {
      matchedRows = db.prepare("SELECT escalation_id, cluster_key, title FROM v6_escalations WHERE status = 'open' AND cluster_key = ?").all(cKey);
      resolvedCount = Number(
        db.prepare(`
          UPDATE v6_escalations
          SET status = 'decided', decision = ?, decided_by = ?, decision_note = ?, decided_at = ?
          WHERE status = 'open' AND cluster_key = ?
        `).run(dec, actor, cleanNote, now, cKey)?.changes || 0,
      );
    }

    if (resolvedCount > 0) {
      const prev = getGovState(db, 'human_decision_stats', { decisions: 0 });
      setGovState(db, 'human_decision_stats', { decisions: Number(prev?.decisions || 0) + 1 });
      const affectedClusters = [...new Set(matchedRows.map((r) => r.cluster_key))];
      syncRollupEscalationCounts(db, affectedClusters);
    }
  });

  let compiledInstitution = null;
  const shouldCompile = Boolean(compile_to_institution ?? compileToInstitution);
  if (shouldCompile && resolvedCount > 0 && cleanNote.length >= 8) {
    compiledInstitution = compileJudgment(db, {
      title: `Policy from cluster ${cKey || matchedRows[0]?.cluster_key}`,
      trigger_pattern: cKey || matchedRows[0]?.title || 'cluster-rule',
      executable_check: `gate:${dec}:${cKey || 'escalation'}`,
      rationale: cleanNote,
      tier: dec === 'reject' ? 'L1_hard_constraint' : 'L2_automated_check',
      source_decision_id: matchedRows[0]?.escalation_id || null,
      actor,
    });
  }

  logEvent(db, {
    eventType: 'v6.escalation.cluster_decided',
    actor,
    payload: { cluster_key: cKey || null, severity, decision: dec, resolved_count: resolvedCount },
  });

  return {
    ok: true,
    cluster_key: cKey || matchedRows[0]?.cluster_key || null,
    severity: severity || null,
    decision: dec,
    decided_by: actor,
    decision_note: cleanNote,
    resolved_count: resolvedCount,
    escalation_ids: matchedRows.map((r) => r.escalation_id),
    compiled_institution: compiledInstitution,
    metrics: computeEscalationMetrics(db),
  };
}

// ============================================================================
// 4. 3,000-Logical-Agent Hierarchical Fleet & O(clusters) Rollups + 409 Checkout
// ============================================================================

function formatWorkerRow(row) {
  return {
    worker_id: row.worker_id,
    pool_tier: row.pool_tier,
    role: row.role,
    provider: row.provider,
    chief_id: row.chief_id || null,
    cluster_key: row.cluster_key,
    state: row.state,
    current_task_id: row.current_task_id || null,
    claim_version: Number(row.claim_version || 0),
    monthly_budget_usd: Number(row.monthly_budget_usd || 0),
    monthly_spent_usd: Number(row.monthly_spent_usd || 0),
    paused: Boolean(row.paused),
    wakeup_coalesced_count: Number(row.wakeup_coalesced_count || 0),
    last_wakeup_at: row.last_wakeup_at || null,
    last_heartbeat_at: row.last_heartbeat_at,
    meta: safeJsonParse(row.meta_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function syncRollupEscalationCounts(db, clusterKeys = []) {
  if (!Array.isArray(clusterKeys) || clusterKeys.length === 0) return;
  const now = nowIso();
  const countStmt = db.prepare("SELECT COUNT(*) AS c FROM v6_escalations WHERE status = 'open' AND cluster_key = ?");
  const updStmt = db.prepare('UPDATE v6_fleet_rollups SET open_escalations = ?, updated_at = ? WHERE cluster_key = ?');
  for (const ck of clusterKeys) {
    const cnt = Number(countStmt.get(ck)?.c || 0);
    updStmt.run(cnt, now, ck);
  }
}

export function recomputeFleetRollups(db, { clusterKeys = null } = {}) {
  const now = nowIso();
  const escCounts = new Map();
  for (const r of db.prepare("SELECT cluster_key, COUNT(*) AS cnt FROM v6_escalations WHERE status = 'open' GROUP BY cluster_key").all()) {
    escCounts.set(r.cluster_key, Number(r.cnt || 0));
  }

  const upsertStmt = db.prepare(`
    INSERT INTO v6_fleet_rollups (
      cluster_key, total_workers, active_workers, idle_workers, paused_workers, error_workers,
      total_spent_usd, total_budget_usd, open_escalations, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cluster_key) DO UPDATE SET
      total_workers = excluded.total_workers,
      active_workers = excluded.active_workers,
      idle_workers = excluded.idle_workers,
      paused_workers = excluded.paused_workers,
      error_workers = excluded.error_workers,
      total_spent_usd = excluded.total_spent_usd,
      total_budget_usd = excluded.total_budget_usd,
      open_escalations = excluded.open_escalations,
      updated_at = excluded.updated_at
  `);

  const targetKeys = Array.isArray(clusterKeys) && clusterKeys.length > 0
    ? [...new Set(clusterKeys.map((k) => String(k || 'default').trim() || 'default'))]
    : null;

  let rows;
  if (targetKeys) {
    const ph = targetKeys.map(() => '?').join(', ');
    rows = db.prepare(`
      SELECT
        cluster_key,
        COUNT(*) AS total_workers,
        SUM(CASE WHEN paused = 0 AND state IN ('active', 'running') THEN 1 ELSE 0 END) AS active_workers,
        SUM(CASE WHEN paused = 0 AND state = 'idle' THEN 1 ELSE 0 END) AS idle_workers,
        SUM(CASE WHEN paused = 1 OR state = 'paused' THEN 1 ELSE 0 END) AS paused_workers,
        SUM(CASE WHEN paused = 0 AND state = 'error' THEN 1 ELSE 0 END) AS error_workers,
        COALESCE(SUM(monthly_spent_usd), 0.0) AS total_spent_usd,
        COALESCE(SUM(monthly_budget_usd), 0.0) AS total_budget_usd
      FROM v6_logical_fleet
      WHERE cluster_key IN (${ph})
      GROUP BY cluster_key
    `).all(...targetKeys);
  } else {
    rows = db.prepare(`
      SELECT
        cluster_key,
        COUNT(*) AS total_workers,
        SUM(CASE WHEN paused = 0 AND state IN ('active', 'running') THEN 1 ELSE 0 END) AS active_workers,
        SUM(CASE WHEN paused = 0 AND state = 'idle' THEN 1 ELSE 0 END) AS idle_workers,
        SUM(CASE WHEN paused = 1 OR state = 'paused' THEN 1 ELSE 0 END) AS paused_workers,
        SUM(CASE WHEN paused = 0 AND state = 'error' THEN 1 ELSE 0 END) AS error_workers,
        COALESCE(SUM(monthly_spent_usd), 0.0) AS total_spent_usd,
        COALESCE(SUM(monthly_budget_usd), 0.0) AS total_budget_usd
      FROM v6_logical_fleet
      GROUP BY cluster_key
    `).all();
  }

  const seenKeys = new Set();
  for (const r of rows) {
    seenKeys.add(r.cluster_key);
    upsertStmt.run(
      r.cluster_key,
      Number(r.total_workers || 0),
      Number(r.active_workers || 0),
      Number(r.idle_workers || 0),
      Number(r.paused_workers || 0),
      Number(r.error_workers || 0),
      Number(Number(r.total_spent_usd || 0).toFixed(4)),
      Number(Number(r.total_budget_usd || 0).toFixed(4)),
      escCounts.get(r.cluster_key) || 0,
      now,
    );
  }

  if (targetKeys) {
    const delStmt = db.prepare('DELETE FROM v6_fleet_rollups WHERE cluster_key = ?');
    for (const k of targetKeys) {
      if (!seenKeys.has(k)) delStmt.run(k);
    }
  } else if (seenKeys.size === 0) {
    db.exec('DELETE FROM v6_fleet_rollups;');
  } else {
    const ph = [...seenKeys].map(() => '?').join(', ');
    db.prepare(`DELETE FROM v6_fleet_rollups WHERE cluster_key NOT IN (${ph})`).run(...seenKeys);
  }

  return db.prepare('SELECT * FROM v6_fleet_rollups ORDER BY total_workers DESC, cluster_key ASC').all();
}

export function upsertLogicalWorker(db, input = {}) {
  const workerId = String(input.workerId ?? input.worker_id ?? '').trim();
  if (!workerId) throw makeError('worker_id is required', 400);

  const poolTierRaw = String(input.poolTier ?? input.pool_tier ?? 'tier_b_logical').trim();
  const poolTier = VALID_POOL_TIERS.has(poolTierRaw) ? poolTierRaw : 'tier_b_logical';
  const role = String(input.role || 'specialist').trim();
  const provider = String(input.provider || 'codex').trim();
  const chiefId = input.chiefId ?? input.chief_id ?? null;
  const clusterKey = String(input.clusterKey ?? input.cluster_key ?? 'default').trim() || 'default';
  const budgetUsd = Math.max(0, Number(input.monthlyBudgetUsd ?? input.monthly_budget_usd ?? 25.0));
  const spentUsd = Math.max(0, Number(input.monthlySpentUsd ?? input.monthly_spent_usd ?? 0.0));
  const overBudget = budgetUsd > 0 && spentUsd >= budgetUsd;
  const paused = (input.paused || overBudget) ? 1 : 0;
  const rawState = String(input.state || 'idle').trim().toLowerCase();
  const state = paused ? 'paused' : (VALID_WORKER_STATES.has(rawState) ? rawState : 'idle');
  const currentTaskId = input.currentTaskId ?? input.current_task_id ?? null;
  const meta = input.meta && typeof input.meta === 'object' ? input.meta : {};
  const now = nowIso();

  let prevCluster = null;
  runInImmediateTx(db, () => {
    const existing = db.prepare('SELECT worker_id, pool_tier, cluster_key FROM v6_logical_fleet WHERE worker_id = ?').get(workerId);
    prevCluster = existing?.cluster_key || null;

    if (poolTier === 'tier_a_physical' && (!existing || existing.pool_tier !== 'tier_a_physical')) {
      const cap = getTierAWorktreeCap();
      const curTierA = Number(db.prepare("SELECT COUNT(*) AS c FROM v6_logical_fleet WHERE pool_tier = 'tier_a_physical'").get()?.c || 0);
      if (curTierA >= cap) {
        throw makeError(
          `Tier-A physical worktree pool cap reached (${curTierA}/${cap}). Route additional workers to tier_b_logical.`,
          409,
          { code: 'TIER_A_WORKTREE_CAP_EXCEEDED', cap, current: curTierA },
        );
      }
    }

    if (!existing) {
      const total = Number(db.prepare('SELECT COUNT(*) AS c FROM v6_logical_fleet').get()?.c || 0);
      if (total >= MAX_LOGICAL_FLEET_SIZE) {
        throw makeError(
          `Logical fleet cap reached (${total}/${MAX_LOGICAL_FLEET_SIZE}).`,
          409,
          { code: 'LOGICAL_FLEET_CAP_EXCEEDED', cap: MAX_LOGICAL_FLEET_SIZE },
        );
      }
    }

    db.prepare(`
      INSERT INTO v6_logical_fleet (
        worker_id, pool_tier, role, provider, chief_id, cluster_key, state,
        current_task_id, claim_version, monthly_budget_usd, monthly_spent_usd,
        paused, wakeup_coalesced_count, last_wakeup_at, last_heartbeat_at,
        meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET
        pool_tier = excluded.pool_tier,
        role = excluded.role,
        provider = excluded.provider,
        chief_id = excluded.chief_id,
        cluster_key = excluded.cluster_key,
        state = excluded.state,
        current_task_id = excluded.current_task_id,
        monthly_budget_usd = excluded.monthly_budget_usd,
        monthly_spent_usd = excluded.monthly_spent_usd,
        paused = excluded.paused,
        last_heartbeat_at = excluded.last_heartbeat_at,
        meta_json = excluded.meta_json,
        updated_at = excluded.updated_at
    `).run(
      workerId, poolTier, role, provider, chiefId, clusterKey, state,
      currentTaskId, budgetUsd, spentUsd, paused, now, JSON.stringify(meta), now, now,
    );

    const touched = prevCluster && prevCluster !== clusterKey ? [prevCluster, clusterKey] : [clusterKey];
    recomputeFleetRollups(db, { clusterKeys: touched });
  });

  const saved = db.prepare('SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(workerId);
  return formatWorkerRow(saved);
}

export function heartbeatLogicalWorkersBatch(db, items = []) {
  const list = Array.isArray(items) ? items : (Array.isArray(items?.workers) ? items.workers : []);
  if (list.length === 0) {
    return {
      processed: 0,
      inserted: 0,
      updated: 0,
      coalesced_wakeups: 0,
      auto_paused_budget: 0,
      clusters_refreshed: 0,
      duration_ms: 0,
    };
  }

  const startedAt = performance.now();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const tierACap = getTierAWorktreeCap();

  let inserted = 0;
  let updated = 0;
  let coalescedWakeups = 0;
  let autoPausedBudget = 0;
  const touchedClusters = new Set();

  runInImmediateTx(db, () => {
    let curTotal = Number(db.prepare('SELECT COUNT(*) AS c FROM v6_logical_fleet').get()?.c || 0);
    let curTierA = Number(db.prepare("SELECT COUNT(*) AS c FROM v6_logical_fleet WHERE pool_tier = 'tier_a_physical'").get()?.c || 0);

    const selectStmt = db.prepare(`
      SELECT worker_id, pool_tier, cluster_key, monthly_budget_usd, monthly_spent_usd,
             paused, wakeup_coalesced_count, last_wakeup_at, state, role, provider, chief_id, current_task_id, meta_json
      FROM v6_logical_fleet
      WHERE worker_id = ?
    `);
    const insertStmt = db.prepare(`
      INSERT INTO v6_logical_fleet (
        worker_id, pool_tier, role, provider, chief_id, cluster_key, state,
        current_task_id, claim_version, monthly_budget_usd, monthly_spent_usd,
        paused, wakeup_coalesced_count, last_wakeup_at, last_heartbeat_at,
        meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateStmt = db.prepare(`
      UPDATE v6_logical_fleet
      SET pool_tier = ?,
          role = ?,
          provider = ?,
          chief_id = ?,
          cluster_key = ?,
          state = ?,
          current_task_id = ?,
          monthly_budget_usd = ?,
          monthly_spent_usd = ?,
          paused = ?,
          wakeup_coalesced_count = ?,
          last_wakeup_at = ?,
          last_heartbeat_at = ?,
          meta_json = ?,
          updated_at = ?
      WHERE worker_id = ?
    `);

    for (const raw of list) {
      const workerId = String(raw?.worker_id ?? raw?.workerId ?? '').trim();
      if (!workerId) continue;

      const existing = selectStmt.get(workerId);
      const reqTierRaw = String(raw?.pool_tier ?? raw?.poolTier ?? existing?.pool_tier ?? 'tier_b_logical').trim();
      const poolTier = VALID_POOL_TIERS.has(reqTierRaw) ? reqTierRaw : 'tier_b_logical';
      const clusterKey = String(raw?.cluster_key ?? raw?.clusterKey ?? existing?.cluster_key ?? 'default').trim() || 'default';
      const role = String(raw?.role ?? existing?.role ?? 'specialist').trim();
      const provider = String(raw?.provider ?? existing?.provider ?? 'codex').trim();
      const chiefId = raw?.chief_id ?? raw?.chiefId ?? existing?.chief_id ?? null;
      const currentTaskId = raw?.current_task_id !== undefined
        ? raw.current_task_id
        : (raw?.currentTaskId !== undefined ? raw.currentTaskId : (existing?.current_task_id ?? null));

      const budgetUsd = Math.max(
        0,
        Number(raw?.monthly_budget_usd ?? raw?.monthlyBudgetUsd ?? existing?.monthly_budget_usd ?? 25.0),
      );
      const spentBase = raw?.monthly_spent_usd !== undefined || raw?.monthlySpentUsd !== undefined
        ? Number(raw.monthly_spent_usd ?? raw.monthlySpentUsd)
        : Number(existing?.monthly_spent_usd || 0) + Number(raw?.spent_delta_usd ?? raw?.spentDeltaUsd ?? 0);
      const spentUsd = Math.max(0, Number(spentBase.toFixed(4)));

      const hitBudgetCap = budgetUsd > 0 && spentUsd >= budgetUsd;
      let paused = raw?.paused !== undefined ? (raw.paused ? 1 : 0) : Number(existing?.paused || 0);
      if (hitBudgetCap) {
        if (!paused) autoPausedBudget += 1;
        paused = 1;
      }

      const reqState = String(raw?.state ?? existing?.state ?? 'idle').trim().toLowerCase();
      const state = paused ? 'paused' : (VALID_WORKER_STATES.has(reqState) ? reqState : 'idle');

      let coalescedCount = Number(existing?.wakeup_coalesced_count || 0);
      let lastWakeupAt = existing?.last_wakeup_at || null;
      if (raw?.wakeup) {
        const lastWakeMs = lastWakeupAt ? Date.parse(lastWakeupAt) : NaN;
        if (Number.isFinite(lastWakeMs) && (nowMs - lastWakeMs) < WAKEUP_COALESCE_WINDOW_MS) {
          coalescedCount += 1;
          coalescedWakeups += 1;
        } else {
          lastWakeupAt = now;
        }
      }

      const metaJson = raw?.meta && typeof raw.meta === 'object'
        ? JSON.stringify(raw.meta)
        : (existing?.meta_json || '{}');

      if (!existing) {
        if (curTotal >= MAX_LOGICAL_FLEET_SIZE) {
          throw makeError(`Logical fleet cap reached (${curTotal}/${MAX_LOGICAL_FLEET_SIZE})`, 409, { code: 'LOGICAL_FLEET_CAP_EXCEEDED' });
        }
        if (poolTier === 'tier_a_physical') {
          if (curTierA >= tierACap) {
            throw makeError(`Tier-A physical cap reached (${curTierA}/${tierACap})`, 409, { code: 'TIER_A_WORKTREE_CAP_EXCEEDED' });
          }
          curTierA += 1;
        }
        insertStmt.run(
          workerId, poolTier, role, provider, chiefId, clusterKey, state,
          currentTaskId, budgetUsd, spentUsd, paused, coalescedCount, lastWakeupAt,
          now, metaJson, now, now,
        );
        curTotal += 1;
        inserted += 1;
      } else {
        if (poolTier === 'tier_a_physical' && existing.pool_tier !== 'tier_a_physical') {
          if (curTierA >= tierACap) {
            throw makeError(`Tier-A physical cap reached (${curTierA}/${tierACap})`, 409, { code: 'TIER_A_WORKTREE_CAP_EXCEEDED' });
          }
          curTierA += 1;
        } else if (poolTier !== 'tier_a_physical' && existing.pool_tier === 'tier_a_physical') {
          curTierA = Math.max(0, curTierA - 1);
        }
        if (existing.cluster_key && existing.cluster_key !== clusterKey) {
          touchedClusters.add(existing.cluster_key);
        }
        updateStmt.run(
          poolTier, role, provider, chiefId, clusterKey, state,
          currentTaskId, budgetUsd, spentUsd, paused, coalescedCount, lastWakeupAt,
          now, metaJson, now, workerId,
        );
        updated += 1;
      }

      touchedClusters.add(clusterKey);
    }

    if (touchedClusters.size > 0) {
      recomputeFleetRollups(db, { clusterKeys: [...touchedClusters] });
    }
  });

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  return {
    processed: inserted + updated,
    inserted,
    updated,
    coalesced_wakeups: coalescedWakeups,
    auto_paused_budget: autoPausedBudget,
    clusters_refreshed: touchedClusters.size,
    duration_ms: durationMs,
  };
}

export function checkoutLogicalTaskAtomic(db, {
  workerId,
  worker_id = undefined,
  taskId,
  task_id = undefined,
  expectedClaimVersion,
  expected_claim_version = undefined,
} = {}) {
  const wId = String(worker_id ?? workerId ?? '').trim();
  const tId = String(task_id ?? taskId ?? '').trim();
  const expVer = Number(expected_claim_version ?? expectedClaimVersion);

  if (!wId) throw makeError('worker_id is required', 400);
  if (!tId) throw makeError('task_id is required', 400);
  if (!Number.isInteger(expVer) || expVer < 0) {
    throw makeError('expected_claim_version must be a non-negative integer', 400);
  }

  const globalPause = getGovState(db, 'global_pause', { paused: false });
  if (globalPause?.paused) {
    throw makeError('Global fleet pause is active; checkout rejected.', 409, { code: 'GLOBAL_FLEET_PAUSED' });
  }

  const existing = db.prepare('SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
  if (!existing) throw makeError(`Logical worker not found: ${wId}`, 404);
  if (existing.paused || (existing.monthly_budget_usd > 0 && existing.monthly_spent_usd >= existing.monthly_budget_usd)) {
    throw makeError(`Worker "${wId}" is paused or has exhausted monthly budget.`, 409, { code: 'WORKER_PAUSED_OR_OVER_BUDGET' });
  }

  const now = nowIso();
  const res = db.prepare(`
    UPDATE v6_logical_fleet
    SET current_task_id = ?,
        state = 'active',
        claim_version = claim_version + 1,
        last_heartbeat_at = ?,
        updated_at = ?
    WHERE worker_id = ?
      AND claim_version = ?
      AND paused = 0
      AND (monthly_budget_usd <= 0 OR monthly_spent_usd < monthly_budget_usd)
  `).run(tId, now, now, wId, expVer);

  if (Number(res?.changes || 0) !== 1) {
    const latest = db.prepare('SELECT claim_version, current_task_id, paused FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
    throw makeError(
      `Atomic checkout conflict on worker "${wId}": expected claim_version ${expVer}, current is ${latest?.claim_version}.`,
      409,
      {
        code: 'CHECKOUT_CONFLICT',
        worker_id: wId,
        expected_claim_version: expVer,
        current_claim_version: Number(latest?.claim_version ?? -1),
        current_task_id: latest?.current_task_id || null,
      },
    );
  }

  recomputeFleetRollups(db, { clusterKeys: [existing.cluster_key] });
  logEvent(db, {
    taskId: tId,
    eventType: 'v6.fleet.checkout',
    actor: wId,
    payload: { worker_id: wId, task_id: tId, claim_version: expVer + 1 },
  });

  return {
    ok: true,
    worker_id: wId,
    task_id: tId,
    previous_claim_version: expVer,
    claim_version: expVer + 1,
    state: 'active',
    checked_out_at: now,
  };
}

export function pauseLogicalWorker(db, {
  workerId,
  worker_id = undefined,
  paused = true,
  reason = '',
} = {}) {
  const wId = String(worker_id ?? workerId ?? '').trim();
  if (!wId) throw makeError('worker_id is required', 400);

  const existing = db.prepare('SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
  if (!existing) throw makeError(`Logical worker not found: ${wId}`, 404);

  const nextPaused = paused ? 1 : 0;
  const nextState = nextPaused ? 'paused' : 'idle';
  const meta = safeJsonParse(existing.meta_json, {});
  meta.pause_reason = String(reason || (nextPaused ? 'Paused by operator' : 'Resumed by operator'));
  const now = nowIso();

  db.prepare(`
    UPDATE v6_logical_fleet
    SET paused = ?,
        state = ?,
        meta_json = ?,
        updated_at = ?
    WHERE worker_id = ?
  `).run(nextPaused, nextState, JSON.stringify(meta), now, wId);

  recomputeFleetRollups(db, { clusterKeys: [existing.cluster_key] });
  const updated = db.prepare('SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
  return formatWorkerRow(updated);
}

export function getFleetOverview(db) {
  const startedAt = performance.now();
  const clusters = db.prepare('SELECT * FROM v6_fleet_rollups ORDER BY total_workers DESC, cluster_key ASC').all();
  const tierACount = Number(
    db.prepare("SELECT COUNT(*) AS c FROM v6_logical_fleet WHERE pool_tier = 'tier_a_physical'").get()?.c || 0,
  );
  const queryMs = Number((performance.now() - startedAt).toFixed(3));

  let totalWorkers = 0;
  let activeWorkers = 0;
  let idleWorkers = 0;
  let pausedWorkers = 0;
  let errorWorkers = 0;
  let totalSpentUsd = 0;
  let totalBudgetUsd = 0;
  let openEscalations = 0;

  for (const c of clusters) {
    totalWorkers += Number(c.total_workers || 0);
    activeWorkers += Number(c.active_workers || 0);
    idleWorkers += Number(c.idle_workers || 0);
    pausedWorkers += Number(c.paused_workers || 0);
    errorWorkers += Number(c.error_workers || 0);
    totalSpentUsd += Number(c.total_spent_usd || 0);
    totalBudgetUsd += Number(c.total_budget_usd || 0);
    openEscalations += Number(c.open_escalations || 0);
  }

  const rationalIdleRatio = totalWorkers > 0 ? Number((idleWorkers / totalWorkers).toFixed(4)) : 0;
  const budgetUtilPct = totalBudgetUsd > 0 ? Number(((totalSpentUsd / totalBudgetUsd) * 100).toFixed(2)) : 0;

  return {
    generated_at: nowIso(),
    query_ms: queryMs,
    complexity: 'O(clusters)',
    total_workers: totalWorkers,
    active_workers: activeWorkers,
    idle_workers: idleWorkers,
    paused_workers: pausedWorkers,
    error_workers: errorWorkers,
    rational_idle_ratio: rationalIdleRatio,
    rational_idle_pct: Number((rationalIdleRatio * 100).toFixed(1)),
    tier_a_physical_count: tierACount,
    tier_a_worktree_cap: getTierAWorktreeCap(),
    tier_b_logical_count: Math.max(0, totalWorkers - tierACount),
    max_logical_fleet_size: MAX_LOGICAL_FLEET_SIZE,
    total_spent_usd: Number(totalSpentUsd.toFixed(4)),
    total_budget_usd: Number(totalBudgetUsd.toFixed(4)),
    budget_utilization_pct: budgetUtilPct,
    open_escalations: openEscalations,
    cluster_count: clusters.length,
    governance_tier: evaluateGovernanceTier({ agentCount: Math.max(1, totalWorkers) }),
    clusters: clusters.map((c) => ({
      cluster_key: c.cluster_key,
      total_workers: Number(c.total_workers || 0),
      active_workers: Number(c.active_workers || 0),
      idle_workers: Number(c.idle_workers || 0),
      paused_workers: Number(c.paused_workers || 0),
      error_workers: Number(c.error_workers || 0),
      rational_idle_ratio: Number(c.total_workers || 0) > 0
        ? Number((Number(c.idle_workers || 0) / Number(c.total_workers || 1)).toFixed(4))
        : 0,
      total_spent_usd: Number(c.total_spent_usd || 0),
      total_budget_usd: Number(c.total_budget_usd || 0),
      open_escalations: Number(c.open_escalations || 0),
      updated_at: c.updated_at,
    })),
  };
}

export function listLogicalWorkers(db, {
  clusterKey = null,
  poolTier = null,
  state = null,
  chiefId = null,
  limit = 100,
  offset = 0,
} = {}) {
  const clauses = [];
  const params = [];
  if (clusterKey) {
    clauses.push('cluster_key = ?');
    params.push(clusterKey);
  }
  if (poolTier) {
    clauses.push('pool_tier = ?');
    params.push(poolTier);
  }
  if (state) {
    clauses.push('state = ?');
    params.push(state);
  }
  if (chiefId) {
    clauses.push('chief_id = ?');
    params.push(chiefId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cap = Math.max(1, Math.min(500, Number(limit) || 100));
  const skip = Math.max(0, Number(offset) || 0);
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM v6_logical_fleet ${where}`).get(...params)?.c || 0);
  const rows = db.prepare(`
    SELECT * FROM v6_logical_fleet
    ${where}
    ORDER BY
      CASE pool_tier WHEN 'tier_a_physical' THEN 0 ELSE 1 END ASC,
      CASE role WHEN 'chief' THEN 0 ELSE 1 END ASC,
      updated_at DESC
    LIMIT ? OFFSET ?
  `).all(...params, cap, skip);

  return {
    total,
    limit: cap,
    offset: skip,
    workers: rows.map(formatWorkerRow),
  };
}

// ============================================================================
// 5. Blind-Room Isolation, 4-Tier Truth Ladder, Review Breaker & Best-of-N Arena
// ============================================================================

function formatArenaRow(row, { revealBlind = false } = {}) {
  const rawCandidates = safeJsonParse(row.candidates_json, []);
  const verifications = safeJsonParse(row.verifications_json, []);
  const reviewRounds = safeJsonParse(row.review_rounds_json, []);
  const taintWarnings = safeJsonParse(row.taint_warnings_json, []);
  const isBlindPhase = (row.status === 'collecting' || row.status === 'open') && !revealBlind;

  const candidates = rawCandidates.map((c) => {
    if (isBlindPhase) {
      return {
        candidate_id: c.candidate_id,
        blind_token: c.blind_token,
        masked: true,
        submitted_at: c.submitted_at,
      };
    }
    return c;
  });

  const lastRound = reviewRounds[reviewRounds.length - 1] || null;
  return {
    arena_id: row.arena_id,
    title: row.title,
    spec_summary: row.spec_summary,
    context_policy: row.context_policy,
    risk_level: row.risk_level,
    max_review_rounds: Number(row.max_review_rounds || 2),
    current_round: Number(row.current_round || 0),
    status: row.status,
    blind_masked: isBlindPhase,
    candidates,
    candidate_count: rawCandidates.length,
    verifications,
    review_rounds: reviewRounds,
    breaker_status: lastRound?.breaker_status || 'open',
    winner_candidate_id: row.winner_candidate_id || null,
    falsified_reason: row.falsified_reason || null,
    taint_warnings: taintWarnings,
    budget_cap_usd: Number(row.budget_cap_usd || 0),
    spent_usd: Number(row.spent_usd || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createArenaRun(db, input = {}) {
  const title = String(input.title || '').trim();
  const specSummary = String(input.specSummary ?? input.spec_summary ?? '').trim();
  if (!title) throw makeError('Arena title is required', 400);
  if (!specSummary) throw makeError('spec_summary is required', 400);

  const arenaId = String(input.arenaId ?? input.arena_id ?? `arena_${randomBytes(6).toString('hex')}`).trim();
  const contextPolicy = String(input.contextPolicy ?? input.context_policy ?? 'blind_isolated').trim();
  const riskLevel = normalizeRiskLevel(input.riskLevel ?? input.risk_level ?? 'medium');
  const maxReviewRounds = Math.max(1, Math.min(5, Math.round(Number(input.maxReviewRounds ?? input.max_review_rounds ?? 2) || 2)));
  const budgetCapUsd = Math.max(0, Number(input.budgetCapUsd ?? input.budget_cap_usd ?? 5.0));
  const now = nowIso();

  db.prepare(`
    INSERT INTO v6_arena_runs (
      arena_id, title, spec_summary, context_policy, risk_level,
      max_review_rounds, current_round, status, candidates_json, verifications_json,
      review_rounds_json, winner_candidate_id, falsified_reason, taint_warnings_json,
      budget_cap_usd, spent_usd, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, 'collecting', '[]', '[]', '[]', NULL, NULL, '[]', ?, 0.0, ?, ?)
  `).run(arenaId, title, specSummary, contextPolicy, riskLevel, maxReviewRounds, budgetCapUsd, now, now);

  const row = db.prepare('SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(arenaId);
  logEvent(db, {
    eventType: 'v6.arena.created',
    actor: String(input.actor || 'operator'),
    payload: { arena_id: arenaId, context_policy: contextPolicy, max_review_rounds: maxReviewRounds },
  });
  return formatArenaRow(row);
}

export function submitBlindCandidate(db, input = {}) {
  const arenaId = String(input.arenaId ?? input.arena_id ?? '').trim();
  if (!arenaId) throw makeError('arena_id is required', 400);

  const row = db.prepare('SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(arenaId);
  if (!row) throw makeError(`Arena run not found: ${arenaId}`, 404);
  if (row.status === 'falsified' || row.status === 'finalized') {
    throw makeError(`Arena "${arenaId}" is in terminal status "${row.status}" and no longer accepts candidates.`, 409);
  }

  const summary = String(input.summary || '').trim();
  if (!summary) throw makeError('Candidate summary is required', 400);

  const costUsd = Math.max(0, Number(input.costUsd ?? input.cost_usd ?? 0));
  const nextSpent = Number((Number(row.spent_usd || 0) + costUsd).toFixed(4));
  if (Number(row.budget_cap_usd || 0) > 0 && nextSpent > Number(row.budget_cap_usd)) {
    throw makeError(
      `Arena budget cap exceeded ($${nextSpent} > $${row.budget_cap_usd}).`,
      409,
      { code: 'ARENA_BUDGET_EXCEEDED', spent_usd: nextSpent, budget_cap_usd: Number(row.budget_cap_usd) },
    );
  }

  const candidateId = String(input.candidateId ?? input.candidate_id ?? `cand_${randomBytes(5).toString('hex')}`).trim();
  const agentId = String(input.agentId ?? input.agent_id ?? 'agent').trim();
  const model = String(input.model || agentId).trim();
  const modelFamily = String(input.modelFamily ?? input.model_family ?? detectModelFamily(model)).trim().toLowerCase();
  const patchRef = String(input.patchRef ?? input.patch_ref ?? '').trim();
  const blindToken = `bld_${randomBytes(12).toString('hex')}`;

  const rawPremiseHashes = Array.isArray(input.premiseHashes ?? input.premise_hashes)
    ? (input.premiseHashes ?? input.premise_hashes).map((h) => String(h).trim()).filter(Boolean)
    : [];
  const rawPremises = Array.isArray(input.premises)
    ? input.premises.map((p) => sha256Hex(String(p).trim().toLowerCase()).slice(0, 16))
    : [];
  const premiseHashes = [...new Set([...rawPremiseHashes, ...rawPremises])];

  const candidates = safeJsonParse(row.candidates_json, []);
  const taintWarnings = safeJsonParse(row.taint_warnings_json, []);

  // Detect Shared-Premise Taint across supposedly blind independent candidates
  for (const ph of premiseHashes) {
    const overlapping = candidates
      .filter((c) => Array.isArray(c.premise_hashes) && c.premise_hashes.includes(ph))
      .map((c) => c.candidate_id);
    if (overlapping.length > 0) {
      taintWarnings.push({
        code: 'correlated_premise_risk',
        severity: 'warn',
        premise_hash: ph,
        candidate_ids: [...overlapping, candidateId],
        detail: 'Multiple blind candidates cite an identical premise hash; correlated errors may masquerade as independent agreement.',
        detected_at: nowIso(),
      });
    }
  }

  const summaryTaint = tagDataTaint({ content: summary, sourceKind: 'workspace_untrusted' });
  if (summaryTaint.injection_detected) {
    taintWarnings.push({
      code: 'candidate_taint_findings',
      severity: 'high',
      candidate_id: candidateId,
      findings: summaryTaint.findings,
      detected_at: nowIso(),
    });
  }

  const now = nowIso();
  candidates.push({
    candidate_id: candidateId,
    blind_token: blindToken,
    agent_id: agentId,
    model,
    model_family: modelFamily,
    summary,
    patch_ref: patchRef || null,
    premise_hashes: premiseHashes,
    cost_usd: costUsd,
    submitted_at: now,
  });

  db.prepare(`
    UPDATE v6_arena_runs
    SET status = 'collecting',
        candidates_json = ?,
        taint_warnings_json = ?,
        spent_usd = ?,
        updated_at = ?
    WHERE arena_id = ?
  `).run(JSON.stringify(candidates), JSON.stringify(taintWarnings), nextSpent, now, arenaId);

  return {
    arena_id: arenaId,
    candidate_id: candidateId,
    blind_token: blindToken,
    status: 'collecting',
    peer_submissions_masked: true,
    peer_count: candidates.length - 1,
    total_candidates: candidates.length,
    spent_usd: nextSpent,
    taint_warnings: taintWarnings,
  };
}

export function verifyTruthLadder(db, { arenaId, arena_id = undefined, verifications = [] } = {}) {
  const id = String(arena_id ?? arenaId ?? '').trim();
  if (!id) throw makeError('arena_id is required', 400);

  const row = db.prepare('SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(id);
  if (!row) throw makeError(`Arena run not found: ${id}`, 404);

  const candidates = safeJsonParse(row.candidates_json, []);
  const candidateMap = new Map(candidates.map((c) => [c.candidate_id, c]));
  const taintWarnings = safeJsonParse(row.taint_warnings_json, []);
  const incoming = Array.isArray(verifications) ? verifications : [];
  const accepted = [];
  const rejected = [];
  const now = nowIso();

  for (const v of incoming) {
    const cid = String(v?.candidate_id ?? v?.candidateId ?? '').trim();
    const tier = String(v?.tier || '').trim();
    const cand = candidateMap.get(cid);
    if (!cand) {
      rejected.push({ ...v, rejected: true, rejection_reason: 'unknown_candidate' });
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(TRUTH_LADDER_WEIGHTS, tier)) {
      rejected.push({ ...v, rejected: true, rejection_reason: 'invalid_truth_tier' });
      continue;
    }

    const judgeModel = String(v?.judge_model ?? v?.judgeModel ?? '').trim();
    const judgeFamily = String(v?.judge_family ?? v?.judgeFamily ?? detectModelFamily(judgeModel)).trim().toLowerCase();

    // arXiv:2604.06996: reject same-family self-judging at T2_cross_family_blind
    if (tier === 'T2_cross_family_blind') {
      if (!judgeFamily || judgeFamily === 'unknown' || judgeFamily === cand.model_family) {
        const rej = {
          candidate_id: cid,
          tier,
          judge_model: judgeModel || null,
          judge_family: judgeFamily || 'unknown',
          candidate_family: cand.model_family,
          rejected: true,
          rejection_reason: 'same_family_self_judging_rejected',
          effective_weight: 0,
          verified_at: now,
        };
        rejected.push(rej);
        taintWarnings.push({
          code: 'same_family_judge_rejected',
          severity: 'warn',
          candidate_id: cid,
          candidate_family: cand.model_family,
          judge_family: judgeFamily || 'unknown',
          detail: 'Rejected T2 cross-family blind evaluation from the same model family (arXiv:2604.06996).',
          detected_at: now,
        });
        continue;
      }
    }

    const weight = TRUTH_LADDER_WEIGHTS[tier];
    const passed = Boolean(v?.passed);
    const rawScore = v?.score !== undefined ? Math.max(0, Math.min(1, Number(v.score) || 0)) : (passed ? 1 : 0);
    const weightedPoints = passed ? Number((weight * rawScore).toFixed(2)) : 0;

    accepted.push({
      verification_id: `ver_${randomBytes(5).toString('hex')}`,
      candidate_id: cid,
      tier,
      weight,
      passed,
      score: rawScore,
      weighted_points: weightedPoints,
      judge_model: judgeModel || null,
      judge_family: judgeFamily || null,
      evidence_ref: v?.evidence_ref ?? v?.evidenceRef ?? null,
      detail: String(v?.detail || '').trim(),
      verified_at: now,
    });
  }

  const allVerifications = [...safeJsonParse(row.verifications_json, []), ...accepted];
  const scoreMap = new Map();
  for (const c of candidates) {
    scoreMap.set(c.candidate_id, {
      candidate_id: c.candidate_id,
      blind_token: c.blind_token,
      agent_id: c.agent_id,
      model: c.model,
      model_family: c.model_family,
      total_points: 0,
      t0_passed: false,
      t0_failed: false,
      highest_passed_tier: null,
      highest_tier_rank: 0,
      verification_count: 0,
    });
  }

  for (const v of allVerifications) {
    if (v.kind === 'falsification') continue;
    const entry = scoreMap.get(v.candidate_id);
    if (!entry) continue;
    entry.verification_count += 1;
    entry.total_points = Number((entry.total_points + Number(v.weighted_points || 0)).toFixed(2));
    if (v.tier === 'T0_deterministic') {
      if (v.passed) entry.t0_passed = true;
      else entry.t0_failed = true;
    }
    if (v.passed) {
      const rank = TRUTH_TIER_RANK[v.tier] || 0;
      if (rank > entry.highest_tier_rank) {
        entry.highest_tier_rank = rank;
        entry.highest_passed_tier = v.tier;
      }
    }
  }

  const leaderboard = [...scoreMap.values()].sort((a, b) => {
    // T0 deterministic gate strictly outranks failed-T0 candidates
    const aGate = a.t0_failed ? 0 : (a.t0_passed ? 2 : 1);
    const bGate = b.t0_failed ? 0 : (b.t0_passed ? 2 : 1);
    if (bGate !== aGate) return bGate - aGate;
    if (b.total_points !== a.total_points) return b.total_points - a.total_points;
    return b.highest_tier_rank - a.highest_tier_rank;
  });

  const top = leaderboard[0];
  const winnerId = top && !top.t0_failed && top.total_points > 0 ? top.candidate_id : null;

  db.prepare(`
    UPDATE v6_arena_runs
    SET status = 'verified',
        verifications_json = ?,
        winner_candidate_id = ?,
        taint_warnings_json = ?,
        updated_at = ?
    WHERE arena_id = ?
  `).run(JSON.stringify(allVerifications), winnerId, JSON.stringify(taintWarnings), now, id);

  logEvent(db, {
    eventType: 'v6.arena.verified',
    actor: 'truth-ladder',
    payload: { arena_id: id, winner_candidate_id: winnerId, accepted: accepted.length, rejected: rejected.length },
  });

  return {
    arena_id: id,
    status: 'verified',
    winner_candidate_id: winnerId,
    leaderboard,
    accepted_verifications: accepted,
    rejected_verifications: rejected,
    taint_warnings: taintWarnings,
  };
}

export function recordReviewRound(db, {
  arenaId,
  arena_id = undefined,
  reviewerActor = 'reviewer',
  reviewer_actor = undefined,
  reviewerFamily = null,
  reviewer_family = undefined,
  criticalHighFound = 0,
  critical_high_found = undefined,
  mediumLowFound = 0,
  medium_low_found = undefined,
  notes = '',
} = {}) {
  const id = String(arena_id ?? arenaId ?? '').trim();
  if (!id) throw makeError('arena_id is required', 400);

  const row = db.prepare('SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(id);
  if (!row) throw makeError(`Arena run not found: ${id}`, 404);

  const critHigh = Math.max(0, Math.round(Number(critical_high_found ?? criticalHighFound) || 0));
  const medLow = Math.max(0, Math.round(Number(medium_low_found ?? mediumLowFound) || 0));
  const nextRound = Number(row.current_round || 0) + 1;
  const maxRounds = Math.max(1, Number(row.max_review_rounds || 2));

  const tripped = critHigh === 0 || nextRound >= maxRounds;
  const breakerStatus = tripped ? 'stopped_diminishing_returns' : 'continue_review';
  const breakerReason = critHigh === 0
    ? 'zero_critical_high_findings'
    : (nextRound >= maxRounds ? 'max_review_rounds_reached' : 'critical_high_findings_open');
  const recommendation = tripped ? 'merge_now' : 'fix_and_reverify';

  const reviewRounds = safeJsonParse(row.review_rounds_json, []);
  const now = nowIso();
  const roundEntry = {
    round: nextRound,
    reviewer_actor: String(reviewer_actor ?? reviewerActor ?? 'reviewer').trim(),
    reviewer_family: reviewer_family ?? reviewerFamily ?? null,
    critical_high_found: critHigh,
    medium_low_found: medLow,
    notes: String(notes || '').trim(),
    breaker_status: breakerStatus,
    breaker_reason: breakerReason,
    recommendation,
    recorded_at: now,
  };
  reviewRounds.push(roundEntry);

  const nextStatus = row.status === 'falsified'
    ? 'falsified'
    : (tripped ? 'ready_to_merge' : row.status);

  db.prepare(`
    UPDATE v6_arena_runs
    SET current_round = ?,
        review_rounds_json = ?,
        status = ?,
        updated_at = ?
    WHERE arena_id = ?
  `).run(nextRound, JSON.stringify(reviewRounds), nextStatus, now, id);

  logEvent(db, {
    eventType: 'v6.arena.review_round',
    actor: roundEntry.reviewer_actor,
    payload: { arena_id: id, round: nextRound, critical_high_found: critHigh, breaker_status: breakerStatus },
  });

  return {
    arena_id: id,
    current_round: nextRound,
    max_review_rounds: maxRounds,
    critical_high_found: critHigh,
    medium_low_found: medLow,
    breaker_status: breakerStatus,
    breaker_reason: breakerReason,
    recommendation,
    status: nextStatus,
    review_rounds: reviewRounds,
  };
}

export function falsifyArenaConsensus(db, {
  arenaId,
  arena_id = undefined,
  reason = '',
  counterEvidenceRef = '',
  counter_evidence_ref = undefined,
  actor = 'verifier',
} = {}) {
  const id = String(arena_id ?? arenaId ?? '').trim();
  const cleanReason = String(reason || '').trim();
  const ref = String(counter_evidence_ref ?? counterEvidenceRef ?? '').trim();
  if (!id) throw makeError('arena_id is required', 400);
  if (cleanReason.length < 8) throw makeError('Counter-evidence falsification reason (>= 8 chars) is required', 400);

  const row = db.prepare('SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(id);
  if (!row) throw makeError(`Arena run not found: ${id}`, 404);

  const now = nowIso();
  const overturnedWinnerId = row.winner_candidate_id || null;
  const receiptPayload = {
    arena_id: id,
    overturned_winner_id: overturnedWinnerId,
    reason: cleanReason,
    counter_evidence_ref: ref,
    actor: String(actor || 'verifier').trim(),
    falsified_at: now,
  };
  const receiptSha = sha256Hex(canonicalStringify(receiptPayload));

  const verifications = safeJsonParse(row.verifications_json, []);
  verifications.push({
    kind: 'falsification',
    ...receiptPayload,
    receipt_sha256: receiptSha,
  });

  db.prepare(`
    UPDATE v6_arena_runs
    SET winner_candidate_id = NULL,
        falsified_reason = ?,
        status = 'falsified',
        verifications_json = ?,
        updated_at = ?
    WHERE arena_id = ?
  `).run(cleanReason, JSON.stringify(verifications), now, id);

  logEvent(db, {
    eventType: 'v6.arena.falsified',
    actor: receiptPayload.actor,
    payload: { arena_id: id, overturned_winner_id: overturnedWinnerId, receipt_sha256: receiptSha },
  });

  return {
    ...receiptPayload,
    status: 'falsified',
    winner_candidate_id: null,
    receipt_sha256: receiptSha,
  };
}

export function listArenaRuns(db, { status = null, limit = 50, revealBlind = false } = {}) {
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = db.prepare(`SELECT * FROM v6_arena_runs ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, cap);
  return rows.map((r) => formatArenaRow(r, { revealBlind }));
}

// ============================================================================
// 6. Grok Bot Primitives (War Rooms, Routines, Microapps) & Prompt Cache FinOps
// ============================================================================

function formatWarRoomRow(row) {
  const artifacts = safeJsonParse(row.artifacts_json, []);
  const participants = safeJsonParse(row.participants_json, []);
  const slotCounts = { spec: 0, patch: 0, test_report: 0, audit: 0, decision: 0 };
  for (const a of artifacts) {
    if (Object.prototype.hasOwnProperty.call(slotCounts, a.slot)) {
      slotCounts[a.slot] += 1;
    }
  }
  return {
    war_room_id: row.war_room_id,
    title: row.title,
    chief_id: row.chief_id || null,
    governance_tier: row.governance_tier,
    status: row.status,
    context_mode: row.context_mode,
    artifacts,
    participants,
    slot_counts: slotCounts,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createWarRoom(db, input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw makeError('War room title is required', 400);

  const warRoomId = String(input.warRoomId ?? input.war_room_id ?? `wr_${randomBytes(6).toString('hex')}`).trim();
  const chiefId = input.chiefId ?? input.chief_id ?? null;
  const govTierRaw = String(input.governanceTier ?? input.governance_tier ?? 'tier_2_risk_gated').trim();
  const governanceTier = GOVERNANCE_TIERS.includes(govTierRaw) ? govTierRaw : 'tier_2_risk_gated';
  const contextMode = String(input.contextMode ?? input.context_mode ?? 'file_handoff').trim() || 'file_handoff';
  const participants = Array.isArray(input.participants) ? [...new Set(input.participants.map((p) => String(p).trim()).filter(Boolean))] : [];
  const now = nowIso();

  db.prepare(`
    INSERT INTO v6_war_rooms (
      war_room_id, title, chief_id, governance_tier, status, context_mode,
      artifacts_json, participants_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'active', ?, '[]', ?, ?, ?)
  `).run(warRoomId, title, chiefId, governanceTier, contextMode, JSON.stringify(participants), now, now);

  const row = db.prepare('SELECT * FROM v6_war_rooms WHERE war_room_id = ?').get(warRoomId);
  return formatWarRoomRow(row);
}

export function postWarRoomArtifact(db, input = {}) {
  const warRoomId = String(input.warRoomId ?? input.war_room_id ?? '').trim();
  const slot = String(input.slot || '').trim().toLowerCase();
  if (!warRoomId) throw makeError('war_room_id is required', 400);
  if (!VALID_ARTIFACT_SLOTS.has(slot)) {
    throw makeError(`Invalid artifact slot "${slot}". Allowed: ${[...VALID_ARTIFACT_SLOTS].join(', ')}`, 400);
  }

  const row = db.prepare('SELECT * FROM v6_war_rooms WHERE war_room_id = ?').get(warRoomId);
  if (!row) throw makeError(`War room not found: ${warRoomId}`, 404);

  const artifacts = safeJsonParse(row.artifacts_json, []);
  const participants = safeJsonParse(row.participants_json, []);
  const author = String(input.author || 'agent').trim();
  const filePath = String(input.filePath ?? input.file_path ?? '').trim();
  const summary = String(input.summary || '').trim();
  const title = String(input.title || `${slot} artifact`).trim();
  const contentSha = String(input.contentSha256 ?? input.content_sha256 ?? sha256Hex(`${slot}:${filePath}:${summary}`)).trim();
  const now = nowIso();

  const artifact = {
    artifact_id: `art_${randomBytes(5).toString('hex')}`,
    slot,
    title,
    file_path: filePath || null,
    summary,
    content_sha256: contentSha,
    author,
    meta: input.meta && typeof input.meta === 'object' ? input.meta : {},
    created_at: now,
  };
  artifacts.push(artifact);
  if (author && !participants.includes(author)) participants.push(author);

  db.prepare(`
    UPDATE v6_war_rooms
    SET artifacts_json = ?,
        participants_json = ?,
        updated_at = ?
    WHERE war_room_id = ?
  `).run(JSON.stringify(artifacts), JSON.stringify(participants), now, warRoomId);

  logEvent(db, {
    eventType: 'v6.war_room.artifact_posted',
    actor: author,
    payload: { war_room_id: warRoomId, slot, artifact_id: artifact.artifact_id },
  });

  return {
    war_room_id: warRoomId,
    artifact,
    total_artifacts: artifacts.length,
    slots_present: [...new Set(artifacts.map((a) => a.slot))],
  };
}

export function listWarRooms(db, { status = null, limit = 50 } = {}) {
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    params.push(status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  return db.prepare(`SELECT * FROM v6_war_rooms ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, cap).map(formatWarRoomRow);
}

function formatRoutineRow(row) {
  const cap = Number(row.budget_cap_usd || 0);
  const spent = Number(row.spent_usd || 0);
  return {
    routine_id: row.routine_id,
    title: row.title,
    trigger_mode: row.trigger_mode,
    event_filter: row.event_filter,
    cron_expr: row.cron_expr,
    coalesce_window_ms: Number(row.coalesce_window_ms || 15000),
    budget_cap_usd: cap,
    spent_usd: spent,
    remaining_budget_usd: cap > 0 ? Number(Math.max(0, cap - spent).toFixed(4)) : null,
    action_payload: safeJsonParse(row.action_payload_json, {}),
    paused: Boolean(row.paused),
    fire_count: Number(row.fire_count || 0),
    coalesced_skips: Number(row.coalesced_skips || 0),
    last_fired_at: row.last_fired_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function saveRoutine(db, input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw makeError('Routine title is required', 400);

  const triggerModeRaw = String(input.triggerMode ?? input.trigger_mode ?? 'event').trim().toLowerCase();
  if (triggerModeRaw !== 'event' && triggerModeRaw !== 'cron') {
    throw makeError('trigger_mode must be "event" or "cron"', 400);
  }

  const routineId = String(input.routineId ?? input.routine_id ?? `rtn_${randomBytes(6).toString('hex')}`).trim();
  const eventFilter = String(input.eventFilter ?? input.event_filter ?? '').trim();
  const cronExpr = String(input.cronExpr ?? input.cron_expr ?? '').trim();
  const coalesceWindowMs = Math.max(0, Math.round(Number(input.coalesceWindowMs ?? input.coalesce_window_ms ?? 15000)));
  const budgetCapUsd = Math.max(0, Number(input.budgetCapUsd ?? input.budget_cap_usd ?? 2.0));
  const actionPayload = input.actionPayload ?? input.action_payload ?? {};
  const paused = input.paused ? 1 : 0;
  const now = nowIso();

  db.prepare(`
    INSERT INTO v6_routines (
      routine_id, title, trigger_mode, event_filter, cron_expr, coalesce_window_ms,
      budget_cap_usd, spent_usd, action_payload_json, paused, fire_count, coalesced_skips,
      last_fired_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0.0, ?, ?, 0, 0, NULL, ?, ?)
    ON CONFLICT(routine_id) DO UPDATE SET
      title = excluded.title,
      trigger_mode = excluded.trigger_mode,
      event_filter = excluded.event_filter,
      cron_expr = excluded.cron_expr,
      coalesce_window_ms = excluded.coalesce_window_ms,
      budget_cap_usd = excluded.budget_cap_usd,
      action_payload_json = excluded.action_payload_json,
      paused = excluded.paused,
      updated_at = excluded.updated_at
  `).run(
    routineId, title, triggerModeRaw, eventFilter, cronExpr, coalesceWindowMs,
    budgetCapUsd, JSON.stringify(actionPayload), paused, now, now,
  );

  const row = db.prepare('SELECT * FROM v6_routines WHERE routine_id = ?').get(routineId);
  return formatRoutineRow(row);
}

export function triggerRoutine(db, {
  routineId,
  routine_id = undefined,
  eventName = '',
  event_name = undefined,
  estimatedCostUsd = 0.05,
  estimated_cost_usd = undefined,
  nowMs = Date.now(),
  force = false,
} = {}) {
  const id = String(routine_id ?? routineId ?? '').trim();
  if (!id) throw makeError('routine_id is required', 400);

  const row = db.prepare('SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
  if (!row) throw makeError(`Routine not found: ${id}`, 404);

  const globalPause = getGovState(db, 'global_pause', { paused: false });
  if (globalPause?.paused) {
    return { fired: false, status: 'skipped_global_pause', routine: formatRoutineRow(row) };
  }
  if (row.paused) {
    return { fired: false, status: 'skipped_paused', routine: formatRoutineRow(row) };
  }

  const cost = Math.max(0, Number(estimated_cost_usd ?? estimatedCostUsd ?? 0.05));
  const cap = Number(row.budget_cap_usd || 0);
  const curSpent = Number(row.spent_usd || 0);
  const now = new Date(nowMs).toISOString();

  if (cap > 0 && (curSpent >= cap || curSpent + cost > cap)) {
    db.prepare('UPDATE v6_routines SET paused = 1, updated_at = ? WHERE routine_id = ?').run(now, id);
    const updated = db.prepare('SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
    return {
      fired: false,
      status: 'stopped_budget_cap',
      spent_usd: curSpent,
      budget_cap_usd: cap,
      routine: formatRoutineRow(updated),
    };
  }

  const windowMs = Math.max(0, Number(row.coalesce_window_ms || 0));
  const lastMs = row.last_fired_at ? Date.parse(row.last_fired_at) : NaN;
  if (!force && windowMs > 0 && Number.isFinite(lastMs) && (nowMs - lastMs) < windowMs) {
    db.prepare('UPDATE v6_routines SET coalesced_skips = coalesced_skips + 1, updated_at = ? WHERE routine_id = ?').run(now, id);
    const updated = db.prepare('SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
    return {
      fired: false,
      status: 'coalesced',
      elapsed_ms: nowMs - lastMs,
      coalesce_window_ms: windowMs,
      coalesced_skips: Number(updated.coalesced_skips || 0),
      routine: formatRoutineRow(updated),
    };
  }

  const nextSpent = Number((curSpent + cost).toFixed(4));
  db.prepare(`
    UPDATE v6_routines
    SET fire_count = fire_count + 1,
        spent_usd = ?,
        last_fired_at = ?,
        updated_at = ?
    WHERE routine_id = ?
  `).run(nextSpent, now, now, id);

  const updated = db.prepare('SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
  logEvent(db, {
    eventType: 'v6.routine.fired',
    actor: 'routine-engine',
    payload: { routine_id: id, event_name: String(event_name ?? eventName ?? ''), spent_usd: nextSpent },
  });

  return {
    fired: true,
    status: 'fired',
    fire_count: Number(updated.fire_count || 0),
    spent_usd: nextSpent,
    remaining_budget_usd: cap > 0 ? Number(Math.max(0, cap - nextSpent).toFixed(4)) : null,
    routine: formatRoutineRow(updated),
  };
}

export function listRoutines(db, { triggerMode = null, limit = 100 } = {}) {
  const clauses = [];
  const params = [];
  if (triggerMode) {
    clauses.push('trigger_mode = ?');
    params.push(triggerMode);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cap = Math.max(1, Math.min(200, Number(limit) || 100));
  return db.prepare(`SELECT * FROM v6_routines ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, cap).map(formatRoutineRow);
}

function assertSafeDeclarativeValue(val, pathLabel = 'payload', depth = 0) {
  if (depth > 8) throw makeError(`Microapp ${pathLabel} exceeds safe nesting depth (8).`, 400, { code: 'UNSAFE_MICROAPP_PAYLOAD' });
  if (typeof val === 'string') {
    if (UNSAFE_MICROAPP_RE.test(val)) {
      throw makeError(`Microapp ${pathLabel} contains prohibited raw HTML/JS markup.`, 400, { code: 'UNSAFE_MICROAPP_PAYLOAD' });
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      assertSafeDeclarativeValue(val[i], `${pathLabel}[${i}]`, depth + 1);
    }
    return;
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      assertSafeDeclarativeValue(k, `${pathLabel}.key`, depth + 1);
      assertSafeDeclarativeValue(v, `${pathLabel}.${k}`, depth + 1);
    }
  }
}

function formatMicroappRow(row) {
  return {
    app_id: row.app_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    source_sop: row.source_sop,
    schema: safeJsonParse(row.schema_json, { view: 'table', columns: [] }),
    data: safeJsonParse(row.data_json, []),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function saveMicroapp(db, input = {}) {
  const slug = String(input.slug || '').trim().toLowerCase();
  const title = String(input.title || '').trim();
  if (!SLUG_RE.test(slug)) {
    throw makeError('Microapp slug must match /^[a-z0-9][a-z0-9_-]{1,63}$/', 400);
  }
  if (!title) throw makeError('Microapp title is required', 400);

  const schema = input.schema && typeof input.schema === 'object' && !Array.isArray(input.schema)
    ? input.schema
    : { view: 'table', columns: [] };
  const view = String(schema.view || 'table').trim().toLowerCase();
  if (!VALID_MICROAPP_VIEWS.has(view)) {
    throw makeError(`Microapp schema.view must be one of: ${[...VALID_MICROAPP_VIEWS].join(', ')}`, 400);
  }
  const data = Array.isArray(input.data) ? input.data : [];

  assertSafeDeclarativeValue(title, 'title');
  assertSafeDeclarativeValue(input.description || '', 'description');
  assertSafeDeclarativeValue(schema, 'schema');
  assertSafeDeclarativeValue(data, 'data');

  const normalizedSchema = { ...schema, view };
  const existingBySlug = db.prepare('SELECT app_id FROM v6_microapps WHERE slug = ?').get(slug);
  const appId = String(input.appId ?? input.app_id ?? existingBySlug?.app_id ?? `app_${randomBytes(6).toString('hex')}`).trim();
  const now = nowIso();

  db.prepare(`
    INSERT INTO v6_microapps (
      app_id, slug, title, description, source_sop, schema_json, data_json, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      source_sop = excluded.source_sop,
      schema_json = excluded.schema_json,
      data_json = excluded.data_json,
      created_by = excluded.created_by,
      updated_at = excluded.updated_at
  `).run(
    appId,
    slug,
    title,
    String(input.description || '').trim(),
    String(input.sourceSop ?? input.source_sop ?? '').trim(),
    JSON.stringify(normalizedSchema),
    JSON.stringify(data),
    String(input.createdBy ?? input.created_by ?? 'operator').trim(),
    now,
    now,
  );

  const row = db.prepare('SELECT * FROM v6_microapps WHERE slug = ?').get(slug);
  return formatMicroappRow(row);
}

export function listMicroapps(db, { slug = null, limit = 50 } = {}) {
  if (slug) {
    const row = db.prepare('SELECT * FROM v6_microapps WHERE slug = ?').get(String(slug).trim().toLowerCase());
    return row ? [formatMicroappRow(row)] : [];
  }
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  return db.prepare('SELECT * FROM v6_microapps ORDER BY updated_at DESC LIMIT ?').all(cap).map(formatMicroappRow);
}

export function computePromptCacheFlamegraph(db, { includeLocalScan = false } = {}) {
  const live = getLiveAgentUsage(db, { includeLocalScan });
  const efficiency = auditTokenEfficiency(db, { includeLocalScan });

  const taskAgg = db.prepare(`
    SELECT
      COUNT(*) AS total_tasks,
      SUM(CASE WHEN state IN ('completed', 'merged') THEN 1 ELSE 0 END) AS completed_tasks,
      SUM(CASE WHEN state IN ('failed', 'cancelled') THEN 1 ELSE 0 END) AS failed_tasks,
      COUNT(DISTINCT payload_sha256) AS distinct_payloads
    FROM tasks
  `).get();

  const mcpRows = db.prepare('SELECT server_id, name, enabled, last_probe_tools_count FROM mcp_servers WHERE enabled = 1').all();
  let mcpToolCount = 0;
  for (const m of mcpRows) {
    mcpToolCount += Math.max(0, Number(m.last_probe_tools_count || 0));
  }
  const estMcpSchemaTokens = mcpToolCount * 140;

  const abandonedWorktreeRow = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM worktrees w
    LEFT JOIN tasks t ON t.task_id = w.task_id
    WHERE w.state IN ('abandoned', 'stale', 'failed')
       OR (w.state = 'active' AND t.state IN ('failed', 'cancelled'))
  `).get();
  const abandonedWorktrees = Number(abandonedWorktreeRow?.cnt || 0);
  const abandonedWasteTokens = abandonedWorktrees * 18500;
  const abandonedWasteUsd = Number(((abandonedWasteTokens / 1_000_000) * 3.0).toFixed(4));

  const arenaAgg = db.prepare(`
    SELECT
      COUNT(*) AS total_arenas,
      COALESCE(SUM(spent_usd), 0.0) AS arena_spent_usd
    FROM v6_arena_runs
  `).get();
  const fleetAgg = db.prepare('SELECT COALESCE(SUM(total_spent_usd), 0.0) AS fleet_spent_usd FROM v6_fleet_rollups').get();

  const totalInputTokens = Number(live?.totals?.input_tokens || 0);
  const totalCachedTokens = Number(live?.totals?.cached_tokens || 0);
  const totalCacheCreateTokens = Number(live?.totals?.cache_creation_tokens || 0);
  const cacheHitRatePct = Number(live?.totals?.cache_hit_rate_pct || 0);

  const liveCostUsd = Number(live?.totals?.est_cost_usd_7d || 0);
  const arenaSpentUsd = Number(arenaAgg?.arena_spent_usd || 0);
  const fleetSpentUsd = Number(fleetAgg?.fleet_spent_usd || 0);
  const totalCostUsd = Number((liveCostUsd + arenaSpentUsd + fleetSpentUsd).toFixed(4));
  const completedTasks = Number(taskAgg?.completed_tasks || 0);
  const costPerMergedTaskUsd = completedTasks > 0
    ? Number((totalCostUsd / completedTasks).toFixed(4))
    : totalCostUsd;

  const totalTasks = Number(taskAgg?.total_tasks || 0);
  const distinctPayloads = Number(taskAgg?.distinct_payloads || 0);
  const prefixReusePct = totalTasks > 0
    ? Number((((totalTasks - Math.min(totalTasks, distinctPayloads)) / totalTasks) * 100).toFixed(1))
    : 0;

  const alerts = [...(efficiency?.bloat_alerts || [])];
  if (mcpToolCount > 40) {
    alerts.push({
      kind: 'mcp_tool_bloat_cache_break',
      severity: 'high',
      mcp_tool_count: mcpToolCount,
      est_schema_tokens: estMcpSchemaTokens,
      message: `${mcpToolCount} enabled MCP tools (~${estMcpSchemaTokens} schema tokens) destabilize shared prompt cache prefixes; pin core (16) or cockpit (36) profile.`,
    });
  }
  if (abandonedWorktrees > 0) {
    alerts.push({
      kind: 'abandoned_worktree_token_waste',
      severity: 'warn',
      abandoned_worktrees: abandonedWorktrees,
      est_waste_usd: abandonedWasteUsd,
      message: `${abandonedWorktrees} abandoned or failed worktree(s) account for ~$${abandonedWasteUsd} in unmerged token churn.`,
    });
  }

  const baseTokens = Math.max(1, totalInputTokens + estMcpSchemaTokens + abandonedWasteTokens);
  const stablePrefixTokens = Math.round(totalCachedTokens * 0.72);
  const workspaceCachedTokens = Math.max(0, totalCachedTokens - stablePrefixTokens);
  const uncachedDynamicTokens = Math.max(0, totalInputTokens - totalCachedTokens);

  const flamegraphSegments = [
    {
      segment: 'system_charter_prefix',
      label: 'System and Charter Prefix',
      tokens: stablePrefixTokens,
      share_pct: Number(((stablePrefixTokens / baseTokens) * 100).toFixed(1)),
      cache_status: 'hit',
      stability_score: 0.98,
    },
    {
      segment: 'mcp_tool_schemas',
      label: 'MCP Tool Schema Prefix',
      tokens: estMcpSchemaTokens,
      share_pct: Number(((estMcpSchemaTokens / baseTokens) * 100).toFixed(1)),
      cache_status: mcpToolCount > 40 ? 'cache_break_risk' : 'stable',
      stability_score: mcpToolCount > 40 ? 0.42 : 0.91,
    },
    {
      segment: 'workspace_context_files',
      label: 'Workspace Repo Map and Context',
      tokens: workspaceCachedTokens,
      share_pct: Number(((workspaceCachedTokens / baseTokens) * 100).toFixed(1)),
      cache_status: 'hit',
      stability_score: 0.85,
    },
    {
      segment: 'dynamic_turns_and_arena',
      label: 'Dynamic Turns and Arena Verification',
      tokens: uncachedDynamicTokens + totalCacheCreateTokens,
      share_pct: Number((((uncachedDynamicTokens + totalCacheCreateTokens) / baseTokens) * 100).toFixed(1)),
      cache_status: 'miss',
      stability_score: 0.25,
    },
    {
      segment: 'abandoned_worktree_waste',
      label: 'Abandoned Worktree Token Waste',
      tokens: abandonedWasteTokens,
      share_pct: Number(((abandonedWasteTokens / baseTokens) * 100).toFixed(1)),
      cache_status: abandonedWorktrees > 0 ? 'waste' : 'clean',
      stability_score: abandonedWorktrees > 0 ? 0.0 : 1.0,
    },
  ];

  return {
    generated_at: nowIso(),
    overall_grade: efficiency?.overall_grade || 'cold',
    overall_cache_hit_rate_pct: cacheHitRatePct,
    prefix_reuse_pct: prefixReusePct,
    input_tokens: totalInputTokens,
    cached_tokens: totalCachedTokens,
    cache_creation_tokens: totalCacheCreateTokens,
    live_cost_usd_7d: liveCostUsd,
    arena_spent_usd: Number(arenaSpentUsd.toFixed(4)),
    fleet_spent_usd: Number(fleetSpentUsd.toFixed(4)),
    total_cost_usd: totalCostUsd,
    est_cache_savings_usd_7d: Number(live?.totals?.est_cache_savings_usd_7d || 0),
    completed_tasks: completedTasks,
    failed_tasks: Number(taskAgg?.failed_tasks || 0),
    cost_per_merged_task_usd: costPerMergedTaskUsd,
    mcp_servers_enabled: mcpRows.length,
    mcp_tool_count: mcpToolCount,
    est_mcp_schema_tokens: estMcpSchemaTokens,
    abandoned_worktrees: abandonedWorktrees,
    abandoned_worktree_waste_tokens: abandonedWasteTokens,
    abandoned_worktree_waste_usd: abandonedWasteUsd,
    alerts,
    recommendations: efficiency?.recommendations || [],
    flamegraph_segments: flamegraphSegments,
    agent_breakdown: (live?.agents || []).map((a) => ({
      agent_id: a.agent_id,
      input_tokens: Number(a.input_tokens || 0),
      cached_tokens: Number(a.cached_tokens || 0),
      cache_hit_rate_pct: Number(a.cache_hit_rate_pct || 0),
      est_cost_usd_7d: Number(a.est_cost_usd_7d || 0),
      mcp_calls: Number(a.mcp_calls || 0),
    })),
  };
}

export default {
  MAX_LOGICAL_FLEET_SIZE,
  WAKEUP_COALESCE_WINDOW_MS,
  GOVERNANCE_TIERS,
  INSTITUTION_TIERS,
  TRUTH_LADDER_WEIGHTS,
  DEFAULT_CHARTER_RULES,
  IMMUTABLE_CHARTER_IDS,
  canonicalStringify,
  detectModelFamily,
  ensureV6CharterSeeded,
  getGovernanceOverview,
  saveCharterRule,
  evaluateConstitutionalGate,
  setGovernanceTierOverride,
  toggleFleetPause,
  evaluateGovernanceTier,
  evaluateProblemWorthiness,
  tagDataTaint,
  computeRevisionApprovalBinding,
  verifyRevisionApprovalBinding,
  compileJudgment,
  listInstitutions,
  recordInstitutionOutcome,
  falsifyInstitution,
  auditRuleRot,
  ingestEscalation,
  listEscalationClusters,
  decideEscalationCluster,
  upsertLogicalWorker,
  heartbeatLogicalWorkersBatch,
  checkoutLogicalTaskAtomic,
  pauseLogicalWorker,
  recomputeFleetRollups,
  getFleetOverview,
  listLogicalWorkers,
  createArenaRun,
  submitBlindCandidate,
  verifyTruthLadder,
  recordReviewRound,
  falsifyArenaConsensus,
  listArenaRuns,
  createWarRoom,
  postWarRoomArtifact,
  listWarRooms,
  saveRoutine,
  triggerRoutine,
  listRoutines,
  saveMicroapp,
  listMicroapps,
  computePromptCacheFlamegraph,
};
