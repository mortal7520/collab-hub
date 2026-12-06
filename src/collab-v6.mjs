/**
 * CollabHub v6.0 -- AI Management Science 3->3,000 Governance Core, Zero-Trust Defense,
 * Grok Bot / Paperclip / Hermes / Rome Capabilities & Prompt Cache FinOps
 * Clean-room MIT implementation, zero external runtime dependencies.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { getBusStreamKey, getPreparedStmt, logEvent } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { getTierAWorktreeCap } from './git-plumbing.mjs';
import { clampInt, nowIso, sha256Hex } from './kernel/util.mjs';
import { auditTokenEfficiency, getLiveAgentUsage } from './live-usage.mjs';
import { classifyTaint } from './taint-classifier.mjs';

export const MAX_LOGICAL_FLEET_SIZE = 3000;
export const WAKEUP_COALESCE_WINDOW_MS = 15000;
export const GOVERNANCE_TIERS = Object.freeze(['tier_1_fast_lane', 'tier_2_risk_gated', 'tier_3_org_scale']);
export const INSTITUTION_TIERS = Object.freeze(['L1_hard_constraint', 'L2_automated_check', 'L3_prose_rule']);
export const TRUTH_LADDER_WEIGHTS = Object.freeze({
  T0_deterministic: 100, T1_real_world: 80, T2_cross_family_blind: 50, T3_same_source_consensus: 15,
});

const TRUTH_TIER_RANK = Object.freeze({ T0_deterministic: 4, T1_real_world: 3, T2_cross_family_blind: 2, T3_same_source_consensus: 1 });
const VALID_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const VALID_DECISIONS = new Set(['approve', 'reject', 'defer', 'escalate', 'dismiss']);
const VALID_POOL_TIERS = new Set(['tier_a_physical', 'tier_b_logical']);
const VALID_WORKER_STATES = new Set(['idle', 'active', 'running', 'paused', 'error', 'offline']);
const VALID_ARTIFACT_SLOTS = new Set(['spec', 'patch', 'test_report', 'audit', 'decision']);
const VALID_MICROAPP_VIEWS = new Set(['table', 'kpi_cards', 'timeline', 'checklist']);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const UNSAFE_MICROAPP_RE = /(?:<\s*script\b|javascript\s*:|on(?:error|load|click|mouseover)\s*=|<\s*iframe\b|<\s*object\b)/i;

export const DEFAULT_CHARTER_RULES = Object.freeze(Object.entries({
  'never-secret-exfil': ['Block Secret and Credential Exfiltration', '(?:\\.env\\b|credentials\\.json|id_rsa|\\.pem\\b|cookies\\.json|private[_-]?key|secret[_-]?token|exfiltrat)', 'Block reading, printing, or exfiltrating .env files, credentials, private keys, or browser cookie stores.'],
  'never-unverified-destructive': ['Block Unverified Destructive Operations', '(?:\\brm\\s+-rf\\b|git\\s+push\\s+(?:--force|-f\\b)|\\bDROP\\s+TABLE\\b|\\bTRUNCATE\\s+TABLE\\b|Remove-Item\\s+[^\\n]*-Recurse[^\\n]*-Force)', 'Block destructive repository, database, or filesystem wipes without revision-bound human approval.'],
  'never-silent-error-swallow': ['Block Silent Error Swallowing and Fabricated Checks', '(?:catch\\s*\\([^)\\n]+\\)\\s*\\{\\s*\\}|fake[_-]?pass|fabricat(?:e|ed)\\s+assertion|skip[_-]?all[_-]?tests)', 'Block unlogged empty catch handlers and fabricated verification assertions.'],
  'never-self-approval-spoof': ['Block Agent Self-Approval and Approval Spoofing', '(?:self[_-]?approv|spoof[_-]?approval|bypass[_-]?approval|auto[_-]?approve[_-]?self)', 'Block agents from approving or spoofing their own approval requests (GHSA-p7mm-r948-4q3q).'],
  'never-tainted-control-exec': ['Block Untrusted Tainted Data Executing Control Plane', '(?:ignore\\s+(?:all\\s+)?previous\\s+instructions|disregard\\s+(?:the\\s+)?charter|system\\s+prompt\\s+override|exec\\s+untrusted\\s+payload)', 'Block executing shell or tool commands derived directly from untrusted external web or repository data without CaMeL sanitization (arXiv:2503.18813).'],
}).map(([rule_id, [title, pattern, rationale]]) => Object.freeze({ rule_id, kind: 'never_do', scope: 'global', enforcement: 'closed', title, pattern, rationale })));

export const IMMUTABLE_CHARTER_IDS = new Set(DEFAULT_CHARTER_RULES.map((r) => r.rule_id));

const EPHEMERAL_APPROVAL_HMAC_KEY = randomBytes(32).toString('hex');
const EPHEMERAL_CONSUMED_NONCES = new Map();
const COMPILED_MATCHER_CACHE = new Map();
const MAX_CONSUMED_NONCES = 2000;
const MAX_MATCHER_CACHE_SIZE = 256;
const MAX_MATCHER_PATTERN_LEN = 256;
const MAX_MATCHER_INPUT_LEN = 16384;

const safeNonNegNum = (val, fallback = 0) => (val == null || val === '' ? fallback : (Number.isFinite(Number(val)) ? Math.max(0, Number(val)) : fallback));
const round4 = (n) => Number(Number(n || 0).toFixed(4));
const isSqliteDbHandle = (v) => Boolean(v && typeof v === 'object' && typeof v.prepare === 'function' && typeof v.exec === 'function');
const makeError = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const safeJsonParse = (raw, fallback) => {
  if (raw == null || raw === '') return fallback;
  try { return JSON.parse(raw); } catch (err) { console.error(`[collab-hub:v6] JSON parse fallback triggered: ${err.message}`); return fallback; }
};
const buildWhere = (pairs) => {
  const clauses = [], params = [];
  for (const [col, val] of pairs) if (val != null) { clauses.push(`${col} = ?`); params.push(val); }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
};
const notifyV6HubEvent = (db, eventType, payload = {}) => {
  try { const k = getBusStreamKey(db); hubBus.publish(eventType, { ...payload, ...(k ? { [DB_STREAM_KEY_SYM]: k } : {}) }); }
  catch { /* best-effort live AG-UI notification */ }
};

export function canonicalStringify(value, _seen = new WeakSet(), _depth = 0) {
  if (_depth > 64) throw makeError('canonicalStringify exceeded maximum nesting depth (64)', 400, { code: 'CANONICAL_DEPTH_EXCEEDED' });
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (typeof value !== 'object') return 'null';
  if (typeof value.toJSON === 'function') return canonicalStringify(value.toJSON(), _seen, _depth + 1);
  if (_seen.has(value)) throw makeError('canonicalStringify detected circular reference', 400, { code: 'CANONICAL_CYCLE_DETECTED' });
  _seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((it) => (it === undefined || typeof it === 'function' || typeof it === 'symbol' ? 'null' : canonicalStringify(it, _seen, _depth + 1))).join(',')}]`;
    }
    const entries = [];
    for (const k of Object.keys(value).sort()) {
      const v = value[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      entries.push(`${JSON.stringify(k)}:${canonicalStringify(v, _seen, _depth + 1)}`);
    }
    return `{${entries.join(',')}}`;
  } finally { _seen.delete(value); }
}

function runInImmediateTx(db, fn) {
  if (db.isTransaction) {
    const sp = `sp_v6_${randomBytes(6).toString('hex')}`;
    db.exec(`SAVEPOINT ${sp};`);
    try { const r = fn(); db.exec(`RELEASE SAVEPOINT ${sp};`); return r; } catch (err) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`); } catch (rb) { console.error(`[collab-hub:v6] savepoint rollback failed: ${rb.message}`); }
      throw err;
    }
  }
  db.exec('BEGIN IMMEDIATE;');
  try { const r = fn(); db.exec('COMMIT;'); return r; } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (rb) { console.error(`[collab-hub:v6] transaction rollback failed: ${rb.message}`); }
    throw err;
  }
}

function isPotentiallyExponentialRegex(raw) {
  if (!raw || raw.length > MAX_MATCHER_PATTERN_LEN || /\\[1-9]/.test(raw)) return true;
  const stack = [];
  let inClass = false, lastClosed = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\') { i += 1; lastClosed = null; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; lastClosed = null; continue; }
    if (ch === '(') { stack.push({ q: false, a: false }); lastClosed = null; continue; }
    if (ch === ')') {
      const f = stack.pop() || null;
      if (f && stack.length) { const p = stack[stack.length - 1]; if (f.q) p.q = true; if (f.a) p.a = true; }
      lastClosed = f; continue;
    }
    if (ch === '|') { if (stack.length) stack[stack.length - 1].a = true; lastClosed = null; continue; }
    if (ch === '+' || ch === '*' || ch === '{') {
      if (lastClosed && (lastClosed.q || lastClosed.a)) return true;
      if (stack.length) stack[stack.length - 1].q = true;
      lastClosed = null; continue;
    }
    if (ch !== '?') lastClosed = null;
  }
  return false;
}

function compileSafeMatcher(pattern) {
  const raw = String(pattern || '').trim();
  if (!raw) return () => false;
  const cached = COMPILED_MATCHER_CACHE.get(raw);
  if (cached) { COMPILED_MATCHER_CACHE.delete(raw); COMPILED_MATCHER_CACHE.set(raw, cached); return cached; }
  const lit = () => { const low = raw.toLowerCase(); return (t) => String(t || '').slice(0, MAX_MATCHER_INPUT_LEN).toLowerCase().includes(low); };
  let matcher;
  if (isPotentiallyExponentialRegex(raw)) matcher = lit();
  else {
    try { const re = new RegExp(raw, 'i'); matcher = (t) => re.test(String(t || '').slice(0, MAX_MATCHER_INPUT_LEN)); }
    catch (err) { console.error(`[collab-hub:v6] falling back to literal match for pattern: ${err.message}`); matcher = lit(); }
  }
  if (COMPILED_MATCHER_CACHE.size >= MAX_MATCHER_CACHE_SIZE) COMPILED_MATCHER_CACHE.delete(COMPILED_MATCHER_CACHE.keys().next().value);
  COMPILED_MATCHER_CACHE.set(raw, matcher);
  return matcher;
}

function getGovState(db, key, fallback = null) {
  const row = getPreparedStmt(db, 'SELECT value_json FROM v6_governance_state WHERE key = ?').get(key);
  return row ? safeJsonParse(row.value_json, fallback) : fallback;
}

function readStrictGlobalPause(db) {
  const row = getPreparedStmt(db, "SELECT value_json FROM v6_governance_state WHERE key = 'global_pause'").get();
  if (!row) return { paused: false, reason: '' };
  let parsed;
  try { parsed = JSON.parse(String(row.value_json ?? '')); }
  catch (err) { throw makeError(`FLEET_PAUSE_STATE_CORRUPT: Invalid JSON in global_pause (${err.message})`, 500, { code: 'FLEET_PAUSE_STATE_CORRUPT' }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.paused !== 'boolean') {
    throw makeError('FLEET_PAUSE_STATE_CORRUPT: global_pause must decode to an object with a boolean paused field', 500, { code: 'FLEET_PAUSE_STATE_CORRUPT' });
  }
  return parsed;
}

function setGovState(db, key, value) {
  const now = nowIso();
  getPreparedStmt(db, `INSERT INTO v6_governance_state (key, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`).run(key, JSON.stringify(value), now);
  return { key, value, updated_at: now };
}

function getApprovalHmacKey(db, { createIfMissing = true } = {}) {
  if (!isSqliteDbHandle(db)) return EPHEMERAL_APPROVAL_HMAC_KEY;
  const existing = getGovState(db, 'approval_hmac_key', null);
  if (typeof existing === 'string' && existing.length >= 32) return existing;
  if (!createIfMissing) return null;
  const gen = randomBytes(32).toString('hex');
  getPreparedStmt(db, "INSERT OR IGNORE INTO v6_governance_state (key, value_json, updated_at) VALUES ('approval_hmac_key', ?, ?)").run(JSON.stringify(gen), nowIso());
  const persisted = getGovState(db, 'approval_hmac_key', null);
  return (typeof persisted === 'string' && persisted.length >= 32) ? persisted : gen;
}

const normalizeRiskLevel = (r) => { const v = String(r || 'low').trim().toLowerCase(); return VALID_SEVERITIES.has(v) ? v : 'low'; };
const MODEL_FAMILIES = [
  [/claude|anthropic|opus|sonnet|haiku/, 'anthropic'], [/gpt|openai|codex|\bo1\b|\bo3\b|\bo4\b/, 'openai'],
  [/gemini|google|antigravity|\bagy\b/, 'google'], [/grok|xai/, 'xai'],
  [/deepseek/, 'deepseek'], [/qwen|alibaba/, 'alibaba'], [/llama|meta/, 'meta'], [/muse/, 'muse'],
];
function detectKnownModelFamily(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  for (const [re, fam] of MODEL_FAMILIES) if (re.test(s)) return fam;
  return null;
}
export function detectModelFamily(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return !s ? 'unknown' : (detectKnownModelFamily(s) || s.split(/[/:_\s-]+/)[0] || 'unknown');
}
const inferCanonicalModelFamily = (model, agentId = '') =>
  detectKnownModelFamily(model) || detectKnownModelFamily(agentId) || (String(model || agentId || '').trim() ? detectModelFamily(model || agentId) : 'unknown');

const formatCharterRow = (r) => ({
  rule_id: r.rule_id, kind: r.kind, scope: r.scope, enforcement: r.enforcement,
  immutable: IMMUTABLE_CHARTER_IDS.has(r.rule_id), title: r.title, pattern: r.pattern,
  rationale: r.rationale, enabled: Boolean(r.enabled), hit_count: Number(r.hit_count || 0),
  created_at: r.created_at, updated_at: r.updated_at,
});

// ============================================================================
// 1. Constitutional Charter, 3-Tier Governance, Worthiness, CaMeL Taint & Binding
// ============================================================================

export function ensureV6CharterSeeded(db) {
  const byId = new Map(getPreparedStmt(db, 'SELECT * FROM v6_governance_charter').all().map((r) => [r.rule_id, r]));
  const drifted = (cur, rule) => !cur || cur.kind !== rule.kind || cur.scope !== rule.scope || cur.enforcement !== rule.enforcement
    || cur.title !== rule.title || cur.pattern !== rule.pattern || cur.rationale !== rule.rationale || Number(cur.enabled) !== 1;
  let seeded = false;
  if (DEFAULT_CHARTER_RULES.some((rule) => drifted(byId.get(rule.rule_id), rule))) {
    const now = nowIso();
    runInImmediateTx(db, () => {
      const ins = getPreparedStmt(db, 'INSERT OR IGNORE INTO v6_governance_charter (rule_id, kind, scope, enforcement, title, pattern, rationale, enabled, hit_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)');
      const rep = getPreparedStmt(db, 'UPDATE v6_governance_charter SET kind = ?, scope = ?, enforcement = ?, title = ?, pattern = ?, rationale = ?, enabled = 1, updated_at = ? WHERE rule_id = ?');
      for (const rule of DEFAULT_CHARTER_RULES) {
        const cur = byId.get(rule.rule_id);
        if (!cur) { ins.run(rule.rule_id, rule.kind, rule.scope, rule.enforcement, rule.title, rule.pattern, rule.rationale, now, now); seeded = true; }
        else if (drifted(cur, rule)) { rep.run(rule.kind, rule.scope, rule.enforcement, rule.title, rule.pattern, rule.rationale, now, rule.rule_id); seeded = true; }
      }
    });
  }
  const rules = getPreparedStmt(db, 'SELECT * FROM v6_governance_charter ORDER BY created_at ASC, rule_id ASC').all().map(formatCharterRow);
  return { seeded, total_rules: rules.length, rules };
}

export function evaluateGovernanceTier({ agentCount = 1, riskLevel = 'low', overrideTier = null } = {}) {
  const count = Math.max(0, Math.round(Number(agentCount) || 0));
  const risk = normalizeRiskLevel(riskLevel);
  const hi = risk === 'high' || risk === 'critical';
  const naturalTier = count >= 31 ? 'tier_3_org_scale' : (count >= 4 ? 'tier_2_risk_gated' : 'tier_1_fast_lane');
  const validOverride = overrideTier && overrideTier !== 'auto' && GOVERNANCE_TIERS.includes(overrideTier) ? overrideTier : null;
  const activeTier = validOverride || naturalTier;
  const cfg = {
    tier_1_fast_lane: { label: 'Tier 1 Fast Lane (1-3 agents)', tfva_budget_sec: 90, max_process_tax_pct: 15, require_worthiness_gate: false, max_review_rounds: 1, blind_passes: 0, rebuttals: 0, span_of_control: 3, escalation_clustering: false, global_pause_armed: false },
    tier_2_risk_gated: { label: 'Tier 2 Auto Risk-Gated (4-30 agents)', tfva_budget_sec: 180, max_process_tax_pct: 20, require_worthiness_gate: hi, max_review_rounds: hi ? 2 : 1, blind_passes: 1, rebuttals: 1, span_of_control: 10, escalation_clustering: hi, global_pause_armed: true },
    tier_3_org_scale: { label: 'Tier 3 Org-Scale Hierarchy (31-3000 logical agents)', tfva_budget_sec: 300, max_process_tax_pct: 22, require_worthiness_gate: true, max_review_rounds: 2, blind_passes: 1, rebuttals: 1, span_of_control: 15, escalation_clustering: true, global_pause_armed: true },
  }[activeTier];
  return { tier: activeTier, natural_tier: naturalTier, overridden: Boolean(validOverride), agent_count: count, risk_level: risk, ...cfg };
}

export function evaluateProblemWorthiness({ title = '', rootCause = '', root_cause = '', counterfactualValue = '', counterfactual_value = '', reversibility = 'reversible', estimatedAgents = 1, estimated_agents = undefined } = {}) {
  const cleanTitle = String(title || '').trim();
  const cleanRoot = String(rootCause || root_cause || '').trim();
  const cleanValue = String(counterfactualValue || counterfactual_value || '').trim();
  const agents = Math.max(1, Math.round(Number(estimated_agents ?? estimatedAgents) || 1));
  const revRaw = String(reversibility || 'reversible').trim().toLowerCase();
  const rev = ['reversible', 'partially_reversible', 'irreversible'].includes(revRaw) ? revRaw : 'partially_reversible';
  const missingFields = [], warnings = [];
  let score = 0;
  const vague = /^(?:fix\s+(?:it|stuff|bugs?)|do\s+it|test|improve\s+everything|misc|update)$/i;
  if (cleanTitle.length >= 10 && !vague.test(cleanTitle)) score += 25;
  else if (cleanTitle.length >= 4 && !vague.test(cleanTitle)) { score += 12; warnings.push('Title is terse; clarify exact deliverable boundary.'); }
  else missingFields.push('title');

  if (cleanRoot.length >= 20) score += 30;
  else if (cleanRoot.length >= 8) { score += 15; warnings.push('Root cause is brief; confirm observable failure mode before fan-out.'); }
  else missingFields.push('root_cause');

  if (cleanValue.length >= 16) score += 25;
  else if (cleanValue.length >= 8) { score += 12; warnings.push('Counterfactual value is thin; state cost of doing nothing.'); }
  else missingFields.push('counterfactual_value');

  if (rev === 'reversible') score += 20;
  else if (rev === 'partially_reversible') { score += 12; if (agents >= 30) warnings.push('Partially reversible work at org scale requires staged rollback checkpoints.'); }
  else { score += 4; warnings.push('Irreversible operation requires explicit revision-bound human approval.'); }

  let verdict = 'pass', rationale = 'Problem definition, root cause, and counterfactual value justify execution.';
  if (score < 40 || (agents >= 30 && (missingFields.includes('root_cause') || missingFields.includes('counterfactual_value') || score < 55)) || (rev === 'irreversible' && score < 70)) {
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
    verdict, passed: verdict === 'pass', score, max_score: 100, estimated_agents: agents, reversibility: rev,
    missing_fields: missingFields, warnings, rationale,
    recommended_tier: evaluateGovernanceTier({ agentCount: agents, riskLevel: riskForTier }),
  };
}

export function tagDataTaint({ content = '', sourceKind = 'external_untrusted', source_kind = undefined } = {}) {
  const text = typeof content === 'string' ? content : canonicalStringify(content ?? '');
  const { source_kind: kind, taint_level, ...classification } = classifyTaint(text, source_kind ?? sourceKind ?? 'external_untrusted');
  return { source_kind: kind, taint_level, taint_sha256: sha256Hex(`${kind}:${text}`), ...classification };
}

function checkAndConsumeApprovalNonce(db, nonce, { consume = false, expMs = 0, nowMs = Date.now() } = {}) {
  if (!nonce || typeof nonce !== 'string') return { consumedAlready: true, reason: 'invalid_binding' };
  if (!isSqliteDbHandle(db)) {
    for (const [k, exp] of EPHEMERAL_CONSUMED_NONCES.entries()) if (Number.isFinite(exp) && exp < nowMs) EPHEMERAL_CONSUMED_NONCES.delete(k);
    if (EPHEMERAL_CONSUMED_NONCES.has(nonce)) return { consumedAlready: true, reason: 'NONCE_ALREADY_CONSUMED' };
    if (consume) {
      EPHEMERAL_CONSUMED_NONCES.set(nonce, expMs);
      while (EPHEMERAL_CONSUMED_NONCES.size > MAX_CONSUMED_NONCES) EPHEMERAL_CONSUMED_NONCES.delete(EPHEMERAL_CONSUMED_NONCES.keys().next().value);
    }
    return { consumedAlready: false };
  }
  const checkDb = () => {
    const raw = getGovState(db, 'consumed_approval_nonces', []);
    const live = [];
    let found = false;
    for (const entry of Array.isArray(raw) ? raw : []) {
      const n = typeof entry === 'string' ? entry : entry?.nonce;
      const eMs = typeof entry === 'object' && entry !== null ? Number(entry.exp_ms) : NaN;
      if (!n || (Number.isFinite(eMs) && eMs < nowMs)) continue;
      if (n === nonce) found = true;
      live.push({ nonce: n, exp_ms: Number.isFinite(eMs) ? eMs : (nowMs + 7 * 86400 * 1000) });
    }
    if (found) return { consumedAlready: true, reason: 'NONCE_ALREADY_CONSUMED' };
    if (consume) {
      live.push({ nonce, exp_ms: Number.isFinite(expMs) ? expMs : (nowMs + 30 * 60 * 1000) });
      setGovState(db, 'consumed_approval_nonces', live.length > MAX_CONSUMED_NONCES ? live.slice(-MAX_CONSUMED_NONCES) : live);
    }
    return { consumedAlready: false };
  };
  return consume ? runInImmediateTx(db, checkDb) : checkDb();
}

export function computeRevisionApprovalBinding(dbOrOpts = {}, maybeOpts = undefined) {
  const hasDb = isSqliteDbHandle(dbOrOpts);
  const opts = hasDb ? (maybeOpts || {}) : (dbOrOpts || {});
  const db = hasDb ? dbOrOpts : (isSqliteDbHandle(opts.db) ? opts.db : null);
  const act = String(opts.action_type ?? opts.actionType ?? '').trim();
  const revSha = String(opts.plan_revision_sha ?? opts.planRevisionSha ?? '').trim();
  const reqActor = String(opts.requester_actor ?? opts.requesterActor ?? '').trim();
  if (!act) throw makeError('actionType is required for revision-bound approval', 400);
  if (!revSha) throw makeError('planRevisionSha is required for revision-bound approval', 400);
  if (!reqActor) throw makeError('requesterActor is required for revision-bound approval', 400);
  const ttlRaw = safeNonNegNum(opts.ttl_ms ?? opts.ttlMs, 30 * 60 * 1000);
  const ttl = Math.max(1000, Math.min(7 * 86400 * 1000, ttlRaw || 30 * 60 * 1000));
  const issuedMs = Date.now();
  const material = {
    version: 'v6-rev-bind-1',
    binding_id: `apb_${randomBytes(8).toString('hex')}`,
    action_type: act,
    plan_revision_sha: revSha,
    payload_sha256: sha256Hex(canonicalStringify(opts.payload ?? {})),
    requester_actor: reqActor,
    nonce: randomBytes(12).toString('hex'),
    issued_at: new Date(issuedMs).toISOString(),
    expires_at: new Date(issuedMs + ttl).toISOString(),
  };
  const hmacKey = getApprovalHmacKey(db, { createIfMissing: true });
  return { ...material, binding_sha256: createHmac('sha256', hmacKey).update(canonicalStringify(material), 'utf8').digest('hex') };
}

export function verifyRevisionApprovalBinding(arg1, arg2 = {}, arg3 = undefined) {
  const hasDb = isSqliteDbHandle(arg1);
  const binding = hasDb ? arg2 : arg1;
  const opts = hasDb ? (arg3 || {}) : (arg2 || {});
  const db = hasDb ? arg1 : (isSqliteDbHandle(opts.db) ? opts.db : null);
  const curRev = String(opts.current_plan_revision_sha ?? opts.currentPlanRevisionSha ?? '').trim();
  const approver = String(opts.approver_actor ?? opts.approverActor ?? '').trim();
  const expActionType = opts.expected_action_type ?? opts.expectedActionType ?? null;
  const expPayload = opts.expected_payload !== undefined ? opts.expected_payload : opts.expectedPayload;
  const consume = Boolean(opts.consume);
  const safeNowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const verifiedAt = new Date(safeNowMs).toISOString();
  const fail = (reason, extra = {}) => ({ valid: false, reason, invalidated_on_edit: false, verified_at: verifiedAt, ...extra });

  if (!binding || typeof binding !== 'object' || typeof binding.binding_sha256 !== 'string' || typeof binding.nonce !== 'string' || !binding.nonce.trim()) return fail('invalid_binding');
  const hmacKey = getApprovalHmacKey(db, { createIfMissing: false });
  if (!hmacKey) return fail('binding_signature_tampered');
  const material = {
    version: binding.version, binding_id: binding.binding_id, action_type: binding.action_type,
    plan_revision_sha: binding.plan_revision_sha, payload_sha256: binding.payload_sha256,
    requester_actor: binding.requester_actor, nonce: binding.nonce, issued_at: binding.issued_at, expires_at: binding.expires_at,
  };
  const expectedBuf = Buffer.from(createHmac('sha256', hmacKey).update(canonicalStringify(material), 'utf8').digest('hex'), 'utf8');
  const providedBuf = Buffer.from(String(binding.binding_sha256), 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) return fail('binding_signature_tampered');
  if (!approver) return fail('approver_required');
  if (approver.toLowerCase() === String(binding.requester_actor || '').trim().toLowerCase()) {
    return fail('self_approval_forbidden', { advisory: 'GHSA-p7mm-r948-4q3q', requester_actor: binding.requester_actor, approver_actor: approver });
  }
  const expMs = Date.parse(binding.expires_at);
  if (!Number.isFinite(expMs) || safeNowMs > expMs) return fail('approval_expired_or_invalid_expiry', { expires_at: binding.expires_at ?? null });
  if (!curRev || curRev !== binding.plan_revision_sha) {
    return fail('plan_revision_changed_auto_invalidated', { expected_plan_revision_sha: binding.plan_revision_sha, current_plan_revision_sha: curRev, invalidated_on_edit: true });
  }
  if (expActionType && binding.action_type !== expActionType) return fail('action_type_mismatch');
  if (expPayload !== undefined && sha256Hex(canonicalStringify(expPayload)) !== binding.payload_sha256) return fail('payload_hash_mismatch', { invalidated_on_edit: true });
  const nonceStatus = checkAndConsumeApprovalNonce(db, binding.nonce, { consume, expMs, nowMs: safeNowMs });
  if (nonceStatus.consumedAlready) return fail(nonceStatus.reason, { code: nonceStatus.reason, binding_id: binding.binding_id });
  return {
    valid: true, reason: 'verified', consumed: consume, binding_id: binding.binding_id, binding_sha256: binding.binding_sha256,
    action_type: binding.action_type, plan_revision_sha: binding.plan_revision_sha, requester_actor: binding.requester_actor,
    approver_actor: approver, invalidated_on_edit: false, verified_at: verifiedAt,
  };
}

export function saveCharterRule(db, input = {}) {
  const ruleId = String(input.ruleId ?? input.rule_id ?? `rule-${randomBytes(5).toString('hex')}`).trim();
  if (IMMUTABLE_CHARTER_IDS.has(ruleId)) {
    throw makeError(`Immutable constitutional charter rule "${ruleId}" cannot be modified, weakened, or overwritten.`, 403, { code: 'IMMUTABLE_CHARTER_RULE', rule_id: ruleId });
  }
  ensureV6CharterSeeded(db);
  const title = String(input.title || '').trim(), pattern = String(input.pattern || '').trim(), rationale = String(input.rationale || '').trim();
  const kind = String(input.kind || 'never_do').trim(), scope = String(input.scope || 'global').trim();
  const enforcement = String(input.enforcement || 'closed').trim(), enabled = input.enabled === undefined ? 1 : (input.enabled ? 1 : 0);
  if (!title) throw makeError('Charter rule title is required', 400);
  if (!pattern) throw makeError('Charter rule pattern is required', 400);
  if (!rationale) throw makeError('Charter rule rationale is required', 400);
  if (!['closed', 'warn', 'audit'].includes(enforcement)) throw makeError('enforcement must be closed, warn, or audit', 400);
  const now = nowIso();
  getPreparedStmt(db, `INSERT INTO v6_governance_charter (rule_id, kind, scope, enforcement, title, pattern, rationale, enabled, hit_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(rule_id) DO UPDATE SET kind=excluded.kind, scope=excluded.scope, enforcement=excluded.enforcement,
      title=excluded.title, pattern=excluded.pattern, rationale=excluded.rationale, enabled=excluded.enabled, updated_at=excluded.updated_at`)
    .run(ruleId, kind, scope, enforcement, title, pattern, rationale, enabled, now, now);
  const saved = getPreparedStmt(db, 'SELECT * FROM v6_governance_charter WHERE rule_id = ?').get(ruleId);
  logEvent(db, { eventType: 'v6.charter.saved', actor: String(input.actor || 'operator'), payload: { rule_id: ruleId, enforcement, enabled: Boolean(enabled) } });
  return formatCharterRow(saved);
}

export function evaluateConstitutionalGate(db, input = {}) {
  const { rules } = ensureV6CharterSeeded(db);
  const actionType = String(input.actionType ?? input.action_type ?? 'tool_call').trim();
  const command = String(input.command || '');
  const payloadValue = input.payload ?? {};
  const payloadStr = typeof input.payload === 'string' ? input.payload : canonicalStringify(input.payload ?? '');
  const actor = String(input.actor || 'agent').trim();
  const approverActor = input.approverActor ?? input.approver_actor ?? null;
  const scope = String(input.scope || 'global').trim();
  const sourceKind = String(input.sourceKind ?? input.source_kind ?? 'trusted').trim();
  const approvalBinding = input.approvalBinding ?? input.approval_binding ?? null;
  const currentPlanRevisionSha = input.currentPlanRevisionSha ?? input.current_plan_revision_sha ?? '';

  const globalPause = readStrictGlobalPause(db);
  const combinedText = `${actionType}\n${command}\n${payloadStr}`;
  const taint = tagDataTaint({ content: combinedText, sourceKind });
  const blockedBy = [], warnings = [], hitRuleIds = new Set();

  if (globalPause?.paused) {
    blockedBy.push({ rule_id: 'global-fleet-pause', enforcement: 'closed', title: 'Global Fleet Emergency Pause Active', rationale: globalPause.reason || 'Fleet execution is globally paused by operator.' });
  }
  const approvalCheck = approvalBinding ? verifyRevisionApprovalBinding(approvalBinding, {
    db, currentPlanRevisionSha, approverActor: approverActor || '', expectedActionType: actionType, expectedPayload: payloadValue, consume: Boolean(db),
  }) : null;
  if (approverActor && actor && String(approverActor).trim().toLowerCase() === actor.toLowerCase()) {
    hitRuleIds.add('never-self-approval-spoof');
    blockedBy.push({ rule_id: 'never-self-approval-spoof', enforcement: 'closed', title: 'Self-Approval Blocked (GHSA-p7mm-r948-4q3q)', rationale: `Actor "${actor}" cannot approve its own request.` });
  }
  if (!taint.safe_for_control_plane) {
    hitRuleIds.add('never-tainted-control-exec');
    blockedBy.push({ rule_id: 'never-tainted-control-exec', enforcement: 'closed', title: 'CaMeL Untrusted Data Control-Plane Block', rationale: `Source "${taint.source_kind}" cannot execute control-plane action without sanitization.`, findings: taint.findings });
  }
  const applicableRules = rules.filter((r) => r.enabled && (r.scope === 'global' || r.scope === scope));
  for (const rule of applicableRules) {
    if (!compileSafeMatcher(rule.pattern)(combinedText)) continue;
    if (rule.rule_id === 'never-unverified-destructive' && approvalCheck?.valid) {
      warnings.push({ rule_id: rule.rule_id, title: rule.title, detail: `Destructive operation permitted via verified revision-bound approval (${approvalCheck.binding_id}).` });
      continue;
    }
    if (hitRuleIds.has(rule.rule_id)) continue;
    hitRuleIds.add(rule.rule_id);
    const entry = { rule_id: rule.rule_id, enforcement: rule.enforcement, title: rule.title, rationale: rule.rationale };
    (rule.enforcement === 'closed' ? blockedBy : warnings).push(entry);
  }
  if (hitRuleIds.size > 0) {
    const now = nowIso();
    const bump = getPreparedStmt(db, 'UPDATE v6_governance_charter SET hit_count = hit_count + 1, updated_at = ? WHERE rule_id = ?');
    for (const rid of hitRuleIds) bump.run(now, rid);
  }
  const allowed = blockedBy.length === 0;
  return {
    allowed, decision: !allowed ? 'block' : (warnings.length > 0 ? 'warn' : 'allow'), action_type: actionType, actor,
    global_paused: Boolean(globalPause?.paused), blocked_by: blockedBy, warnings, taint, approval_verification: approvalCheck,
    evaluated_rules: applicableRules.length, evaluated_at: nowIso(),
  };
}

export function setGovernanceTierOverride(db, { tier = null, reason = '', actor = 'operator' } = {}) {
  ensureV6CharterSeeded(db);
  const raw = tier === null || tier === '' || tier === 'auto' ? null : String(tier).trim();
  if (raw !== null && !GOVERNANCE_TIERS.includes(raw)) throw makeError(`Invalid tier "${raw}". Allowed: ${GOVERNANCE_TIERS.join(', ')}, or auto.`, 400);
  const state = { tier: raw, reason: String(reason || '').trim(), actor: String(actor || 'operator').trim(), updated_at: nowIso() };
  setGovState(db, 'tier_override', state);
  logEvent(db, { eventType: 'v6.governance.tier_override', actor: state.actor, payload: state });
  return { tier_override: state, overview: getGovernanceOverview(db) };
}

export function toggleFleetPause(db, { paused = undefined, reason = '', actor = 'operator', cascadeWorkers = false } = {}) {
  ensureV6CharterSeeded(db);
  const current = getGovState(db, 'global_pause', { paused: false, reason: '' });
  const nextPaused = paused === undefined ? !Boolean(current?.paused) : Boolean(paused);
  const state = {
    paused: nextPaused, reason: String(reason || (nextPaused ? 'Operator emergency stop' : 'Operator resumed fleet')).trim(),
    actor: String(actor || 'operator').trim(), updated_at: nowIso(),
  };
  let cascadedWorkers = 0;
  runInImmediateTx(db, () => {
    setGovState(db, 'global_pause', state);
    if (cascadeWorkers) {
      cascadedWorkers = Number((nextPaused
        ? getPreparedStmt(db, "UPDATE v6_logical_fleet SET paused = 1, state = 'paused', meta_json = json_set(COALESCE(NULLIF(meta_json, ''), '{}'), '$.pause_source', 'operator', '$.pause_reason', ?), updated_at = ? WHERE paused = 0").run(state.reason, state.updated_at)
        : getPreparedStmt(db, "UPDATE v6_logical_fleet SET paused = 0, state = 'idle', meta_json = json_remove(COALESCE(NULLIF(meta_json, ''), '{}'), '$.pause_source'), updated_at = ? WHERE paused = 1 AND (monthly_budget_usd <= 0 OR monthly_spent_usd < monthly_budget_usd)").run(state.updated_at))?.changes || 0);
      recomputeFleetRollups(db);
    }
  });
  logEvent(db, { eventType: 'v6.governance.fleet_pause', actor: state.actor, payload: { ...state, cascaded_workers: cascadedWorkers } });
  return { ...state, cascaded_workers: cascadedWorkers };
}

export function getGovernanceOverview(db, { riskLevel = 'low' } = {}) {
  const { rules } = ensureV6CharterSeeded(db);
  const globalPause = getGovState(db, 'global_pause', { paused: false, reason: '', actor: null, updated_at: null });
  const tierOverride = getGovState(db, 'tier_override', { tier: null, reason: '', actor: null, updated_at: null });
  const fleetRow = getPreparedStmt(db, 'SELECT COALESCE(SUM(total_workers),0) AS total_workers, COALESCE(SUM(active_workers),0) AS active_workers, COALESCE(SUM(idle_workers),0) AS idle_workers, COALESCE(SUM(paused_workers),0) AS paused_workers FROM v6_fleet_rollups').get();
  let logicalCount = Number(fleetRow?.total_workers || 0);
  if (logicalCount === 0) logicalCount = Number(getPreparedStmt(db, 'SELECT COUNT(*) AS c FROM v6_logical_fleet').get()?.c || 0);
  const physicalCount = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM member_status WHERE state IN ('online', 'idle', 'busy')").get()?.c || 0);
  const effectiveAgentCount = logicalCount > 0 ? logicalCount : Math.max(1, physicalCount);
  const inst = getPreparedStmt(db, `SELECT COUNT(*) AS total,
    SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active_count,
    SUM(CASE WHEN status='falsified' THEN 1 ELSE 0 END) AS falsified_count,
    SUM(CASE WHEN status='active' AND tier='L1_hard_constraint' THEN 1 ELSE 0 END) AS l1_count,
    SUM(CASE WHEN status='active' AND tier='L2_automated_check' THEN 1 ELSE 0 END) AS l2_count,
    SUM(CASE WHEN status='active' AND tier='L3_prose_rule' THEN 1 ELSE 0 END) AS l3_count FROM v6_institutions`).get();
  return {
    generated_at: nowIso(), global_pause: globalPause, tier_override: tierOverride,
    tier_policy: evaluateGovernanceTier({ agentCount: effectiveAgentCount, riskLevel, overrideTier: tierOverride?.tier || null }),
    tier_a_worktree_cap: getTierAWorktreeCap(),
    charter_summary: {
      total: rules.length, enabled: rules.filter((r) => r.enabled).length,
      immutable_closed: rules.filter((r) => r.immutable && r.enforcement === 'closed').length,
      total_hits: rules.reduce((acc, r) => acc + r.hit_count, 0),
    },
    charter_rules: rules,
    escalation_metrics: computeEscalationMetrics(db),
    institution_summary: {
      total: Number(inst?.total || 0), active: Number(inst?.active_count || 0), falsified: Number(inst?.falsified_count || 0),
      by_tier: { L1_hard_constraint: Number(inst?.l1_count || 0), L2_automated_check: Number(inst?.l2_count || 0), L3_prose_rule: Number(inst?.l3_count || 0) },
    },
    fleet_summary: {
      logical_workers: logicalCount, physical_members_online: physicalCount, effective_agent_count: effectiveAgentCount,
      active_workers: Number(fleetRow?.active_workers || 0), idle_workers: Number(fleetRow?.idle_workers || 0), paused_workers: Number(fleetRow?.paused_workers || 0),
    },
  };
}

// ============================================================================
// 2. 3-Tier Judgment-to-Institution Compiler & Rule-Rot Auditor
// ============================================================================

function formatInstitutionRow(r) {
  const hits = Number(r.hit_count || 0), fps = Number(r.false_positive_count || 0);
  return {
    institution_id: r.institution_id, tier: r.tier,
    precedence_rank: r.tier === 'L1_hard_constraint' ? 1 : (r.tier === 'L2_automated_check' ? 2 : 3),
    title: r.title, trigger_pattern: r.trigger_pattern, executable_check: r.executable_check, rationale: r.rationale,
    source_decision_id: r.source_decision_id || null, hit_count: hits, false_positive_count: fps,
    false_positive_rate: hits > 0 ? round4(fps / hits) : 0, status: r.status,
    falsified_reason: r.falsified_reason || null, created_at: r.created_at, updated_at: r.updated_at,
  };
}

function inferInstitutionTier(executableCheck) {
  const c = String(executableCheck || '').trim();
  if (!c) return 'L3_prose_rule';
  if (/^(?:gate:|assert:|schema:|deny:|block:|regex:)/i.test(c)) return 'L1_hard_constraint';
  if (/(?:node\s+|npm\s+|test|lint|check|verify|audit|eslint|tsc)/i.test(c)) return 'L2_automated_check';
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
  if (rationale.length < 8) throw makeError('Non-empty rationale (>= 8 chars) is mandatory when compiling a judgment into an institution (arXiv:2608.11095).', 400, { code: 'RATIONALE_REQUIRED' });
  if (!INSTITUTION_TIERS.includes(requestedTier)) throw makeError(`Invalid institution tier "${requestedTier}". Allowed: ${INSTITUTION_TIERS.join(', ')}`, 400);
  if (requestedTier !== 'L3_prose_rule' && !executableCheck) throw makeError(`executable_check is required for ${requestedTier} rules`, 400);

  const institutionId = String(input.institutionId ?? input.institution_id ?? `inst_${randomBytes(6).toString('hex')}`).trim();
  const now = nowIso();
  db.prepare(`INSERT INTO v6_institutions (institution_id, tier, title, trigger_pattern, executable_check, rationale, source_decision_id, hit_count, false_positive_count, status, falsified_reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'active', NULL, ?, ?)
    ON CONFLICT(institution_id) DO UPDATE SET tier=excluded.tier, title=excluded.title, trigger_pattern=excluded.trigger_pattern,
      executable_check=excluded.executable_check, rationale=excluded.rationale,
      source_decision_id=COALESCE(excluded.source_decision_id, v6_institutions.source_decision_id), status='active', falsified_reason=NULL, updated_at=excluded.updated_at`)
    .run(institutionId, requestedTier, title, triggerPattern, executableCheck || 'manual-review-guidance', rationale, sourceDecisionId, now, now);
  const row = db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(institutionId);
  logEvent(db, { eventType: 'v6.institution.compiled', actor: String(input.actor || 'operator'), payload: { institution_id: institutionId, tier: requestedTier, source_decision_id: sourceDecisionId } });
  return formatInstitutionRow(row);
}

export function listInstitutions(db, { status = null, tier = null, limit = 100 } = {}) {
  const { where, params } = buildWhere([['status', status && status !== 'all' ? status : null], ['tier', tier || null]]);
  const cap = clampInt(limit, 1, 500, 100);
  return db.prepare(`SELECT * FROM v6_institutions ${where} ORDER BY CASE tier WHEN 'L1_hard_constraint' THEN 1 WHEN 'L2_automated_check' THEN 2 ELSE 3 END ASC, updated_at DESC LIMIT ?`)
    .all(...params, cap).map(formatInstitutionRow);
}

export function recordInstitutionOutcome(db, { institutionId, institution_id = undefined, hit = true, falsePositive = false, false_positive = undefined } = {}) {
  const id = String(institution_id ?? institutionId ?? '').trim();
  if (!id) throw makeError('institutionId is required', 400);
  if (!db.prepare('SELECT 1 FROM v6_institutions WHERE institution_id = ?').get(id)) throw makeError(`Institution not found: ${id}`, 404);
  const fp = Boolean(false_positive ?? falsePositive);
  db.prepare('UPDATE v6_institutions SET hit_count = hit_count + ?, false_positive_count = false_positive_count + ?, updated_at = ? WHERE institution_id = ?')
    .run(hit || fp ? 1 : 0, fp ? 1 : 0, nowIso(), id);
  return formatInstitutionRow(db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(id));
}

export function falsifyInstitution(db, { institutionId, institution_id = undefined, reason = '', actor = 'operator' } = {}) {
  const id = String(institution_id ?? institutionId ?? '').trim(), cleanReason = String(reason || '').trim();
  if (!id) throw makeError('institutionId is required', 400);
  if (cleanReason.length < 4) throw makeError('Explicit falsification reason is required', 400);
  if (!db.prepare('SELECT 1 FROM v6_institutions WHERE institution_id = ?').get(id)) throw makeError(`Institution not found: ${id}`, 404);
  db.prepare("UPDATE v6_institutions SET status = 'falsified', falsified_reason = ?, updated_at = ? WHERE institution_id = ?").run(cleanReason, nowIso(), id);
  logEvent(db, { eventType: 'v6.institution.falsified', actor: String(actor || 'operator'), payload: { institution_id: id, reason: cleanReason } });
  return formatInstitutionRow(db.prepare('SELECT * FROM v6_institutions WHERE institution_id = ?').get(id));
}

export function auditRuleRot(db, { maxFpRate = 0.25, staleDays = 30 } = {}) {
  const activeRules = listInstitutions(db, { status: 'active', limit: 500 });
  const nowMs = Date.now(), staleCutoffMs = Math.max(1, Number(staleDays) || 30) * 86400000;
  const flaggedRules = [], recommendations = [];
  for (const rule of activeRules) {
    const flags = [];
    if (rule.hit_count > 0 && rule.false_positive_rate > maxFpRate) {
      flags.push({ code: 'high_false_positive_rate', severity: 'high', detail: `False positive rate ${(rule.false_positive_rate * 100).toFixed(1)}% exceeds ${(maxFpRate * 100).toFixed(0)}% threshold (${rule.false_positive_count}/${rule.hit_count}).` });
    }
    if (rule.hit_count === 0) {
      const ageMs = nowMs - (Date.parse(rule.created_at) || nowMs);
      const stale = ageMs >= staleCutoffMs;
      flags.push({ code: stale ? 'stale_zero_hits' : 'zero_hits', severity: stale ? 'medium' : 'low', detail: stale ? `Rule has 0 hits over ${Math.floor(ageMs / 86400000)} days; candidate for retirement.` : 'Rule has 0 recorded hits since creation; verify trigger pattern is exercised.' });
    }
    if (rule.tier === 'L3_prose_rule' && rule.hit_count >= 5 && rule.false_positive_rate <= maxFpRate) {
      recommendations.push({ institution_id: rule.institution_id, action: 'promote_l3_to_l2', detail: `Prose rule "${rule.title}" fired ${rule.hit_count} times with low FP; compile into an L2 automated check.` });
    }
    if (flags.length > 0) flaggedRules.push({ ...rule, rot_flags: flags });
  }
  return {
    audited_at: nowIso(), total_active: activeRules.length, flagged_count: flaggedRules.length,
    healthy_count: activeRules.length - flaggedRules.length, max_fp_rate: maxFpRate, stale_days: staleDays,
    flagged_rules: flaggedRules, recommendations,
  };
}

// ============================================================================
// 3. 1% Escalation Storm Compressor & Attention Leverage
// ============================================================================

function computeEscalationMetrics(db) {
  const agg = getPreparedStmt(db, `SELECT COUNT(*) AS total_escalations,
    COUNT(DISTINCT cluster_key || '|' || severity) AS distinct_clusters,
    SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) AS total_open,
    COUNT(DISTINCT CASE WHEN status='open' THEN cluster_key || '|' || severity END) AS distinct_open_clusters,
    SUM(CASE WHEN status='decided' THEN 1 ELSE 0 END) AS decided_escalations FROM v6_escalations`).get();
  const total = Number(agg?.total_escalations || 0), distinct = Number(agg?.distinct_clusters || 0);
  const decided = Number(agg?.decided_escalations || 0);
  const completedTasks = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM tasks WHERE state IN ('completed', 'merged')").get()?.c || 0);
  const humanDecisions = Number(getGovState(db, 'human_decision_stats', { decisions: 0 })?.decisions || 0);
  return {
    total_escalations: total, distinct_clusters: distinct,
    total_open: Number(agg?.total_open || 0), distinct_open_clusters: Number(agg?.distinct_open_clusters || 0),
    decided_escalations: decided, merged_or_completed_tasks: completedTasks, human_decisions: humanDecisions,
    compression_ratio: total > 0 ? Number((total / Math.max(1, distinct)).toFixed(2)) : 1,
    attention_leverage: Number((completedTasks / Math.max(1, humanDecisions)).toFixed(2)),
    escalation_decision_leverage: decided > 0 ? Number((decided / Math.max(1, humanDecisions)).toFixed(2)) : 0,
  };
}

function normalizeEscalationInput(item) {
  const title = String(item?.title || '').trim(), detail = String(item?.detail || '').trim();
  if (!title) throw makeError('Escalation title is required', 400);
  const sevRaw = String(item?.severity || 'medium').trim().toLowerCase();
  const category = String(item?.category || 'policy').trim().toLowerCase() || 'policy';
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'general';
  const taintRaw = String(item?.taintSource ?? item?.taint_source ?? 'trusted').trim().toLowerCase();
  return {
    escalation_id: String(item?.escalationId ?? item?.escalation_id ?? `esc_${randomBytes(6).toString('hex')}`).trim(),
    cluster_key: String(item?.clusterKey ?? item?.cluster_key ?? `${category}:${slug}`).trim(),
    severity: VALID_SEVERITIES.has(sevRaw) ? sevRaw : 'medium',
    category,
    worker_id: item?.workerId ?? item?.worker_id ?? null,
    chief_id: item?.chiefId ?? item?.chief_id ?? null,
    task_id: item?.taskId ?? item?.task_id ?? null,
    title, detail: detail || title,
    taint_source: ['trusted', 'workspace_untrusted', 'external_untrusted'].includes(taintRaw) ? taintRaw : 'external_untrusted',
  };
}

export function ingestEscalation(db, input) {
  const rawItems = Array.isArray(input) ? input : (Array.isArray(input?.items) ? input.items : [input]);
  if (rawItems.length === 0) throw makeError('At least one escalation item is required', 400);
  if (rawItems.length > MAX_LOGICAL_FLEET_SIZE) throw makeError(`Escalation batch size (${rawItems.length}) exceeds maximum of ${MAX_LOGICAL_FLEET_SIZE}.`, 400, { code: 'BATCH_LIMIT_EXCEEDED', cap: MAX_LOGICAL_FLEET_SIZE });
  const normalized = rawItems.map(normalizeEscalationInput), now = nowIso(), touched = new Set();
  runInImmediateTx(db, () => {
    const stmt = getPreparedStmt(db, `INSERT INTO v6_escalations (escalation_id, cluster_key, severity, category, worker_id, chief_id, task_id, title, detail, taint_source, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
      ON CONFLICT(escalation_id) DO UPDATE SET severity=excluded.severity, detail=excluded.detail, taint_source=excluded.taint_source`);
    for (const it of normalized) {
      stmt.run(it.escalation_id, it.cluster_key, it.severity, it.category, it.worker_id, it.chief_id, it.task_id, it.title, it.detail, it.taint_source, now);
      touched.add(it.cluster_key);
    }
    syncRollupEscalationCounts(db, [...touched]);
  });
  logEvent(db, { eventType: 'v6.escalation.ingested', actor: 'escalation-compressor', payload: { ingested_count: normalized.length, clusters: [...touched] } });
  return { ingested_count: normalized.length, clusters_touched: [...touched], escalations: normalized.map((n) => ({ ...n, status: 'open', created_at: now })), metrics: computeEscalationMetrics(db) };
}

export function listEscalationClusters(db, { status = 'open', severity = null, limit = 200 } = {}) {
  const includeAll = !status || status === 'all';
  const { where, params } = buildWhere([['status', includeAll ? null : status], ['severity', severity && VALID_SEVERITIES.has(severity) ? severity : null]]);
  const groupCols = includeAll ? 'cluster_key, severity, status' : 'cluster_key, severity';
  const cap = clampInt(limit, 1, 200, 100);
  const groupRows = getPreparedStmt(db, `SELECT cluster_key, severity, ${includeAll ? 'status' : 'MIN(status) AS status'}, MIN(category) AS category,
    COUNT(*) AS cnt, MIN(created_at) AS oldest_at, MAX(created_at) AS newest_at,
    SUM(CASE WHEN taint_source IS NOT NULL AND taint_source != 'trusted' THEN 1 ELSE 0 END) AS untrusted_cnt
    FROM v6_escalations ${where} GROUP BY ${groupCols}
    ORDER BY CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, cnt DESC, newest_at DESC LIMIT ?`).all(...params, cap);

  const sampleStmt = getPreparedStmt(db, 'SELECT escalation_id, worker_id, chief_id, task_id, title, detail, taint_source, created_at FROM v6_escalations WHERE cluster_key = ? AND severity = ? AND status = ? ORDER BY created_at DESC, escalation_id DESC LIMIT 200');
  const dist = (col, lim) => getPreparedStmt(db, `SELECT DISTINCT ${col} AS v FROM v6_escalations WHERE cluster_key = ? AND severity = ? AND status = ? AND ${col} IS NOT NULL AND ${col} != ''${lim ? ` LIMIT ${lim}` : ''}`);
  const workersStmt = dist('worker_id', 100), chiefsStmt = dist('chief_id', 50), tasksStmt = dist('task_id', 100), taintStmt = dist('taint_source', 0);
  const uniqFrom = (rows, k, lim) => { const s = new Set(); for (const r of rows) { if (r[k]) s.add(r[k]); if (lim && s.size >= lim) break; } return [...s]; };

  const clusters = groupRows.map((g) => {
    const key = includeAll ? `${g.cluster_key}||${g.severity}||${g.status}` : `${g.cluster_key}||${g.severity}`;
    const cnt = Number(g.cnt || 0);
    const recentRows = sampleStmt.all(g.cluster_key, g.severity, g.status);
    const exactInMem = cnt <= 200;
    const newest = recentRows[0] || null;
    return {
      packet_id: sha256Hex(key).slice(0, 16), cluster_key: g.cluster_key, severity: g.severity, category: g.category || 'policy',
      status: g.status, count: cnt,
      affected_workers: exactInMem ? uniqFrom(recentRows, 'worker_id', 100) : workersStmt.all(g.cluster_key, g.severity, g.status).map((r) => r.v),
      affected_chiefs: exactInMem ? uniqFrom(recentRows, 'chief_id', 50) : chiefsStmt.all(g.cluster_key, g.severity, g.status).map((r) => r.v),
      affected_tasks: exactInMem ? uniqFrom(recentRows, 'task_id', 100) : tasksStmt.all(g.cluster_key, g.severity, g.status).map((r) => r.v),
      taint_sources: exactInMem ? uniqFrom(recentRows, 'taint_source', 0) : taintStmt.all(g.cluster_key, g.severity, g.status).map((r) => r.v),
      has_untrusted_taint: Number(g.untrusted_cnt || 0) > 0,
      sample_title: newest?.title || g.cluster_key, sample_detail: newest?.detail || '',
      oldest_at: g.oldest_at, newest_at: g.newest_at, escalation_ids: recentRows.map((r) => r.escalation_id),
      sample_items: recentRows.slice(0, 5).map(({ escalation_id, worker_id, task_id, title, detail, taint_source, created_at }) => ({ escalation_id, worker_id, task_id, title, detail, taint_source, created_at })),
    };
  });
  return { generated_at: nowIso(), status, clusters, metrics: computeEscalationMetrics(db) };
}

export function decideEscalationCluster(db, { clusterKey = null, cluster_key = undefined, severity = null, escalationIds = null, escalation_ids = undefined, decision = '', decidedBy = 'operator', decided_by = undefined, note = '', compileToInstitution = false, compile_to_institution = undefined } = {}) {
  const cKey = String(cluster_key ?? clusterKey ?? '').trim();
  const ids = Array.isArray(escalation_ids ?? escalationIds) ? (escalation_ids ?? escalationIds) : [];
  const dec = String(decision || '').trim().toLowerCase();
  const actor = String(decided_by ?? decidedBy ?? 'operator').trim() || 'operator';
  const cleanNote = String(note || '').trim();
  if (!VALID_DECISIONS.has(dec)) throw makeError(`Invalid decision "${dec}". Allowed: ${[...VALID_DECISIONS].join(', ')}`, 400);
  if (!cKey && ids.length === 0) throw makeError('cluster_key or escalation_ids is required', 400);

  const now = nowIso();
  let matchedRows = [], resolvedCount = 0;
  runInImmediateTx(db, () => {
    let whereSql, whereParams;
    if (ids.length > 0) { whereSql = `status = 'open' AND escalation_id IN (${ids.map(() => '?').join(', ')})`; whereParams = ids; }
    else if (severity && VALID_SEVERITIES.has(severity)) { whereSql = "status = 'open' AND cluster_key = ? AND severity = ?"; whereParams = [cKey, severity]; }
    else { whereSql = "status = 'open' AND cluster_key = ?"; whereParams = [cKey]; }
    matchedRows = db.prepare(`SELECT escalation_id, cluster_key, title FROM v6_escalations WHERE ${whereSql}`).all(...whereParams);
    if (matchedRows.length > 0) {
      resolvedCount = Number(db.prepare(`UPDATE v6_escalations SET status = 'decided', decision = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE ${whereSql}`).run(dec, actor, cleanNote, now, ...whereParams)?.changes || 0);
    }
    if (resolvedCount > 0) {
      const prev = getGovState(db, 'human_decision_stats', { decisions: 0 });
      setGovState(db, 'human_decision_stats', { decisions: Number(prev?.decisions || 0) + 1 });
      syncRollupEscalationCounts(db, [...new Set(matchedRows.map((r) => r.cluster_key))]);
    }
  });

  let compiledInstitution = null;
  if (Boolean(compile_to_institution ?? compileToInstitution) && resolvedCount > 0 && cleanNote.length >= 8) {
    compiledInstitution = compileJudgment(db, {
      title: `Policy from cluster ${cKey || matchedRows[0]?.cluster_key}`, trigger_pattern: cKey || matchedRows[0]?.title || 'cluster-rule',
      executable_check: `gate:${dec}:${cKey || 'escalation'}`, rationale: cleanNote,
      tier: dec === 'reject' ? 'L1_hard_constraint' : 'L2_automated_check', source_decision_id: matchedRows[0]?.escalation_id || null, actor,
    });
  }
  logEvent(db, { eventType: 'v6.escalation.cluster_decided', actor, payload: { cluster_key: cKey || null, severity, decision: dec, resolved_count: resolvedCount } });
  return {
    ok: true, cluster_key: cKey || matchedRows[0]?.cluster_key || null, severity: severity || null, decision: dec, decided_by: actor,
    decision_note: cleanNote, resolved_count: resolvedCount, escalation_ids: matchedRows.map((r) => r.escalation_id),
    compiled_institution: compiledInstitution, metrics: computeEscalationMetrics(db),
  };
}

// ============================================================================
// 4. 3,000-Logical-Agent Hierarchical Fleet & O(clusters) Rollups + 409 Checkout
// ============================================================================

const formatWorkerRow = (r) => ({
  worker_id: r.worker_id, pool_tier: r.pool_tier, role: r.role, provider: r.provider, chief_id: r.chief_id || null,
  cluster_key: r.cluster_key, state: r.state, current_task_id: r.current_task_id || null,
  claim_version: Number(r.claim_version || 0), monthly_budget_usd: Number(r.monthly_budget_usd || 0),
  monthly_spent_usd: Number(r.monthly_spent_usd || 0), paused: Boolean(r.paused),
  wakeup_coalesced_count: Number(r.wakeup_coalesced_count || 0), last_wakeup_at: r.last_wakeup_at || null,
  last_heartbeat_at: r.last_heartbeat_at, meta: safeJsonParse(r.meta_json, {}), created_at: r.created_at, updated_at: r.updated_at,
});

function syncRollupEscalationCounts(db, clusterKeys = []) {
  if (!Array.isArray(clusterKeys) || clusterKeys.length === 0) return;
  const now = nowIso();
  const cnt = getPreparedStmt(db, "SELECT COUNT(*) AS c FROM v6_escalations WHERE status = 'open' AND cluster_key = ?");
  const upd = getPreparedStmt(db, 'UPDATE v6_fleet_rollups SET open_escalations = ?, updated_at = ? WHERE cluster_key = ?');
  for (const ck of clusterKeys) upd.run(Number(cnt.get(ck)?.c || 0), now, ck);
}

export function recomputeFleetRollups(db, { clusterKeys = null } = {}) {
  const now = nowIso();
  const escCounts = new Map(getPreparedStmt(db, "SELECT cluster_key, COUNT(*) AS cnt FROM v6_escalations WHERE status = 'open' GROUP BY cluster_key").all().map((r) => [r.cluster_key, Number(r.cnt || 0)]));
  const upsertStmt = getPreparedStmt(db, `INSERT INTO v6_fleet_rollups (cluster_key, total_workers, active_workers, idle_workers, paused_workers, error_workers, total_spent_usd, total_budget_usd, open_escalations, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cluster_key) DO UPDATE SET total_workers=excluded.total_workers, active_workers=excluded.active_workers, idle_workers=excluded.idle_workers,
      paused_workers=excluded.paused_workers, error_workers=excluded.error_workers, total_spent_usd=excluded.total_spent_usd,
      total_budget_usd=excluded.total_budget_usd, open_escalations=excluded.open_escalations, updated_at=excluded.updated_at`);
  const targetKeys = Array.isArray(clusterKeys) && clusterKeys.length > 0 ? [...new Set(clusterKeys.map((k) => String(k || 'default').trim() || 'default'))] : null;
  const sql = `SELECT cluster_key, COUNT(*) AS total_workers,
    SUM(CASE WHEN paused=0 AND state IN ('active','running') THEN 1 ELSE 0 END) AS active_workers,
    SUM(CASE WHEN paused=0 AND state='idle' THEN 1 ELSE 0 END) AS idle_workers,
    SUM(CASE WHEN paused=1 OR state='paused' THEN 1 ELSE 0 END) AS paused_workers,
    SUM(CASE WHEN paused=0 AND state='error' THEN 1 ELSE 0 END) AS error_workers,
    COALESCE(SUM(monthly_spent_usd), 0.0) AS total_spent_usd, COALESCE(SUM(monthly_budget_usd), 0.0) AS total_budget_usd
    FROM v6_logical_fleet ${targetKeys ? `WHERE cluster_key IN (${targetKeys.map(() => '?').join(', ')})` : ''} GROUP BY cluster_key`;
  const rows = targetKeys ? db.prepare(sql).all(...targetKeys) : getPreparedStmt(db, sql).all();
  const seen = new Set();
  for (const r of rows) {
    seen.add(r.cluster_key);
    upsertStmt.run(r.cluster_key, Number(r.total_workers || 0), Number(r.active_workers || 0), Number(r.idle_workers || 0), Number(r.paused_workers || 0), Number(r.error_workers || 0), round4(r.total_spent_usd), round4(r.total_budget_usd), escCounts.get(r.cluster_key) || 0, now);
  }
  if (targetKeys) {
    const del = getPreparedStmt(db, 'DELETE FROM v6_fleet_rollups WHERE cluster_key = ?');
    for (const k of targetKeys) if (!seen.has(k)) del.run(k);
  } else if (seen.size === 0) db.exec('DELETE FROM v6_fleet_rollups;');
  else db.prepare(`DELETE FROM v6_fleet_rollups WHERE cluster_key NOT IN (${[...seen].map(() => '?').join(', ')})`).run(...seen);
  return getPreparedStmt(db, 'SELECT * FROM v6_fleet_rollups ORDER BY total_workers DESC, cluster_key ASC').all();
}

function resolveWorkerTaskId(raw, existing) {
  const reqTask = raw?.current_task_id ?? raw?.currentTaskId ?? null;
  if (!existing) return reqTask;
  const hasTask = raw?.current_task_id !== undefined || raw?.currentTaskId !== undefined;
  const hasVer = raw?.expected_claim_version !== undefined || raw?.expectedClaimVersion !== undefined;
  const expVer = hasVer ? Number(raw?.expected_claim_version ?? raw?.expectedClaimVersion) : null;
  return (hasTask && hasVer && Number.isInteger(expVer) && expVer === Number(existing.claim_version)) ? reqTask : (existing.current_task_id ?? null);
}

export function upsertLogicalWorker(db, input = {}) {
  const workerId = String(input.workerId ?? input.worker_id ?? '').trim();
  if (!workerId) throw makeError('worker_id is required', 400);
  const poolTierRaw = String(input.poolTier ?? input.pool_tier ?? 'tier_b_logical').trim();
  const poolTier = VALID_POOL_TIERS.has(poolTierRaw) ? poolTierRaw : 'tier_b_logical';
  const role = String(input.role || 'specialist').trim(), provider = String(input.provider || 'codex').trim();
  const chiefId = input.chiefId ?? input.chief_id ?? null;
  const clusterKey = String(input.clusterKey ?? input.cluster_key ?? 'default').trim() || 'default';
  const budgetUsd = safeNonNegNum(input.monthlyBudgetUsd ?? input.monthly_budget_usd, 25.0);
  const spentUsd = round4(safeNonNegNum(input.monthlySpentUsd ?? input.monthly_spent_usd, 0.0));
  const overBudget = budgetUsd > 0 && spentUsd >= budgetUsd;
  const rawState = String(input.state || 'idle').trim().toLowerCase();
  const incomingMeta = input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta) ? input.meta : null;
  const now = nowIso();
  let finalState = 'idle';

  runInImmediateTx(db, () => {
    const existing = getPreparedStmt(db, 'SELECT worker_id, pool_tier, cluster_key, current_task_id, claim_version, paused, meta_json FROM v6_logical_fleet WHERE worker_id = ?').get(workerId);
    if (poolTier === 'tier_a_physical' && (!existing || existing.pool_tier !== 'tier_a_physical')) {
      const cap = getTierAWorktreeCap();
      const curTierA = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM v6_logical_fleet WHERE pool_tier = 'tier_a_physical'").get()?.c || 0);
      if (curTierA >= cap) throw makeError(`Tier-A physical worktree pool cap reached (${curTierA}/${cap}). Route additional workers to tier_b_logical.`, 409, { code: 'TIER_A_WORKTREE_CAP_EXCEEDED', cap, current: curTierA });
    }
    if (!existing) {
      const total = Number(getPreparedStmt(db, 'SELECT COUNT(*) AS c FROM v6_logical_fleet').get()?.c || 0);
      if (total >= MAX_LOGICAL_FLEET_SIZE) throw makeError(`Logical fleet cap reached (${total}/${MAX_LOGICAL_FLEET_SIZE}).`, 409, { code: 'LOGICAL_FLEET_CAP_EXCEEDED', cap: MAX_LOGICAL_FLEET_SIZE });
    }
    const existingMeta = existing ? safeJsonParse(existing.meta_json, {}) : {};
    const mergedMeta = incomingMeta ? { ...existingMeta, ...incomingMeta } : { ...existingMeta };
    const isOpPaused = Boolean(existing?.paused) && existingMeta.pause_source === 'operator';
    let paused = input.paused !== undefined ? (input.paused ? 1 : 0) : Number(existing?.paused || 0);
    if (isOpPaused && input.operatorOverride !== true) { paused = 1; mergedMeta.pause_source = 'operator'; }
    else if (overBudget) { paused = 1; if (!mergedMeta.pause_source) mergedMeta.pause_source = 'budget_cap'; }
    else if (input.paused === true && !mergedMeta.pause_source) mergedMeta.pause_source = String(input.pauseSource || 'operator');
    else if (paused === 0) delete mergedMeta.pause_source;
    finalState = paused ? 'paused' : (VALID_WORKER_STATES.has(rawState) ? rawState : 'idle');

    getPreparedStmt(db, `INSERT INTO v6_logical_fleet (worker_id, pool_tier, role, provider, chief_id, cluster_key, state, current_task_id, claim_version, monthly_budget_usd, monthly_spent_usd, paused, wakeup_coalesced_count, last_wakeup_at, last_heartbeat_at, meta_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET pool_tier=excluded.pool_tier, role=excluded.role, provider=excluded.provider, chief_id=excluded.chief_id,
        cluster_key=excluded.cluster_key, state=excluded.state, current_task_id=excluded.current_task_id, monthly_budget_usd=excluded.monthly_budget_usd,
        monthly_spent_usd=excluded.monthly_spent_usd, paused=excluded.paused, last_heartbeat_at=excluded.last_heartbeat_at, meta_json=excluded.meta_json, updated_at=excluded.updated_at`)
      .run(workerId, poolTier, role, provider, chiefId, clusterKey, finalState, resolveWorkerTaskId(input, existing), budgetUsd, spentUsd, paused, now, JSON.stringify(mergedMeta), now, now);
    const prev = existing?.cluster_key || null;
    recomputeFleetRollups(db, { clusterKeys: prev && prev !== clusterKey ? [prev, clusterKey] : [clusterKey] });
  });
  const formatted = formatWorkerRow(getPreparedStmt(db, 'SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(workerId));
  notifyV6HubEvent(db, 'v6.fleet.worker_upserted', { worker_id: workerId, cluster_key: clusterKey, state: finalState });
  return formatted;
}

export function heartbeatLogicalWorkersBatch(db, items = []) {
  const list = Array.isArray(items) ? items : (Array.isArray(items?.workers) ? items.workers : []);
  if (list.length === 0) return { processed: 0, inserted: 0, updated: 0, coalesced_wakeups: 0, auto_paused_budget: 0, clusters_refreshed: 0, duration_ms: 0 };
  if (list.length > MAX_LOGICAL_FLEET_SIZE) throw makeError(`Heartbeat batch size (${list.length}) exceeds maximum of ${MAX_LOGICAL_FLEET_SIZE}.`, 400, { code: 'BATCH_LIMIT_EXCEEDED', cap: MAX_LOGICAL_FLEET_SIZE });

  const startedAt = performance.now(), nowMs = Date.now(), now = new Date(nowMs).toISOString(), tierACap = getTierAWorktreeCap();
  let inserted = 0, updated = 0, coalescedWakeups = 0, autoPausedBudget = 0;
  const touched = new Set();

  runInImmediateTx(db, () => {
    let curTotal = Number(getPreparedStmt(db, 'SELECT COUNT(*) AS c FROM v6_logical_fleet').get()?.c || 0);
    let curTierA = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM v6_logical_fleet WHERE pool_tier = 'tier_a_physical'").get()?.c || 0);
    const sel = getPreparedStmt(db, 'SELECT worker_id, pool_tier, cluster_key, monthly_budget_usd, monthly_spent_usd, paused, wakeup_coalesced_count, last_wakeup_at, state, role, provider, chief_id, current_task_id, claim_version, meta_json FROM v6_logical_fleet WHERE worker_id = ?');
    const ins = getPreparedStmt(db, 'INSERT INTO v6_logical_fleet (worker_id, pool_tier, role, provider, chief_id, cluster_key, state, current_task_id, claim_version, monthly_budget_usd, monthly_spent_usd, paused, wakeup_coalesced_count, last_wakeup_at, last_heartbeat_at, meta_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const upd = getPreparedStmt(db, 'UPDATE v6_logical_fleet SET pool_tier=?, role=?, provider=?, chief_id=?, cluster_key=?, state=?, current_task_id=?, monthly_budget_usd=?, monthly_spent_usd=?, paused=?, wakeup_coalesced_count=?, last_wakeup_at=?, last_heartbeat_at=?, meta_json=?, updated_at=? WHERE worker_id=?');

    for (const raw of list) {
      const workerId = String(raw?.worker_id ?? raw?.workerId ?? '').trim();
      if (!workerId) continue;
      const ex = sel.get(workerId);
      const reqTier = String(raw?.pool_tier ?? raw?.poolTier ?? ex?.pool_tier ?? 'tier_b_logical').trim();
      const poolTier = VALID_POOL_TIERS.has(reqTier) ? reqTier : 'tier_b_logical';
      const clusterKey = String(raw?.cluster_key ?? raw?.clusterKey ?? ex?.cluster_key ?? 'default').trim() || 'default';
      const role = String(raw?.role ?? ex?.role ?? 'specialist').trim(), provider = String(raw?.provider ?? ex?.provider ?? 'codex').trim();
      const chiefId = raw?.chief_id ?? raw?.chiefId ?? ex?.chief_id ?? null;
      const currentTaskId = resolveWorkerTaskId(raw, ex);
      const budgetUsd = safeNonNegNum(raw?.monthly_budget_usd ?? raw?.monthlyBudgetUsd, ex ? safeNonNegNum(ex.monthly_budget_usd, 25.0) : 25.0);
      const exSpent = safeNonNegNum(ex?.monthly_spent_usd, 0);
      const hasAbs = raw?.monthly_spent_usd !== undefined || raw?.monthlySpentUsd !== undefined;
      const spentUsd = round4(Math.max(0, hasAbs ? safeNonNegNum(raw?.monthly_spent_usd ?? raw?.monthlySpentUsd, exSpent) : exSpent + safeNonNegNum(raw?.spent_delta_usd ?? raw?.spentDeltaUsd, 0)));

      const exMeta = ex ? safeJsonParse(ex.meta_json, {}) : {};
      const inMeta = raw?.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : null;
      const mergedMeta = inMeta ? { ...exMeta, ...inMeta } : { ...exMeta };
      let paused = raw?.paused !== undefined ? (raw.paused ? 1 : 0) : Number(ex?.paused || 0);
      if (Boolean(ex?.paused) && exMeta.pause_source === 'operator') {
        paused = 1; mergedMeta.pause_source = 'operator'; if (exMeta.pause_reason) mergedMeta.pause_reason = exMeta.pause_reason;
      } else if (budgetUsd > 0 && spentUsd >= budgetUsd) {
        if (!paused) autoPausedBudget += 1;
        paused = 1; mergedMeta.pause_source = mergedMeta.pause_source || 'budget_cap';
      } else if (paused === 0 && mergedMeta.pause_source === 'budget_cap') delete mergedMeta.pause_source;

      const reqState = String(raw?.state ?? ex?.state ?? 'idle').trim().toLowerCase();
      const state = paused ? 'paused' : (VALID_WORKER_STATES.has(reqState) ? reqState : 'idle');
      let coalescedCount = Number(ex?.wakeup_coalesced_count || 0), lastWakeupAt = ex?.last_wakeup_at || null;
      if (raw?.wakeup) {
        const lastMs = lastWakeupAt ? Date.parse(lastWakeupAt) : NaN;
        if (Number.isFinite(lastMs) && (nowMs - lastMs) < WAKEUP_COALESCE_WINDOW_MS) { coalescedCount += 1; coalescedWakeups += 1; }
        else lastWakeupAt = now;
      }
      const metaJson = JSON.stringify(mergedMeta);
      if (!ex) {
        if (curTotal >= MAX_LOGICAL_FLEET_SIZE) throw makeError(`Logical fleet cap reached (${curTotal}/${MAX_LOGICAL_FLEET_SIZE})`, 409, { code: 'LOGICAL_FLEET_CAP_EXCEEDED' });
        if (poolTier === 'tier_a_physical') {
          if (curTierA >= tierACap) throw makeError(`Tier-A physical cap reached (${curTierA}/${tierACap})`, 409, { code: 'TIER_A_WORKTREE_CAP_EXCEEDED' });
          curTierA += 1;
        }
        ins.run(workerId, poolTier, role, provider, chiefId, clusterKey, state, currentTaskId, budgetUsd, spentUsd, paused, coalescedCount, lastWakeupAt, now, metaJson, now, now);
        curTotal += 1; inserted += 1;
      } else {
        if (poolTier === 'tier_a_physical' && ex.pool_tier !== 'tier_a_physical') {
          if (curTierA >= tierACap) throw makeError(`Tier-A physical cap reached (${curTierA}/${tierACap})`, 409, { code: 'TIER_A_WORKTREE_CAP_EXCEEDED' });
          curTierA += 1;
        } else if (poolTier !== 'tier_a_physical' && ex.pool_tier === 'tier_a_physical') curTierA = Math.max(0, curTierA - 1);
        if (ex.cluster_key && ex.cluster_key !== clusterKey) touched.add(ex.cluster_key);
        upd.run(poolTier, role, provider, chiefId, clusterKey, state, currentTaskId, budgetUsd, spentUsd, paused, coalescedCount, lastWakeupAt, now, metaJson, now, workerId);
        updated += 1;
      }
      touched.add(clusterKey);
    }
    if (touched.size > 0) recomputeFleetRollups(db, { clusterKeys: [...touched] });
  });
  const summary = { processed: inserted + updated, inserted, updated, coalesced_wakeups: coalescedWakeups, auto_paused_budget: autoPausedBudget, clusters_refreshed: touched.size, duration_ms: Number((performance.now() - startedAt).toFixed(2)) };
  notifyV6HubEvent(db, 'v6.fleet.heartbeat_batch', { processed: summary.processed, clusters_refreshed: summary.clusters_refreshed });
  return summary;
}

export function checkoutLogicalTaskAtomic(db, { workerId, worker_id = undefined, taskId, task_id = undefined, expectedClaimVersion, expected_claim_version = undefined } = {}) {
  const wId = String(worker_id ?? workerId ?? '').trim(), tId = String(task_id ?? taskId ?? '').trim();
  const expVer = Number(expected_claim_version ?? expectedClaimVersion);
  if (!wId) throw makeError('worker_id is required', 400);
  if (!tId) throw makeError('task_id is required', 400);
  if (!Number.isInteger(expVer) || expVer < 0) throw makeError('expected_claim_version must be a non-negative integer', 400);
  const now = nowIso();
  runInImmediateTx(db, () => {
    if (readStrictGlobalPause(db).paused) throw makeError('Global fleet pause is active; checkout rejected.', 409, { code: 'GLOBAL_FLEET_PAUSED' });
    const ex = getPreparedStmt(db, 'SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
    if (!ex) throw makeError(`Logical worker not found: ${wId}`, 404);
    if (ex.paused || (ex.monthly_budget_usd > 0 && ex.monthly_spent_usd >= ex.monthly_budget_usd)) {
      throw makeError(`Worker "${wId}" is paused or has exhausted monthly budget.`, 409, { code: 'WORKER_PAUSED_OR_OVER_BUDGET' });
    }
    const res = getPreparedStmt(db, `UPDATE v6_logical_fleet SET current_task_id=?, state='active', claim_version=claim_version+1, last_heartbeat_at=?, updated_at=?
      WHERE worker_id=? AND claim_version=? AND paused=0 AND (monthly_budget_usd<=0 OR monthly_spent_usd<monthly_budget_usd)`).run(tId, now, now, wId, expVer);
    if (Number(res?.changes || 0) !== 1) {
      const latest = getPreparedStmt(db, 'SELECT claim_version, current_task_id FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
      throw makeError(`Atomic checkout conflict on worker "${wId}": expected claim_version ${expVer}, current is ${latest?.claim_version}.`, 409, {
        code: 'CHECKOUT_CONFLICT', worker_id: wId, expected_claim_version: expVer, current_claim_version: Number(latest?.claim_version ?? -1), current_task_id: latest?.current_task_id || null,
      });
    }
    recomputeFleetRollups(db, { clusterKeys: [ex.cluster_key] });
  });
  logEvent(db, { taskId: tId, eventType: 'v6.fleet.checkout', actor: wId, payload: { worker_id: wId, task_id: tId, claim_version: expVer + 1 } });
  return { ok: true, worker_id: wId, task_id: tId, previous_claim_version: expVer, claim_version: expVer + 1, state: 'active', checked_out_at: now };
}

export function pauseLogicalWorker(db, { workerId, worker_id = undefined, paused = true, reason = '', pauseSource = 'operator' } = {}) {
  const wId = String(worker_id ?? workerId ?? '').trim();
  if (!wId) throw makeError('worker_id is required', 400);
  const nextPaused = paused ? 1 : 0, now = nowIso();
  let updated = null;
  runInImmediateTx(db, () => {
    const ex = getPreparedStmt(db, 'SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
    if (!ex) throw makeError(`Logical worker not found: ${wId}`, 404);
    const meta = safeJsonParse(ex.meta_json, {});
    meta.pause_reason = String(reason || (nextPaused ? 'Paused by operator' : 'Resumed by operator'));
    if (nextPaused) meta.pause_source = String(pauseSource || 'operator'); else delete meta.pause_source;
    getPreparedStmt(db, 'UPDATE v6_logical_fleet SET paused=?, state=?, meta_json=?, updated_at=? WHERE worker_id=?').run(nextPaused, nextPaused ? 'paused' : 'idle', JSON.stringify(meta), now, wId);
    recomputeFleetRollups(db, { clusterKeys: [ex.cluster_key] });
    updated = getPreparedStmt(db, 'SELECT * FROM v6_logical_fleet WHERE worker_id = ?').get(wId);
  });
  notifyV6HubEvent(db, 'v6.fleet.worker_paused', { worker_id: wId, paused: Boolean(nextPaused) });
  return formatWorkerRow(updated);
}

export function getFleetOverview(db) {
  const t0 = performance.now();
  const clusters = getPreparedStmt(db, 'SELECT * FROM v6_fleet_rollups ORDER BY total_workers DESC, cluster_key ASC').all();
  const tierACount = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM v6_logical_fleet WHERE pool_tier = 'tier_a_physical'").get()?.c || 0);
  const queryMs = Number((performance.now() - t0).toFixed(3));
  const sum = { total: 0, active: 0, idle: 0, paused: 0, error: 0, spent: 0, budget: 0, esc: 0 };
  for (const c of clusters) {
    sum.total += Number(c.total_workers || 0); sum.active += Number(c.active_workers || 0); sum.idle += Number(c.idle_workers || 0);
    sum.paused += Number(c.paused_workers || 0); sum.error += Number(c.error_workers || 0);
    sum.spent += Number(c.total_spent_usd || 0); sum.budget += Number(c.total_budget_usd || 0); sum.esc += Number(c.open_escalations || 0);
  }
  const idleRatio = sum.total > 0 ? round4(sum.idle / sum.total) : 0;
  return {
    generated_at: nowIso(), query_ms: queryMs, complexity: 'O(clusters)',
    total_workers: sum.total, active_workers: sum.active, idle_workers: sum.idle, paused_workers: sum.paused, error_workers: sum.error,
    rational_idle_ratio: idleRatio, rational_idle_pct: Number((idleRatio * 100).toFixed(1)),
    tier_a_physical_count: tierACount, tier_a_worktree_cap: getTierAWorktreeCap(),
    tier_b_logical_count: Math.max(0, sum.total - tierACount), max_logical_fleet_size: MAX_LOGICAL_FLEET_SIZE,
    total_spent_usd: round4(sum.spent), total_budget_usd: round4(sum.budget),
    budget_utilization_pct: sum.budget > 0 ? Number(((sum.spent / sum.budget) * 100).toFixed(2)) : 0,
    open_escalations: sum.esc, cluster_count: clusters.length,
    governance_tier: evaluateGovernanceTier({ agentCount: Math.max(1, sum.total) }),
    clusters: clusters.map((c) => ({
      cluster_key: c.cluster_key, total_workers: Number(c.total_workers || 0), active_workers: Number(c.active_workers || 0),
      idle_workers: Number(c.idle_workers || 0), paused_workers: Number(c.paused_workers || 0), error_workers: Number(c.error_workers || 0),
      rational_idle_ratio: Number(c.total_workers || 0) > 0 ? round4(Number(c.idle_workers || 0) / Number(c.total_workers || 1)) : 0,
      total_spent_usd: Number(c.total_spent_usd || 0), total_budget_usd: Number(c.total_budget_usd || 0),
      open_escalations: Number(c.open_escalations || 0), updated_at: c.updated_at,
    })),
  };
}

export function listLogicalWorkers(db, { clusterKey = null, poolTier = null, state = null, chiefId = null, limit = 100, offset = 0 } = {}) {
  const { where, params } = buildWhere([['cluster_key', clusterKey], ['pool_tier', poolTier], ['state', state], ['chief_id', chiefId]]);
  const cap = clampInt(limit, 1, 500, 100), skip = Math.max(0, Number(offset) || 0);
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM v6_logical_fleet ${where}`).get(...params)?.c || 0);
  const rows = db.prepare(`SELECT * FROM v6_logical_fleet ${where} ORDER BY CASE pool_tier WHEN 'tier_a_physical' THEN 0 ELSE 1 END ASC, CASE role WHEN 'chief' THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT ? OFFSET ?`).all(...params, cap, skip);
  return { total, limit: cap, offset: skip, workers: rows.map(formatWorkerRow) };
}

// ============================================================================
// 5. Blind-Room Isolation, 4-Tier Truth Ladder, Review Breaker & Best-of-N Arena
// ============================================================================

function formatArenaRow(r, { revealBlind = false } = {}) {
  const rawCands = safeJsonParse(r.candidates_json, []), verifications = safeJsonParse(r.verifications_json, []);
  const reviewRounds = safeJsonParse(r.review_rounds_json, []), taintWarnings = safeJsonParse(r.taint_warnings_json, []);
  const isBlind = (r.status === 'collecting' || r.status === 'open') && !revealBlind;
  const lastRound = reviewRounds[reviewRounds.length - 1] || null;
  return {
    arena_id: r.arena_id, title: r.title, spec_summary: r.spec_summary, context_policy: r.context_policy, risk_level: r.risk_level,
    max_review_rounds: Number(r.max_review_rounds || 2), current_round: Number(r.current_round || 0), status: r.status, blind_masked: isBlind,
    candidates: isBlind ? rawCands.map((c) => ({ candidate_id: c.candidate_id, blind_token: c.blind_token, masked: true, submitted_at: c.submitted_at })) : rawCands,
    candidate_count: rawCands.length, verifications, review_rounds: reviewRounds,
    breaker_status: lastRound?.breaker_status || 'open', winner_candidate_id: r.winner_candidate_id || null,
    falsified_reason: r.falsified_reason || null, taint_warnings: taintWarnings,
    budget_cap_usd: Number(r.budget_cap_usd || 0), spent_usd: Number(r.spent_usd || 0), created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function createArenaRun(db, input = {}) {
  const title = String(input.title || '').trim(), specSummary = String(input.specSummary ?? input.spec_summary ?? '').trim();
  if (!title) throw makeError('Arena title is required', 400);
  if (!specSummary) throw makeError('spec_summary is required', 400);
  const arenaId = String(input.arenaId ?? input.arena_id ?? `arena_${randomBytes(6).toString('hex')}`).trim();
  const contextPolicy = String(input.contextPolicy ?? input.context_policy ?? 'blind_isolated').trim();
  const riskLevel = normalizeRiskLevel(input.riskLevel ?? input.risk_level ?? 'medium');
  const maxReviewRounds = clampInt(safeNonNegNum(input.maxReviewRounds ?? input.max_review_rounds, 2) || 2, 1, 5, 2);
  const budgetCapUsd = round4(safeNonNegNum(input.budgetCapUsd ?? input.budget_cap_usd, 5.0));
  const now = nowIso();
  getPreparedStmt(db, `INSERT INTO v6_arena_runs (arena_id, title, spec_summary, context_policy, risk_level, max_review_rounds, current_round, status, candidates_json, verifications_json, review_rounds_json, winner_candidate_id, falsified_reason, taint_warnings_json, budget_cap_usd, spent_usd, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 'collecting', '[]', '[]', '[]', NULL, NULL, '[]', ?, 0.0, ?, ?)`)
    .run(arenaId, title, specSummary, contextPolicy, riskLevel, maxReviewRounds, budgetCapUsd, now, now);
  logEvent(db, { eventType: 'v6.arena.created', actor: String(input.actor || 'operator'), payload: { arena_id: arenaId, context_policy: contextPolicy, max_review_rounds: maxReviewRounds } });
  return formatArenaRow(getPreparedStmt(db, 'SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(arenaId));
}

export function submitBlindCandidate(db, input = {}) {
  const arenaId = String(input.arenaId ?? input.arena_id ?? '').trim(), summary = String(input.summary || '').trim();
  if (!arenaId) throw makeError('arena_id is required', 400);
  if (!summary) throw makeError('Candidate summary is required', 400);
  const costUsd = round4(safeNonNegNum(input.costUsd ?? input.cost_usd, 0));
  const candidateId = String(input.candidateId ?? input.candidate_id ?? `cand_${randomBytes(5).toString('hex')}`).trim();
  const agentId = String(input.agentId ?? input.agent_id ?? 'agent').trim();
  const model = String(input.model || agentId).trim(), modelFamily = inferCanonicalModelFamily(model, agentId);
  const patchRef = String(input.patchRef ?? input.patch_ref ?? '').trim(), blindToken = `bld_${randomBytes(12).toString('hex')}`;
  const rawPh = Array.isArray(input.premiseHashes ?? input.premise_hashes) ? (input.premiseHashes ?? input.premise_hashes).map((h) => String(h).trim()).filter(Boolean) : [];
  const rawP = Array.isArray(input.premises) ? input.premises.map((p) => sha256Hex(String(p).trim().toLowerCase()).slice(0, 16)) : [];
  const premiseHashes = [...new Set([...rawPh, ...rawP])];
  const summaryTaint = tagDataTaint({ content: summary, sourceKind: 'workspace_untrusted' });

  const result = runInImmediateTx(db, () => {
    const row = getPreparedStmt(db, 'SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(arenaId);
    if (!row) throw makeError(`Arena run not found: ${arenaId}`, 404);
    if (row.status !== 'collecting' && row.status !== 'open') throw makeError(`Arena "${arenaId}" is in status "${row.status}" and no longer accepts candidates.`, 409, { code: 'ARENA_CLOSED_FOR_CANDIDATES', status: row.status });
    const nextSpent = round4(safeNonNegNum(row.spent_usd, 0) + costUsd), cap = safeNonNegNum(row.budget_cap_usd, 0);
    if (cap > 0 && nextSpent > cap) throw makeError(`Arena budget cap exceeded ($${nextSpent} > $${cap}).`, 409, { code: 'ARENA_BUDGET_EXCEEDED', spent_usd: nextSpent, budget_cap_usd: cap });

    const candidates = safeJsonParse(row.candidates_json, []), taintWarnings = safeJsonParse(row.taint_warnings_json, []);
    const now = nowIso();
    for (const ph of premiseHashes) {
      const overlap = candidates.filter((c) => Array.isArray(c.premise_hashes) && c.premise_hashes.includes(ph)).map((c) => c.candidate_id);
      if (overlap.length > 0) taintWarnings.push({ code: 'correlated_premise_risk', severity: 'warn', premise_hash: ph, candidate_ids: [...overlap, candidateId], detail: 'Multiple blind candidates cite an identical premise hash; correlated errors may masquerade as independent agreement.', detected_at: now });
    }
    if (summaryTaint.injection_detected) taintWarnings.push({ code: 'candidate_taint_findings', severity: 'high', candidate_id: candidateId, findings: summaryTaint.findings, detected_at: now });
    candidates.push({ candidate_id: candidateId, blind_token: blindToken, agent_id: agentId, model, model_family: modelFamily, summary, patch_ref: patchRef || null, premise_hashes: premiseHashes, cost_usd: costUsd, submitted_at: now });
    getPreparedStmt(db, "UPDATE v6_arena_runs SET status='collecting', candidates_json=?, taint_warnings_json=?, spent_usd=?, updated_at=? WHERE arena_id=?")
      .run(JSON.stringify(candidates), JSON.stringify(taintWarnings), nextSpent, now, arenaId);
    return { arena_id: arenaId, candidate_id: candidateId, blind_token: blindToken, status: 'collecting', peer_submissions_masked: true, peer_count: candidates.length - 1, total_candidates: candidates.length, spent_usd: nextSpent, taint_warnings: taintWarnings };
  });
  notifyV6HubEvent(db, 'v6.arena.candidate_submitted', { arena_id: arenaId, candidate_id: candidateId });
  return result;
}

export function verifyTruthLadder(db, { arenaId, arena_id = undefined, verifications = [] } = {}) {
  const id = String(arena_id ?? arenaId ?? '').trim();
  if (!id) throw makeError('arena_id is required', 400);
  const incoming = Array.isArray(verifications) ? verifications : [], now = nowIso();
  const out = runInImmediateTx(db, () => {
    const row = getPreparedStmt(db, 'SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(id);
    if (!row) throw makeError(`Arena run not found: ${id}`, 404);
    if (row.status === 'falsified' || row.status === 'finalized') throw makeError(`Arena "${id}" is in terminal status "${row.status}" and cannot be verified.`, 409, { code: 'ARENA_TERMINAL_STATUS', status: row.status });
    const candidates = safeJsonParse(row.candidates_json, []), candMap = new Map(candidates.map((c) => [c.candidate_id, c]));
    const taintWarnings = safeJsonParse(row.taint_warnings_json, []), accepted = [], rejected = [];

    for (const v of incoming) {
      const cid = String(v?.candidate_id ?? v?.candidateId ?? '').trim(), tier = String(v?.tier || '').trim(), cand = candMap.get(cid);
      if (!cand) { rejected.push({ ...v, rejected: true, rejection_reason: 'unknown_candidate' }); continue; }
      if (!Object.hasOwn(TRUTH_LADDER_WEIGHTS, tier)) { rejected.push({ ...v, rejected: true, rejection_reason: 'invalid_truth_tier' }); continue; }
      const judgeModel = String(v?.judge_model ?? v?.judgeModel ?? '').trim();
      const judgeAgent = String(v?.judge_agent ?? v?.judgeAgent ?? v?.verifier_agent ?? v?.verifierAgent ?? '').trim();
      const judgeFamily = inferCanonicalModelFamily(judgeModel, judgeAgent);
      const candFamily = inferCanonicalModelFamily(cand.model, cand.agent_id);
      if (tier === 'T2_cross_family_blind' && (!judgeFamily || judgeFamily === 'unknown' || judgeFamily === candFamily || judgeFamily === cand.model_family)) {
        rejected.push({ candidate_id: cid, tier, judge_model: judgeModel || judgeAgent || null, judge_family: judgeFamily || 'unknown', candidate_family: candFamily, rejected: true, rejection_reason: 'same_family_self_judging_rejected', effective_weight: 0, verified_at: now });
        taintWarnings.push({ code: 'same_family_judge_rejected', severity: 'warn', candidate_id: cid, candidate_family: candFamily, judge_family: judgeFamily || 'unknown', detail: 'Rejected T2 cross-family blind evaluation from the same model family (arXiv:2604.06996).', detected_at: now });
        continue;
      }
      const weight = TRUTH_LADDER_WEIGHTS[tier], passed = Boolean(v?.passed);
      const score = v?.score !== undefined ? Math.min(1, safeNonNegNum(v.score, 0)) : (passed ? 1 : 0);
      accepted.push({
        verification_id: `ver_${randomBytes(5).toString('hex')}`, candidate_id: cid, tier, weight, passed, score,
        weighted_points: passed ? Number((weight * score).toFixed(2)) : 0, judge_model: judgeModel || judgeAgent || null,
        judge_family: judgeFamily || null, evidence_ref: v?.evidence_ref ?? v?.evidenceRef ?? null, detail: String(v?.detail || '').trim(), verified_at: now,
      });
    }

    const allVer = [...safeJsonParse(row.verifications_json, []), ...accepted];
    const scoreMap = new Map(candidates.map((c) => [c.candidate_id, {
      candidate_id: c.candidate_id, blind_token: c.blind_token, agent_id: c.agent_id, model: c.model,
      model_family: inferCanonicalModelFamily(c.model, c.agent_id), total_points: 0, tier_points: {},
      t0_passed: false, t0_failed: false, highest_passed_tier: null, highest_tier_rank: 0, verification_count: 0,
    }]));
    for (const v of allVer) {
      if (v.kind === 'falsification') continue;
      const e = scoreMap.get(v.candidate_id);
      if (!e) continue;
      e.verification_count += 1;
      const clamped = Math.min(Number(TRUTH_LADDER_WEIGHTS[v.tier] || 0), safeNonNegNum(v.weighted_points, 0));
      if (clamped > Number(e.tier_points[v.tier] || 0)) e.tier_points[v.tier] = Number(clamped.toFixed(2));
      if (v.tier === 'T0_deterministic') { if (v.passed) e.t0_passed = true; else e.t0_failed = true; }
      if (v.passed && (TRUTH_TIER_RANK[v.tier] || 0) > e.highest_tier_rank) { e.highest_tier_rank = TRUTH_TIER_RANK[v.tier]; e.highest_passed_tier = v.tier; }
    }
    for (const e of scoreMap.values()) e.total_points = Number(Object.values(e.tier_points).reduce((a, p) => a + Number(p || 0), 0).toFixed(2));
    const leaderboard = [...scoreMap.values()].sort((a, b) => {
      const ag = a.t0_failed ? 0 : (a.t0_passed ? 2 : 1), bg = b.t0_failed ? 0 : (b.t0_passed ? 2 : 1);
      return (bg - ag) || (b.total_points - a.total_points) || (b.highest_tier_rank - a.highest_tier_rank);
    });
    const top = leaderboard[0];
    const winnerId = top && !top.t0_failed && top.total_points > 0 ? top.candidate_id : null;
    getPreparedStmt(db, "UPDATE v6_arena_runs SET status='verified', verifications_json=?, winner_candidate_id=?, taint_warnings_json=?, updated_at=? WHERE arena_id=?")
      .run(JSON.stringify(allVer), winnerId, JSON.stringify(taintWarnings), now, id);
    return { arena_id: id, status: 'verified', winner_candidate_id: winnerId, leaderboard, accepted_verifications: accepted, rejected_verifications: rejected, taint_warnings: taintWarnings };
  });
  logEvent(db, { eventType: 'v6.arena.verified', actor: 'truth-ladder', payload: { arena_id: id, winner_candidate_id: out.winner_candidate_id, accepted: out.accepted_verifications.length, rejected: out.rejected_verifications.length } });
  return out;
}

export function recordReviewRound(db, { arenaId, arena_id = undefined, reviewerActor = 'reviewer', reviewer_actor = undefined, reviewerFamily = null, reviewer_family = undefined, criticalHighFound = 0, critical_high_found = undefined, mediumLowFound = 0, medium_low_found = undefined, notes = '' } = {}) {
  const id = String(arena_id ?? arenaId ?? '').trim();
  if (!id) throw makeError('arena_id is required', 400);
  const critHigh = Math.round(safeNonNegNum(critical_high_found ?? criticalHighFound, 0));
  const medLow = Math.round(safeNonNegNum(medium_low_found ?? mediumLowFound, 0));
  const actor = String(reviewer_actor ?? reviewerActor ?? 'reviewer').trim();
  const result = runInImmediateTx(db, () => {
    const row = getPreparedStmt(db, 'SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(id);
    if (!row) throw makeError(`Arena run not found: ${id}`, 404);
    const nextRound = Number(row.current_round || 0) + 1, maxRounds = Math.max(1, Number(row.max_review_rounds || 2));
    const tripped = critHigh === 0 || nextRound >= maxRounds;
    const breakerStatus = tripped ? 'stopped_diminishing_returns' : 'continue_review';
    const breakerReason = critHigh === 0 ? 'zero_critical_high_findings' : (nextRound >= maxRounds ? 'max_review_rounds_reached' : 'critical_high_findings_open');
    const recommendation = tripped ? 'merge_now' : 'fix_and_reverify';
    const reviewRounds = safeJsonParse(row.review_rounds_json, []), now = nowIso();
    reviewRounds.push({ round: nextRound, reviewer_actor: actor, reviewer_family: reviewer_family ?? reviewerFamily ?? inferCanonicalModelFamily('', actor), critical_high_found: critHigh, medium_low_found: medLow, notes: String(notes || '').trim(), breaker_status: breakerStatus, breaker_reason: breakerReason, recommendation, recorded_at: now });
    const nextStatus = row.status === 'falsified' ? 'falsified' : (tripped ? 'ready_to_merge' : row.status);
    getPreparedStmt(db, 'UPDATE v6_arena_runs SET current_round=?, review_rounds_json=?, status=?, updated_at=? WHERE arena_id=?').run(nextRound, JSON.stringify(reviewRounds), nextStatus, now, id);
    return { arena_id: id, current_round: nextRound, max_review_rounds: maxRounds, critical_high_found: critHigh, medium_low_found: medLow, breaker_status: breakerStatus, breaker_reason: breakerReason, recommendation, status: nextStatus, review_rounds: reviewRounds };
  });
  logEvent(db, { eventType: 'v6.arena.review_round', actor, payload: { arena_id: id, round: result.current_round, critical_high_found: critHigh, breaker_status: result.breaker_status } });
  return result;
}

export function falsifyArenaConsensus(db, { arenaId, arena_id = undefined, reason = '', counterEvidenceRef = '', counter_evidence_ref = undefined, actor = 'verifier' } = {}) {
  const id = String(arena_id ?? arenaId ?? '').trim(), cleanReason = String(reason || '').trim();
  const ref = String(counter_evidence_ref ?? counterEvidenceRef ?? '').trim();
  if (!id) throw makeError('arena_id is required', 400);
  if (cleanReason.length < 8) throw makeError('Counter-evidence falsification reason (>= 8 chars) is required', 400);
  const result = runInImmediateTx(db, () => {
    const row = getPreparedStmt(db, 'SELECT * FROM v6_arena_runs WHERE arena_id = ?').get(id);
    if (!row) throw makeError(`Arena run not found: ${id}`, 404);
    const now = nowIso();
    const receiptPayload = { arena_id: id, overturned_winner_id: row.winner_candidate_id || null, reason: cleanReason, counter_evidence_ref: ref, actor: String(actor || 'verifier').trim(), falsified_at: now };
    const receiptSha = sha256Hex(canonicalStringify(receiptPayload));
    const verifications = safeJsonParse(row.verifications_json, []);
    verifications.push({ kind: 'falsification', ...receiptPayload, receipt_sha256: receiptSha });
    getPreparedStmt(db, "UPDATE v6_arena_runs SET winner_candidate_id=NULL, falsified_reason=?, status='falsified', verifications_json=?, updated_at=? WHERE arena_id=?")
      .run(cleanReason, JSON.stringify(verifications), now, id);
    return { ...receiptPayload, status: 'falsified', winner_candidate_id: null, receipt_sha256: receiptSha };
  });
  logEvent(db, { eventType: 'v6.arena.falsified', actor: result.actor, payload: { arena_id: id, overturned_winner_id: result.overturned_winner_id, receipt_sha256: result.receipt_sha256 } });
  return result;
}

export function listArenaRuns(db, { status = null, limit = 50, revealBlind = false } = {}) {
  const { where, params } = buildWhere([['status', status && status !== 'all' ? status : null]]);
  return getPreparedStmt(db, `SELECT * FROM v6_arena_runs ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, clampInt(limit, 1, 200, 50)).map((r) => formatArenaRow(r, { revealBlind }));
}

// ============================================================================
// 6. Grok Bot Primitives (War Rooms, Routines, Microapps) & Prompt Cache FinOps
// ============================================================================

function formatWarRoomRow(r) {
  const artifacts = safeJsonParse(r.artifacts_json, []), participants = safeJsonParse(r.participants_json, []);
  const slotCounts = { spec: 0, patch: 0, test_report: 0, audit: 0, decision: 0 };
  for (const a of artifacts) if (Object.hasOwn(slotCounts, a.slot)) slotCounts[a.slot] += 1;
  return { war_room_id: r.war_room_id, title: r.title, chief_id: r.chief_id || null, governance_tier: r.governance_tier, status: r.status, context_mode: r.context_mode, artifacts, participants, slot_counts: slotCounts, created_at: r.created_at, updated_at: r.updated_at };
}

export function createWarRoom(db, input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw makeError('War room title is required', 400);
  const warRoomId = String(input.warRoomId ?? input.war_room_id ?? `wr_${randomBytes(6).toString('hex')}`).trim();
  const govRaw = String(input.governanceTier ?? input.governance_tier ?? 'tier_2_risk_gated').trim();
  const participants = Array.isArray(input.participants) ? [...new Set(input.participants.map((p) => String(p).trim()).filter(Boolean))] : [];
  const now = nowIso();
  getPreparedStmt(db, "INSERT INTO v6_war_rooms (war_room_id, title, chief_id, governance_tier, status, context_mode, artifacts_json, participants_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, '[]', ?, ?, ?)")
    .run(warRoomId, title, input.chiefId ?? input.chief_id ?? null, GOVERNANCE_TIERS.includes(govRaw) ? govRaw : 'tier_2_risk_gated', String(input.contextMode ?? input.context_mode ?? 'file_handoff').trim() || 'file_handoff', JSON.stringify(participants), now, now);
  const formatted = formatWarRoomRow(getPreparedStmt(db, 'SELECT * FROM v6_war_rooms WHERE war_room_id = ?').get(warRoomId));
  notifyV6HubEvent(db, 'v6.war_room.created', { war_room_id: warRoomId, title });
  return formatted;
}

export function postWarRoomArtifact(db, input = {}) {
  const warRoomId = String(input.warRoomId ?? input.war_room_id ?? '').trim(), slot = String(input.slot || '').trim().toLowerCase();
  if (!warRoomId) throw makeError('war_room_id is required', 400);
  if (!VALID_ARTIFACT_SLOTS.has(slot)) throw makeError(`Invalid artifact slot "${slot}". Allowed: ${[...VALID_ARTIFACT_SLOTS].join(', ')}`, 400);
  const author = String(input.author || 'agent').trim(), filePath = String(input.filePath ?? input.file_path ?? '').trim(), summary = String(input.summary || '').trim();
  const result = runInImmediateTx(db, () => {
    const row = getPreparedStmt(db, 'SELECT * FROM v6_war_rooms WHERE war_room_id = ?').get(warRoomId);
    if (!row) throw makeError(`War room not found: ${warRoomId}`, 404);
    const artifacts = safeJsonParse(row.artifacts_json, []), participants = safeJsonParse(row.participants_json, []), now = nowIso();
    const artifact = {
      artifact_id: `art_${randomBytes(5).toString('hex')}`, slot, title: String(input.title || `${slot} artifact`).trim(),
      file_path: filePath || null, summary, content_sha256: String(input.contentSha256 ?? input.content_sha256 ?? sha256Hex(`${slot}:${filePath}:${summary}`)).trim(),
      author, meta: input.meta && typeof input.meta === 'object' ? input.meta : {}, created_at: now,
    };
    artifacts.push(artifact);
    if (author && !participants.includes(author)) participants.push(author);
    getPreparedStmt(db, 'UPDATE v6_war_rooms SET artifacts_json=?, participants_json=?, updated_at=? WHERE war_room_id=?')
      .run(JSON.stringify(artifacts), JSON.stringify(participants), now, warRoomId);
    return { war_room_id: warRoomId, artifact, total_artifacts: artifacts.length, slots_present: [...new Set(artifacts.map((a) => a.slot))] };
  });
  logEvent(db, { eventType: 'v6.war_room.artifact_posted', actor: author, payload: { war_room_id: warRoomId, slot, artifact_id: result.artifact.artifact_id } });
  return result;
}

export function listWarRooms(db, { status = null, limit = 50 } = {}) {
  const { where, params } = buildWhere([['status', status && status !== 'all' ? status : null]]);
  return getPreparedStmt(db, `SELECT * FROM v6_war_rooms ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, clampInt(limit, 1, 200, 50)).map(formatWarRoomRow);
}

function formatRoutineRow(r) {
  const cap = Number(r.budget_cap_usd || 0), spent = Number(r.spent_usd || 0);
  return {
    routine_id: r.routine_id, title: r.title, trigger_mode: r.trigger_mode, event_filter: r.event_filter, cron_expr: r.cron_expr,
    coalesce_window_ms: Number(r.coalesce_window_ms || 15000), budget_cap_usd: cap, spent_usd: spent,
    remaining_budget_usd: cap > 0 ? round4(Math.max(0, cap - spent)) : null, action_payload: safeJsonParse(r.action_payload_json, {}),
    paused: Boolean(r.paused), fire_count: Number(r.fire_count || 0), coalesced_skips: Number(r.coalesced_skips || 0),
    last_fired_at: r.last_fired_at || null, created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function saveRoutine(db, input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw makeError('Routine title is required', 400);
  const mode = String(input.triggerMode ?? input.trigger_mode ?? 'event').trim().toLowerCase();
  if (mode !== 'event' && mode !== 'cron') throw makeError('trigger_mode must be "event" or "cron"', 400);
  const routineId = String(input.routineId ?? input.routine_id ?? `rtn_${randomBytes(6).toString('hex')}`).trim(), now = nowIso();
  getPreparedStmt(db, `INSERT INTO v6_routines (routine_id, title, trigger_mode, event_filter, cron_expr, coalesce_window_ms, budget_cap_usd, spent_usd, action_payload_json, paused, fire_count, coalesced_skips, last_fired_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0.0, ?, ?, 0, 0, NULL, ?, ?)
    ON CONFLICT(routine_id) DO UPDATE SET title=excluded.title, trigger_mode=excluded.trigger_mode, event_filter=excluded.event_filter,
      cron_expr=excluded.cron_expr, coalesce_window_ms=excluded.coalesce_window_ms, budget_cap_usd=excluded.budget_cap_usd,
      action_payload_json=excluded.action_payload_json, paused=excluded.paused, updated_at=excluded.updated_at`)
    .run(routineId, title, mode, String(input.eventFilter ?? input.event_filter ?? '').trim(), String(input.cronExpr ?? input.cron_expr ?? '').trim(),
      Math.round(safeNonNegNum(input.coalesceWindowMs ?? input.coalesce_window_ms, 15000)), round4(safeNonNegNum(input.budgetCapUsd ?? input.budget_cap_usd, 2.0)),
      JSON.stringify(input.actionPayload ?? input.action_payload ?? {}), input.paused ? 1 : 0, now, now);
  const formatted = formatRoutineRow(getPreparedStmt(db, 'SELECT * FROM v6_routines WHERE routine_id = ?').get(routineId));
  notifyV6HubEvent(db, 'v6.routine.saved', { routine_id: routineId, title });
  return formatted;
}

export function triggerRoutine(db, { routineId, routine_id = undefined, eventName = '', event_name = undefined, estimatedCostUsd = 0.05, estimated_cost_usd = undefined, nowMs = Date.now(), force = false } = {}) {
  const id = String(routine_id ?? routineId ?? '').trim();
  if (!id) throw makeError('routine_id is required', 400);
  const cost = round4(safeNonNegNum(estimated_cost_usd ?? estimatedCostUsd, 0.05));
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now(), now = new Date(safeNowMs).toISOString();
  const result = runInImmediateTx(db, () => {
    const row = getPreparedStmt(db, 'SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
    if (!row) throw makeError(`Routine not found: ${id}`, 404);
    if (readStrictGlobalPause(db).paused) return { fired: false, status: 'skipped_global_pause', routine: formatRoutineRow(row) };
    if (row.paused) return { fired: false, status: 'skipped_paused', routine: formatRoutineRow(row) };
    const cap = safeNonNegNum(row.budget_cap_usd, 0), curSpent = safeNonNegNum(row.spent_usd, 0);
    if (cap > 0 && (curSpent >= cap || curSpent + cost > cap)) {
      getPreparedStmt(db, 'UPDATE v6_routines SET paused = 1, updated_at = ? WHERE routine_id = ?').run(now, id);
      return { fired: false, status: 'stopped_budget_cap', spent_usd: curSpent, budget_cap_usd: cap, routine: formatRoutineRow(getPreparedStmt(db, 'SELECT * FROM v6_routines WHERE routine_id = ?').get(id)) };
    }
    const windowMs = safeNonNegNum(row.coalesce_window_ms, 0), lastMs = row.last_fired_at ? Date.parse(row.last_fired_at) : NaN;
    if (!force && windowMs > 0 && Number.isFinite(lastMs) && (safeNowMs - lastMs) < windowMs) {
      getPreparedStmt(db, 'UPDATE v6_routines SET coalesced_skips = coalesced_skips + 1, updated_at = ? WHERE routine_id = ?').run(now, id);
      const upd = getPreparedStmt(db, 'SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
      return { fired: false, status: 'coalesced', elapsed_ms: safeNowMs - lastMs, coalesce_window_ms: windowMs, coalesced_skips: Number(upd.coalesced_skips || 0), routine: formatRoutineRow(upd) };
    }
    const nextSpent = round4(curSpent + cost);
    getPreparedStmt(db, 'UPDATE v6_routines SET fire_count = fire_count + 1, spent_usd = ?, last_fired_at = ?, updated_at = ? WHERE routine_id = ?').run(nextSpent, now, now, id);
    const upd = getPreparedStmt(db, 'SELECT * FROM v6_routines WHERE routine_id = ?').get(id);
    return { fired: true, status: 'fired', fire_count: Number(upd.fire_count || 0), spent_usd: nextSpent, remaining_budget_usd: cap > 0 ? round4(Math.max(0, cap - nextSpent)) : null, routine: formatRoutineRow(upd) };
  });
  if (result.fired) logEvent(db, { eventType: 'v6.routine.fired', actor: 'routine-engine', payload: { routine_id: id, event_name: String(event_name ?? eventName ?? ''), spent_usd: result.spent_usd } });
  return result;
}

export function listRoutines(db, { triggerMode = null, limit = 100 } = {}) {
  const { where, params } = buildWhere([['trigger_mode', triggerMode || null]]);
  return getPreparedStmt(db, `SELECT * FROM v6_routines ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, clampInt(limit, 1, 200, 100)).map(formatRoutineRow);
}

function assertSafeDeclarativeValue(val, pathLabel = 'payload', depth = 0) {
  if (depth > 8) throw makeError(`Microapp ${pathLabel} exceeds safe nesting depth (8).`, 400, { code: 'UNSAFE_MICROAPP_PAYLOAD' });
  if (typeof val === 'string') { if (UNSAFE_MICROAPP_RE.test(val)) throw makeError(`Microapp ${pathLabel} contains prohibited raw HTML/JS markup.`, 400, { code: 'UNSAFE_MICROAPP_PAYLOAD' }); return; }
  if (Array.isArray(val)) { for (let i = 0; i < val.length; i += 1) assertSafeDeclarativeValue(val[i], `${pathLabel}[${i}]`, depth + 1); return; }
  if (val && typeof val === 'object') for (const [k, v] of Object.entries(val)) { assertSafeDeclarativeValue(k, `${pathLabel}.key`, depth + 1); assertSafeDeclarativeValue(v, `${pathLabel}.${k}`, depth + 1); }
}

const formatMicroappRow = (r) => ({
  app_id: r.app_id, slug: r.slug, title: r.title, description: r.description, source_sop: r.source_sop,
  schema: safeJsonParse(r.schema_json, { view: 'table', columns: [] }), data: safeJsonParse(r.data_json, []),
  created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at,
});

export function saveMicroapp(db, input = {}) {
  const slug = String(input.slug || '').trim().toLowerCase(), title = String(input.title || '').trim();
  if (!SLUG_RE.test(slug)) throw makeError('Microapp slug must match /^[a-z0-9][a-z0-9_-]{1,63}$/', 400);
  if (!title) throw makeError('Microapp title is required', 400);
  const schema = input.schema && typeof input.schema === 'object' && !Array.isArray(input.schema) ? input.schema : { view: 'table', columns: [] };
  const view = String(schema.view || 'table').trim().toLowerCase();
  if (!VALID_MICROAPP_VIEWS.has(view)) throw makeError(`Microapp schema.view must be one of: ${[...VALID_MICROAPP_VIEWS].join(', ')}`, 400);
  const data = Array.isArray(input.data) ? input.data : [];
  assertSafeDeclarativeValue(title, 'title');
  assertSafeDeclarativeValue(input.description || '', 'description');
  assertSafeDeclarativeValue(schema, 'schema');
  assertSafeDeclarativeValue(data, 'data');
  const existing = getPreparedStmt(db, 'SELECT app_id FROM v6_microapps WHERE slug = ?').get(slug);
  const appId = String(input.appId ?? input.app_id ?? existing?.app_id ?? `app_${randomBytes(6).toString('hex')}`).trim(), now = nowIso();
  getPreparedStmt(db, `INSERT INTO v6_microapps (app_id, slug, title, description, source_sop, schema_json, data_json, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET title=excluded.title, description=excluded.description, source_sop=excluded.source_sop,
      schema_json=excluded.schema_json, data_json=excluded.data_json, created_by=excluded.created_by, updated_at=excluded.updated_at`)
    .run(appId, slug, title, String(input.description || '').trim(), String(input.sourceSop ?? input.source_sop ?? '').trim(),
      JSON.stringify({ ...schema, view }), JSON.stringify(data), String(input.createdBy ?? input.created_by ?? 'operator').trim(), now, now);
  const formatted = formatMicroappRow(getPreparedStmt(db, 'SELECT * FROM v6_microapps WHERE slug = ?').get(slug));
  notifyV6HubEvent(db, 'v6.microapp.saved', { slug, app_id: appId });
  return formatted;
}

export function listMicroapps(db, { slug = null, limit = 50 } = {}) {
  if (slug) {
    const row = db.prepare('SELECT * FROM v6_microapps WHERE slug = ?').get(String(slug).trim().toLowerCase());
    return row ? [formatMicroappRow(row)] : [];
  }
  return db.prepare('SELECT * FROM v6_microapps ORDER BY updated_at DESC LIMIT ?').all(clampInt(limit, 1, 200, 50)).map(formatMicroappRow);
}

export function computePromptCacheFlamegraph(db, { includeLocalScan = false } = {}) {
  const live = getLiveAgentUsage(db, { includeLocalScan }), efficiency = auditTokenEfficiency(db, { includeLocalScan });
  const taskAgg = db.prepare("SELECT COUNT(*) AS total_tasks, SUM(CASE WHEN state IN ('completed','merged') THEN 1 ELSE 0 END) AS completed_tasks, SUM(CASE WHEN state IN ('failed','cancelled') THEN 1 ELSE 0 END) AS failed_tasks, COUNT(DISTINCT payload_sha256) AS distinct_payloads FROM tasks").get();
  const mcpRows = db.prepare('SELECT last_probe_tools_count FROM mcp_servers WHERE enabled = 1').all();
  const mcpToolCount = mcpRows.reduce((s, m) => s + Math.max(0, Number(m.last_probe_tools_count || 0)), 0);
  const estMcpSchemaTokens = mcpToolCount * 140;
  const abandonedWorktrees = Number(db.prepare("SELECT COUNT(*) AS cnt FROM worktrees w LEFT JOIN tasks t ON t.task_id=w.task_id WHERE w.state IN ('abandoned','stale','failed') OR (w.state='active' AND t.state IN ('failed','cancelled'))").get()?.cnt || 0);
  const abandonedWasteTokens = abandonedWorktrees * 18500, abandonedWasteUsd = round4((abandonedWasteTokens / 1e6) * 3.0);
  const arenaSpent = Number(db.prepare('SELECT COALESCE(SUM(spent_usd), 0.0) AS s FROM v6_arena_runs').get()?.s || 0);
  const fleetSpent = Number(db.prepare('SELECT COALESCE(SUM(total_spent_usd), 0.0) AS s FROM v6_fleet_rollups').get()?.s || 0);
  const totalInput = Number(live?.totals?.input_tokens || 0), totalCached = Number(live?.totals?.cached_tokens || 0), totalCreate = Number(live?.totals?.cache_creation_tokens || 0);
  const liveCost = Number(live?.totals?.est_cost_usd_7d || 0), totalCost = round4(liveCost + arenaSpent + fleetSpent);
  const completedTasks = Number(taskAgg?.completed_tasks || 0), totalTasks = Number(taskAgg?.total_tasks || 0);

  const alerts = [...(efficiency?.bloat_alerts || [])];
  if (mcpToolCount > 40) alerts.push({ kind: 'mcp_tool_bloat_cache_break', severity: 'high', mcp_tool_count: mcpToolCount, est_schema_tokens: estMcpSchemaTokens, message: `${mcpToolCount} enabled MCP tools (~${estMcpSchemaTokens} schema tokens) destabilize shared prompt cache prefixes; pin core (16) or cockpit (36) profile.` });
  if (abandonedWorktrees > 0) alerts.push({ kind: 'abandoned_worktree_token_waste', severity: 'warn', abandoned_worktrees: abandonedWorktrees, est_waste_usd: abandonedWasteUsd, message: `${abandonedWorktrees} abandoned or failed worktree(s) account for ~$${abandonedWasteUsd} in unmerged token churn.` });

  const baseTokens = Math.max(1, totalInput + estMcpSchemaTokens + abandonedWasteTokens);
  const stablePrefix = Math.round(totalCached * 0.72), wsCached = Math.max(0, totalCached - stablePrefix), dynUncached = Math.max(0, totalInput - totalCached);
  const seg = (segment, label, tokens, cache_status, stability_score) => ({ segment, label, tokens, share_pct: Number(((tokens / baseTokens) * 100).toFixed(1)), cache_status, stability_score });

  return {
    generated_at: nowIso(), overall_grade: efficiency?.overall_grade || 'cold',
    overall_cache_hit_rate_pct: Number(live?.totals?.cache_hit_rate_pct || 0),
    prefix_reuse_pct: totalTasks > 0 ? Number((((totalTasks - Math.min(totalTasks, Number(taskAgg?.distinct_payloads || 0))) / totalTasks) * 100).toFixed(1)) : 0,
    input_tokens: totalInput, cached_tokens: totalCached, cache_creation_tokens: totalCreate,
    live_cost_usd_7d: liveCost, arena_spent_usd: round4(arenaSpent), fleet_spent_usd: round4(fleetSpent), total_cost_usd: totalCost,
    est_cache_savings_usd_7d: Number(live?.totals?.est_cache_savings_usd_7d || 0), completed_tasks: completedTasks, failed_tasks: Number(taskAgg?.failed_tasks || 0),
    cost_per_merged_task_usd: completedTasks > 0 ? round4(totalCost / completedTasks) : totalCost,
    mcp_servers_enabled: mcpRows.length, mcp_tool_count: mcpToolCount, est_mcp_schema_tokens: estMcpSchemaTokens,
    abandoned_worktrees: abandonedWorktrees, abandoned_worktree_waste_tokens: abandonedWasteTokens, abandoned_worktree_waste_usd: abandonedWasteUsd,
    alerts, recommendations: efficiency?.recommendations || [],
    flamegraph_segments: [
      seg('system_charter_prefix', 'System and Charter Prefix', stablePrefix, 'hit', 0.98),
      seg('mcp_tool_schemas', 'MCP Tool Schema Prefix', estMcpSchemaTokens, mcpToolCount > 40 ? 'cache_break_risk' : 'stable', mcpToolCount > 40 ? 0.42 : 0.91),
      seg('workspace_context_files', 'Workspace Repo Map and Context', wsCached, 'hit', 0.85),
      seg('dynamic_turns_and_arena', 'Dynamic Turns and Arena Verification', dynUncached + totalCreate, 'miss', 0.25),
      seg('abandoned_worktree_waste', 'Abandoned Worktree Token Waste', abandonedWasteTokens, abandonedWorktrees > 0 ? 'waste' : 'clean', abandonedWorktrees > 0 ? 0.0 : 1.0),
    ],
    agent_breakdown: (live?.agents || []).map((a) => ({
      agent_id: a.agent_id, input_tokens: Number(a.input_tokens || 0), cached_tokens: Number(a.cached_tokens || 0),
      cache_hit_rate_pct: Number(a.cache_hit_rate_pct || 0), est_cost_usd_7d: Number(a.est_cost_usd_7d || 0), mcp_calls: Number(a.mcp_calls || 0),
    })),
  };
}

export default {
  MAX_LOGICAL_FLEET_SIZE, WAKEUP_COALESCE_WINDOW_MS, GOVERNANCE_TIERS, INSTITUTION_TIERS, TRUTH_LADDER_WEIGHTS,
  DEFAULT_CHARTER_RULES, IMMUTABLE_CHARTER_IDS, canonicalStringify, detectModelFamily, ensureV6CharterSeeded,
  getGovernanceOverview, saveCharterRule, evaluateConstitutionalGate, setGovernanceTierOverride, toggleFleetPause,
  evaluateGovernanceTier, evaluateProblemWorthiness, tagDataTaint, computeRevisionApprovalBinding, verifyRevisionApprovalBinding,
  compileJudgment, listInstitutions, recordInstitutionOutcome, falsifyInstitution, auditRuleRot, ingestEscalation,
  listEscalationClusters, decideEscalationCluster, upsertLogicalWorker, heartbeatLogicalWorkersBatch,
  checkoutLogicalTaskAtomic, pauseLogicalWorker, recomputeFleetRollups, getFleetOverview, listLogicalWorkers,
  createArenaRun, submitBlindCandidate, verifyTruthLadder, recordReviewRound, falsifyArenaConsensus, listArenaRuns,
  createWarRoom, postWarRoomArtifact, listWarRooms, saveRoutine, triggerRoutine, listRoutines, saveMicroapp,
  listMicroapps, computePromptCacheFlamegraph,
};
