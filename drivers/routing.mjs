import path from 'node:path';
import { safeJsonParse } from '../core/config.mjs';
import { kvGet } from '../core/db.mjs';

const AUTH_CODES = new Set([
  'AUTH_REQUIRED', 'AUTH_FAILED', 'LOGIN_REQUIRED', 'LOGIN_FAILED', 'NEEDS_AUTH',
  'UNAUTHENTICATED', 'SUBSCRIPTION_EXPIRED', 'SUBSCRIPTION_REQUIRED', 'SUBSCRIPTION_UNAVAILABLE',
  'CLIENT_UNSUPPORTED',
]);
const SUBSCRIPTION_ERROR = /(?:subscription (?:is |has )?(?:expired|ended|inactive|unavailable|required|not active|not available|does not (?:include|support|allow))|no active subscription|not (?:available|included|supported) (?:on|for|with|in) (?:your |this |the )?(?:current )?(?:plan|subscription)|订阅(?:已过期|不可用))/i;
const CLAUDE_SUBSCRIPTION = /^\s*Claude Code (?:can['’]t|cannot) use your Claude subscription\b/i;
const LOGIN_ERROR = /(?:not logged in|please (?:log in|sign in|run \/login)|invalid authentication credentials|(?:login|authentication|sign[- ]in) (?:failed|required)|invalid api key|未登录|登录失败)/i;

// A public question can use the host's two registered browser transports.
// Never turn an arbitrary generic CLI, alias or extra argument into a team member.
export function webAnswerer(a, pool) {
  if (!pool || a.driver !== 'generic-cli' || a.status !== 'online' || !a.enabled ||
      !a.capabilities.includes('web_browser') || !a.capabilities.includes('review') ||
      !a.roles.includes('reviewer') || !pool.reviewers.includes(a.id)) return false;
  const site = a.id === 'gemini-ego' ? 'gemini' : a.id === 'muse-ego' ? 'muse' : null;
  const c = a.config;
  return Boolean(site && a.family === (site === 'gemini' ? 'google' : 'muse') &&
    c?.managed_by === 'ego-web-bridge' && c.site === site && c.command === process.execPath &&
    typeof pool.bridge === 'string' && path.isAbsolute(pool.bridge) &&
    JSON.stringify(c.args) === JSON.stringify([pool.bridge, 'run', '--site', site, '--cwd', '{{cwd}}']));
}

export function channelAllowed(agent, caps) {
  const channels = {
    remote_cloud: ['codex-cloud', 'muse-tailnet', 'jules-cli', 'dots-github'],
    api_key_pool: ['magpie-api'],
    remote_relay: ['codync-acp'],
  };
  return Object.entries(channels).every(([cap, drivers]) =>
    (!drivers.includes(agent.driver) && !agent.capabilities.includes(cap)) ||
    caps.includes(cap) || (cap === 'remote_relay' && caps.includes('isolated_bot')));
}

export function subscriptionUnavailable(driver, code, detail) {
  return driver === 'claude-cli' && code === 'PROVIDER_TURN_FAILED' && CLAUDE_SUBSCRIPTION.test(detail);
}

function probeDenied(agent, day, cutoff, now) {
  const probe = agent.last_probe_at;
  return probe >= day && probe <= now && (SUBSCRIPTION_ERROR.test(agent.last_error) ||
    (agent.driver === 'claude-cli' && CLAUDE_SUBSCRIPTION.test(agent.last_error)) ||
    (probe >= cutoff && LOGIN_ERROR.test(agent.last_error)));
}

// Review text is never routing input. Count only verified first-pass outcomes
// or a real, changed and reviewed successor tied to the original assignment.
function confirmed(r, id, member) {
  return r?.task_id === id && r.author === member && r.executed === true && !r.pending_remote &&
    r.review_status === 'executed' && r.diff_truncated === false && !r.error_code &&
    r.verified_commit_author === true && r.contains_author_transcript === false &&
    r.author_family && r.reviewer_family && r.author_family !== r.reviewer_family;
}

function corrected(db, row, first, member) {
  const id = first.revision_task_id;
  const child = db.prepare('SELECT parent_id,member,status,ci_round FROM tasks WHERE id=?').get(id);
  if (child?.parent_id !== row.id || child.member !== member || child.status !== 'completed' || child.ci_round !== 1) return false;
  const next = kvGet(db, 'delegate:' + id);
  return confirmed(next, id, member) && next.recommendation === 'PASS' &&
    next.previous?.task_id === row.id && next.previous.head_sha === first.head_sha &&
    next.previous.base_sha === first.base_sha && next.base_sha === first.base_sha &&
    next.head_sha && next.head_sha !== first.head_sha;
}

function outcome(db, row, member) {
  const baseline = row.status === 'completed' ? 'passed' : 'failed';
  if (row.receipt === null) return baseline;
  const report = safeJsonParse(row.receipt);
  if (!report || report.previous) return null;
  if (!report.team || baseline === 'failed') return baseline;
  if (!confirmed(report, row.id, member) || !report.head_sha || !report.base_sha ||
      report.team.base_sha !== report.base_sha) return null;
  if (report.recommendation === 'PASS') return row.ci_round === 1 ? 'passed' : 'reworked';
  if (!['BLOCK','REJECT'].includes(report.recommendation) || typeof report.revision_task_id !== 'string') return null;
  return corrected(db, row, report, member) ? 'reworked' : null;
}

// Probe success alone does not prove that the account can run a turn.
export function recentEvidence(db, agent, role, now, matchesDomain = null) {
  const since = (hours) => new Date(Date.parse(now) - hours * 3600000).toISOString();
  const cutoff = since(1);
  const day = since(24);
  // Use (status, updated_at) for the range scan. Later edits must not refresh evidence.
  const recent = db.prepare(`
    SELECT status, COALESCE(finished_at, updated_at) AS event_at, error_code,
      substr(error_message, 1, 1000) AS detail
    FROM tasks WHERE member = ? AND updated_at >= ? AND event_at BETWEEN ? AND ?
      AND status IN ('failed','needs_human','completed')
    ORDER BY event_at DESC, rowid DESC
  `).iterate(agent.id, day, day, now);
  const probeBlocked = probeDenied(agent, day, cutoff, now);
  let blocked = probeBlocked;
  let turnFailures = 0;
  for (const row of recent) {
    if (row.status === 'completed') {
      blocked = probeBlocked && agent.last_probe_at > row.event_at;
      break;
    }
    const code = row.error_code || '';
    const short = row.event_at >= cutoff;
    if (short && agent.driver === 'generic-cli' && agent.capabilities.includes('web_browser') &&
        ['TIMEOUT_STEP','TIMEOUT_TOTAL','TIMEOUT_HEARTBEAT','INCOMPLETE_WEB_ANSWER'].includes(code)) return { blocked: true };
    if (short && ['PROVIDER_TURN_FAILED', 'MUSE_ERROR'].includes(code) && ++turnFailures >= 3) return { blocked: true };
    if (AUTH_CODES.has(code) && (short || code.startsWith('SUBSCRIPTION_'))) return { blocked: true };
    if (subscriptionUnavailable(agent.driver, code, row.detail)) return { blocked: true };
    if ((!code || /^(?:CLI_EXIT_FAILED|EXEC_FAILED|ENGINE_FAILED|AGY_NATIVE_FAILED|DSH_RUN_FAILED|AUTH_ERROR)$/.test(code)) &&
        (SUBSCRIPTION_ERROR.test(row.detail) || (short && LOGIN_ERROR.test(row.detail)))) return { blocked: true };
  }
  if (blocked) return { blocked: true };

  const week = since(168);
  const recentCi = db.prepare(`
    SELECT id, status, ci_round, (SELECT value_json FROM kv WHERE key = 'delegate:' || tasks.id) AS receipt,
      COALESCE(finished_at, updated_at) AS event_at${matchesDomain ? ', prompt' : ''} FROM tasks
    WHERE member = ? AND role = ? AND updated_at >= ? AND event_at BETWEEN ? AND ?
      AND status IN ('completed','needs_human','failed','ci_failed')
      AND (parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM kv WHERE key = 'delegate:' || tasks.parent_id))
      AND ci_round > 0 AND (status = 'completed' OR error_code = 'CI_FAILED')
    ORDER BY event_at DESC, rowid DESC LIMIT 12
  `).all(agent.id, role, week, week, now);
  const samples = recentCi.filter(s => !matchesDomain || matchesDomain(s.prompt))
    .map(row => outcome(db, row, agent.id)).filter(Boolean);
  const passes = samples.filter(s => s === 'passed').length;
  const ci = passes / Math.max(1, samples.length);
  const adjustment = samples.length < 4 ? 0 : ci >= .8 ? -6 : ci <= .2 ? 6 : 0;
  return { adjustment, reworked: samples.filter(s => s === 'reworked').length };
}
