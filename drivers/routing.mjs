const AUTH_CODES = new Set([
  'AUTH_REQUIRED', 'AUTH_FAILED', 'LOGIN_REQUIRED', 'LOGIN_FAILED', 'NEEDS_AUTH',
  'UNAUTHENTICATED', 'SUBSCRIPTION_EXPIRED', 'SUBSCRIPTION_REQUIRED', 'SUBSCRIPTION_UNAVAILABLE',
  'CLIENT_UNSUPPORTED',
]);
const SUBSCRIPTION_ERROR = /(?:subscription (?:is |has )?(?:expired|ended|inactive|unavailable|required|not active|not available|does not (?:include|support|allow))|no active subscription|not (?:available|included|supported) (?:on|for|with|in) (?:your |this |the )?(?:current )?(?:plan|subscription)|订阅(?:已过期|不可用))/i;
const CLAUDE_SUBSCRIPTION = /^\s*Claude Code (?:can['’]t|cannot) use your Claude subscription\b/i;
const LOGIN_ERROR = /(?:not logged in|please (?:log in|sign in|run \/login)|invalid authentication credentials|(?:login|authentication|sign[- ]in) (?:failed|required)|invalid api key|未登录|登录失败)/i;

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

function probeDenied(agent, day, cutoff, now) {
  const probe = agent.last_probe_at;
  return probe >= day && probe <= now && (SUBSCRIPTION_ERROR.test(agent.last_error) ||
    (agent.driver === 'claude-cli' && CLAUDE_SUBSCRIPTION.test(agent.last_error)) ||
    (probe >= cutoff && LOGIN_ERROR.test(agent.last_error)));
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
    if (short && ['PROVIDER_TURN_FAILED', 'MUSE_ERROR'].includes(code) && ++turnFailures >= 3) return { blocked: true };
    if (AUTH_CODES.has(code) && (short || code.startsWith('SUBSCRIPTION_'))) return { blocked: true };
    if (agent.driver === 'claude-cli' && code === 'PROVIDER_TURN_FAILED' &&
        CLAUDE_SUBSCRIPTION.test(row.detail)) return { blocked: true };
    if ((!code || /^(?:CLI_EXIT_FAILED|EXEC_FAILED|ENGINE_FAILED|AGY_NATIVE_FAILED|DSH_RUN_FAILED|AUTH_ERROR)$/.test(code)) &&
        (SUBSCRIPTION_ERROR.test(row.detail) || (short && LOGIN_ERROR.test(row.detail)))) return { blocked: true };
  }
  if (blocked) return { blocked: true };

  const week = since(168);
  const recentCi = db.prepare(`
    SELECT status, COALESCE(finished_at, updated_at) AS event_at${matchesDomain ? ', prompt' : ''} FROM tasks
    WHERE member = ? AND role = ? AND updated_at >= ? AND event_at BETWEEN ? AND ?
      AND status IN ('completed','needs_human','failed','ci_failed')
      AND ci_round > 0 AND (status = 'completed' OR error_code = 'CI_FAILED')
    ORDER BY event_at DESC, rowid DESC LIMIT 12
  `).all(agent.id, role, week, week, now);
  const samples = matchesDomain ? recentCi.filter((s) => matchesDomain(s.prompt)) : recentCi;
  const passes = samples.filter((s) => s.status === 'completed').length;
  const ci = passes / Math.max(1, samples.length);
  const adjustment = samples.length < 4 ? 0 : ci >= .8 ? -6 : ci <= .2 ? 6 : 0;
  return { adjustment };
}
