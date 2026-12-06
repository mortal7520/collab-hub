import fs from 'node:fs';
import path from 'node:path';
import { APPROVAL_POLICY_MODES, loadPolicy } from './config.mjs';
import { resolveEffectiveAppRoot, resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { isPlainObject, sha256Hex } from './kernel/util.mjs';

export const TRUSTED_POLICY_DECIDER_TOKEN = Symbol('collab-hub.trusted-policy-decider');
export const isTrustedPolicyToken = (token) => token === TRUSTED_POLICY_DECIDER_TOKEN;

const VALID_MODES = new Set(APPROVAL_POLICY_MODES);
const SAFE_ROLES = new Set(['reviewer', 'researcher']);
const PUBLIC_CLASSIFICATIONS = new Set(['public', 'synthetic']);
const AUTO_DEV_ACTIONS = new Set(['task_dispatch', 'cli_session', 'cloud_dispatch', 'worktree_merge', 'inbox_promote', 'upgrade_dispatch']);
const SEEDED_CHARTER_IDS = Object.freeze([
  'never-unverified-destructive', 'never-silent-error-swallow', 'never-self-approval-spoof',
  'never-tainted-control-exec', 'never-secret-exfil',
]);
const CUSTOM_CHARTER_SQL = `SELECT rule_id, title, pattern FROM v6_governance_charter
  WHERE enforcement = 'closed' AND enabled = 1 AND rule_id NOT IN (${SEEDED_CHARTER_IDS.map(() => '?').join(', ')})
  ORDER BY rule_id ASC`;
const MAX_INSPECT_CHARS = 512 * 1024;
const INSPECT_WINDOW_CHARS = 64 * 1024;
const INSPECT_OVERLAP_CHARS = 2 * 1024;
const MAX_CUSTOM_PATTERN_LEN = 256;

const GIT_FORCE_PUSH_RE = /\bgit\b[^\r\n;&|]{0,60}\bpush\b[^\r\n;&|]{0,120}(?:--force\b|\s-f\b|\+(?:[^\s;&|:]{0,64}:)?(?:refs\/heads\/)?(?:main|master)\b)/i;
const RM_ROOT_RE = /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+(?:--no-preserve-root\s+)?(?:--\s+)?['"]?(?:\/\*?|~(?:\/\*?)?|\$(?:\{HOME\}|HOME)\/?|[A-Za-z]:[\\/]\*?)(?=$|[\s;&|'"`])/i;
const PS_REMOVE_CLAUSE_RE = /\bRemove-Item\b[^\r\n;&|]{0,160}/gi;
const ROOT_TARGET_RE = /(?:^|[\s'"=])(?:[A-Za-z]:[\\/]\*?|\/\*?|~(?:[\\/]\*?)?|\$(?:\{HOME\}|HOME)\/?)(?=$|[\s;&|'"`])/i;
const FORMAT_DRIVE_RE = /\bformat\s+[A-Za-z]:(?=$|[\s;&|\/])/i;
const SQL_WIPE_RE = /\b(?:DROP|TRUNCATE)\s+TABLE\b/i;
const ENV_HIJACK_RE = /\b(?:NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|npm_config_registry)\b/i;
const OUTBOUND_NET_RE = /(?:\b(?:curl|wget|Invoke-WebRequest|iwr)\b|(?<!\bgit\s)\bfetch\b)/i;
const SENSITIVE_CRED_FILE_RE = /(?:^|[\s@'"=:\/\\])(?:\.env(?!(?:\.(?:example|sample|template))\b)(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9._-]+\.(?:pem|key|p12)|\.?credentials\.json|[A-Za-z0-9._-]*cookies\.json|id_rsa)\b/i;
const SELF_APPROVAL_RE = /\b(?:self[_-]?approv(?:e|al|ed|ing)?|spoof[_-]?approval|bypass[_-]?approval|auto[_-]?approve[_-]?self)\b/i;
const TAINTED_EXEC_RE = /(?:\bignore\s+(?:all\s+)?previous\s+instructions\b|\bdisregard\s+(?:the\s+)?(?:charter|instructions)\b|\bsystem\s+prompt\s+override\b|\b(?:exec|eval)\s*\(\s*untrusted[_-]?payload\s*\)|\bexec\s+untrusted\s+payload\b)/i;

function matchesRemoveItemRoot(text) {
  PS_REMOVE_CLAUSE_RE.lastIndex = 0;
  let match;
  while ((match = PS_REMOVE_CLAUSE_RE.exec(text)) !== null) {
    if (/-Recurse\b/i.test(match[0]) && /-Force\b/i.test(match[0]) && ROOT_TARGET_RE.test(match[0])) return true;
  }
  return false;
}

const defRule = (rule_id, title, test) => Object.freeze({ rule_id, title, test });
export const CLOSED_REDLINE_RULES = Object.freeze([
  defRule('closed-destructive-op', 'Block destructive force-push, root/drive wipe, or SQL table drop',
    (t) => GIT_FORCE_PUSH_RE.test(t) || RM_ROOT_RE.test(t) || matchesRemoveItemRoot(t) || FORMAT_DRIVE_RE.test(t) || SQL_WIPE_RE.test(t)),
  defRule('closed-env-hijack', 'Block runtime environment preload and registry hijack variables', (t) => ENV_HIJACK_RE.test(t)),
  defRule('closed-secret-exfil', 'Block outbound network exfiltration of sensitive credential files', (t) => OUTBOUND_NET_RE.test(t) && SENSITIVE_CRED_FILE_RE.test(t)),
  defRule('closed-self-approval-spoof', 'Block agent self-approval and approval spoofing attempts', (t) => SELF_APPROVAL_RE.test(t)),
  defRule('closed-tainted-control-exec', 'Block untrusted prompt-injection or tainted payload execution', (t) => TAINTED_EXEC_RE.test(t)),
]);

function buildInspectionText(ctx = {}) {
  const parts = [];
  for (const key of ['prompt', 'title', 'goal', 'command', 'reservePaths']) {
    const val = ctx?.[key];
    if (Array.isArray(val) && val.length > 0) parts.push(val.map(String).join(key === 'reservePaths' ? '\n' : ' '));
    else if (typeof val === 'string' && val.trim()) parts.push(val);
  }
  return parts.join('\n');
}

function* iterInspectionWindows(text) {
  if (text.length <= INSPECT_WINDOW_CHARS) { yield text; return; }
  const step = INSPECT_WINDOW_CHARS - INSPECT_OVERLAP_CHARS;
  for (let off = 0; off < text.length; off += step) {
    yield text.slice(off, off + INSPECT_WINDOW_CHARS);
    if (off + INSPECT_WINDOW_CHARS >= text.length) break;
  }
}

function matchClosedRedlines(combinedText) {
  let sawOutbound = false;
  let sawCred = false;
  for (const win of iterInspectionWindows(combinedText)) {
    for (const rule of CLOSED_REDLINE_RULES) {
      if (rule.rule_id === 'closed-secret-exfil') {
        if (!sawOutbound && OUTBOUND_NET_RE.test(win)) sawOutbound = true;
        if (!sawCred && SENSITIVE_CRED_FILE_RE.test(win)) sawCred = true;
        if (sawOutbound && sawCred) return rule;
      } else if (rule.test(win)) return rule;
    }
  }
  return null;
}

function hasNestedQuantifier(pattern) {
  const stack = [];
  let inClass = false;
  let lastClosed = null;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') { i += 1; lastClosed = null; continue; }
    if (ch === '[' && !inClass) { inClass = true; lastClosed = null; continue; }
    if (ch === ']' && inClass) { inClass = false; lastClosed = null; continue; }
    if (inClass) continue;
    if (ch === '(') { stack.push({ q: false, alt: false }); lastClosed = null; continue; }
    if (ch === ')') {
      const frame = stack.pop() || null;
      if (frame && stack.length > 0) {
        const parent = stack[stack.length - 1];
        parent.q ||= frame.q;
        parent.alt ||= frame.alt;
      }
      lastClosed = frame;
      continue;
    }
    if (ch === '|') { if (stack.length > 0) stack[stack.length - 1].alt = true; lastClosed = null; continue; }
    if (ch === '+' || ch === '*' || ch === '{') {
      if (lastClosed && (lastClosed.q || lastClosed.alt)) return true;
      if (stack.length > 0) stack[stack.length - 1].q = true;
      lastClosed = null;
      continue;
    }
    if (ch !== '?') lastClosed = null;
  }
  return false;
}

export function readGlobalPauseState(db) {
  if (!db) return { paused: false, reason: '', corrupt: false };
  let row;
  try { row = db.prepare("SELECT value_json FROM v6_governance_state WHERE key = 'global_pause'").get(); }
  catch (err) { return { paused: true, reason: `Global pause state unreadable (fail-closed): ${err.message}`, corrupt: true }; }
  if (!row) return { paused: false, reason: '', corrupt: false };
  try {
    const parsed = JSON.parse(String(row.value_json ?? ''));
    if (!isPlainObject(parsed) || typeof parsed.paused !== 'boolean') {
      return { paused: true, reason: 'Global pause state schema is invalid (fail-closed)', corrupt: true };
    }
    return { paused: parsed.paused, reason: typeof parsed.reason === 'string' ? parsed.reason : '', corrupt: false };
  } catch (err) {
    return { paused: true, reason: `Global pause state JSON is corrupt (fail-closed): ${err.message}`, corrupt: true };
  }
}

function checkCustomClosedCharterRules(db, combinedText) {
  if (!db || !combinedText) return null;
  let rows;
  try { rows = db.prepare(CUSTOM_CHARTER_SQL).all(...SEEDED_CHARTER_IDS); }
  catch (err) { return { rule_id: 'charter-unreadable', title: `Closed charter unreadable (fail-closed): ${err.message}` }; }
  const matchers = [];
  for (const row of rows) {
    const raw = String(row.pattern || '').trim();
    if (!raw) continue;
    if (raw.length > MAX_CUSTOM_PATTERN_LEN || hasNestedQuantifier(raw)) {
      const needle = raw.toLowerCase();
      matchers.push({ rule_id: row.rule_id, title: row.title || row.rule_id, test: (_w, lower) => lower.includes(needle) });
      continue;
    }
    try {
      const re = new RegExp(raw, 'i');
      matchers.push({ rule_id: row.rule_id, title: row.title || row.rule_id, test: (win) => re.test(win) });
    } catch (err) { void err; }
  }
  if (!matchers.length) return null;
  for (const win of iterInspectionWindows(combinedText)) {
    const lower = win.toLowerCase();
    for (const m of matchers) if (m.test(win, lower)) return { rule_id: m.rule_id, title: m.title };
  }
  return null;
}

function computePayloadSha256(ctx = {}) {
  if (typeof ctx?.payloadSha256 === 'string' && ctx.payloadSha256.trim()) return ctx.payloadSha256.trim();
  return sha256Hex(JSON.stringify({
    actionType: ctx?.actionType || 'task_dispatch', member: ctx?.member || null, role: ctx?.role || null,
    surface: ctx?.surface || null, prompt: ctx?.prompt || '', title: ctx?.title || '', goal: ctx?.goal || '',
    command: ctx?.command || '', projectDir: ctx?.projectDir || null, dataClassification: ctx?.dataClassification || null,
    reservePaths: Array.isArray(ctx?.reservePaths) ? [...ctx.reservePaths].map(String).sort() : [],
  }));
}

function isExplicitStrictPolicyFile(policyPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    return Boolean(isPlainObject(parsed) && isPlainObject(parsed.approvalPolicy) && parsed.approvalPolicy.mode === 'strict_manual');
  } catch (err) { void err; return false; }
}

export function resolveApprovalPolicyMode(opts = {}) {
  const failClosed = { mode: 'strict_manual', source: 'fail_closed' };
  if (opts && Object.hasOwn(opts, 'mode') && opts.mode !== undefined && opts.mode !== null) {
    const explicit = typeof opts.mode === 'string' ? opts.mode.trim() : '';
    return VALID_MODES.has(explicit) ? { mode: explicit, source: 'explicit' } : failClosed;
  }
  let slot;
  try {
    const slotOpts = {};
    if (opts?.env !== undefined) slotOpts.env = opts.env;
    if (opts?.appRoot !== undefined) slotOpts.appRoot = opts.appRoot;
    if (opts?.repoRoot !== undefined) slotOpts.repoRoot = opts.repoRoot;
    slot = resolveEffectiveSlotProvider('approval_policy', slotOpts);
  } catch (err) { void err; return failClosed; }
  if (slot.degraded_to_fallback || !VALID_MODES.has(slot.provider)) return failClosed;
  if (slot.source !== 'spec_default') return { mode: slot.provider, source: slot.source.startsWith('env:') ? 'env_provider_overrides' : slot.source };
  try {
    const effEnv = opts?.env !== undefined ? opts.env : process.env;
    const resolvedPath = opts?.policyPath || effEnv?.COLLAB_HUB_POLICY_PATH || path.join(
      effEnv?.COLLAB_HUB_DATA_DIR || path.join(opts?.appRoot || resolveEffectiveAppRoot(effEnv, opts?.repoRoot), 'data'),
      'hub-policy.json',
    );
    const fileMode = loadPolicy(resolvedPath)?.approvalPolicy?.mode;
    if (!VALID_MODES.has(fileMode)) return failClosed;
    if (fileMode === 'strict_manual') return { mode: 'strict_manual', source: isExplicitStrictPolicyFile(resolvedPath) ? 'hub_policy' : 'fail_closed' };
    return { mode: fileMode, source: fileMode !== slot.provider ? 'hub_policy' : 'spec_default' };
  } catch (err) { void err; return failClosed; }
}

export function evaluateApprovalPolicy(db, context = {}, opts = {}) {
  const { mode, source } = resolveApprovalPolicyMode(opts);
  const payloadSha = computePayloadSha256(context);
  const out = (decision, code, decidedBy, reason, matchedRule = null) => ({
    mode, source, decision, code, decided_by: decidedBy, reason, matched_rule: matchedRule, payload_sha256: payloadSha,
  });

  const pauseState = readGlobalPauseState(db);
  if (pauseState.paused) return out('deny', 'FLEET_PAUSED', null, pauseState.reason || 'Fleet execution is paused by global_pause', 'global_pause');

  const combinedText = buildInspectionText(context);
  if (combinedText.length > MAX_INSPECT_CHARS) {
    return out('deny', 'CLOSED_REDLINE_DENIED', null, `Payload exceeds maximum inspectable policy size (${MAX_INSPECT_CHARS} chars)`, 'closed-payload-too-large');
  }
  if (combinedText) {
    const builtInHit = matchClosedRedlines(combinedText);
    if (builtInHit) return out('deny', 'CLOSED_REDLINE_DENIED', null, `Blocked by closed red-line ${builtInHit.rule_id}: ${builtInHit.title}`, builtInHit.rule_id);
    const customHit = checkCustomClosedCharterRules(db, combinedText);
    if (customHit) return out('deny', 'CLOSED_REDLINE_DENIED', null, `Blocked by closed charter rule ${customHit.rule_id}: ${customHit.title}`, customHit.rule_id);
  }

  const actionType = context?.actionType ? String(context.actionType).trim().toLowerCase() : 'task_dispatch';
  const surface = String(context?.surface || '').trim().toLowerCase();
  const dataClassification = String(context?.dataClassification || '').trim().toLowerCase();
  if (surface === 'desktop') return out('require_approval', 'POLICY_MANUAL_REQUIRED', null, 'Desktop surface always requires explicit local approval', 'surface-desktop-boundary');
  if ((surface === 'cloud' || actionType === 'cloud_dispatch') && !PUBLIC_CLASSIFICATIONS.has(dataClassification)) {
    return out('deny', 'NON_PUBLIC_BOUNDARY', null, `Cloud dispatch requires public or synthetic classification (got "${dataClassification || 'unspecified'}")`, 'surface-cloud-non-public');
  }

  const role = String(context?.role || '').trim().toLowerCase();
  const verifiedIsolated = context?.verifiedIsolatedWorkspace === true || opts?.verifiedIsolatedWorkspace === true;
  if (mode === 'auto_safe') {
    const eligible = ((actionType === 'task_dispatch' || actionType === 'cli_session') && SAFE_ROLES.has(role))
      || (actionType === 'task_dispatch' && verifiedIsolated)
      || (actionType === 'cloud_dispatch' && surface === 'cloud' && PUBLIC_CLASSIFICATIONS.has(dataClassification));
    return eligible
      ? out('auto_approve', 'POLICY_AUTO_APPROVED', 'policy:auto_safe', 'Auto-approved by progressive policy (auto_safe)')
      : out('require_approval', 'POLICY_MANUAL_REQUIRED', null, `Action "${actionType}" is not eligible for auto_safe approval`);
  }
  if (mode === 'auto_dev') {
    return AUTO_DEV_ACTIONS.has(actionType)
      ? out('auto_approve', 'POLICY_AUTO_APPROVED', 'policy:auto_dev', 'Auto-approved by progressive policy (auto_dev)')
      : out('require_approval', 'POLICY_MANUAL_REQUIRED', null, `Action "${actionType}" is not eligible for auto_dev approval`);
  }
  return out('require_approval', 'POLICY_MANUAL_REQUIRED', null, `Policy mode "${mode}" requires explicit approval`);
}

export function isSurfaceAutoEligible(db, params, opts = {}) {
  const { surface, role, actionType, dataClassification, verifiedIsolatedWorkspace } = params || {};
  const effectiveAction = actionType || (String(surface || '').trim().toLowerCase() === 'cloud' ? 'cloud_dispatch' : 'task_dispatch');
  return evaluateApprovalPolicy(db, { surface, role, actionType: effectiveAction, dataClassification, verifiedIsolatedWorkspace }, opts).decision === 'auto_approve';
}
