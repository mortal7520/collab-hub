import { cliRegistry, probeCliProvider } from './cli-session-drivers.mjs';
import { matchCliCooldown, readCliCooldown, runCliSession } from './cli-sessions.mjs';
import { listAgents } from './registry.mjs';
import { hasTrackedTaskFields } from './session-client.mjs';
import { assertFleetNotPaused } from './executor-fleet-state.mjs';

const native = new Set(['codex', 'claude', 'agy']);
const taskDrivers = new Set(['dsh-baton', 'muse-tailnet', 'generic-cli', 'openai-http', 'claude-dual']);
const pendingProbes = new Map();
const handoffFields = new Set([
  'action', 'provider', 'member', 'project_dir', 'prompt', 'request_id', 'approval_id',
  'surface', 'runtime', 'intent', 'session_action',
  'session_id', 'turn_context', 'review_packet', 'retry_before_send', 'provider_stopped', 'outcome', 'note', 'check_login', 'return_to',
]);
const failure = (code, message) => Object.assign(new Error(message), { code });

function checkCliOnce(provider, config, runtime) {
  const key = JSON.stringify([provider, config, runtime]);
  if (!pendingProbes.has(key)) {
    const pending = probeCliProvider(provider, config, runtime, { checkLogin: true })
      .finally(() => pendingProbes.delete(key));
    pendingProbes.set(key, pending);
  }
  return pendingProbes.get(key);
}

function memberRoutes(provider, registry, agents) {
  const agent = agents.find(entry => entry.id === provider);
  const config = registry.get(provider);
  return {
    provider,
    ...(config ? { cli: { protocol: config.protocol, intents: config.protocol === 'acp' ? ['review'] : ['review', 'implement'] } } : {}),
    ...(agent?.enabled && taskDrivers.has(agent.driver) ? { task_driver: agent.driver } : {}),
    ...(native.has(provider) || (agent?.enabled && agent.driver === 'desktop-native') ? { desktop: true } : {}),
    ...(provider === 'codex-cloud' ? { external: 'cloud' } : {}),
    ...(agent && !agent.enabled ? { disabled: true } : {}),
  };
}

export function listHandoffRoutes(db, deps = {}) {
  const registry = deps.registry ?? cliRegistry();
  const agents = (deps.agents ?? listAgents)(db, { includeDisabled: true });
  const nowMs = Date.now();
  const recorded = deps.cooldown ? null : new Map(db.prepare(
    'SELECT member,cooldown_until,cooldown_channel FROM member_status WHERE cooldown_until IS NOT NULL',
  ).all().map(row => [row.member, row]));
  const members = new Set([...registry.keys(), ...agents.map(agent => agent.id), 'codex-cloud']);
  return { ok: true, action: 'routes', members: [...members].filter(Boolean).map(provider => {
    const routes = memberRoutes(provider, registry, agents);
    if (!routes.cli) return routes;
    const cooldowns = {};
    for (const runtime of ['native', 'wsl']) {
      const channel = 'cli-session/' + runtime;
      const hold = deps.cooldown ? deps.cooldown(db, provider, channel)
        : matchCliCooldown(recorded.get(provider), provider, channel, nowMs);
      if (hold) cooldowns[runtime] = { retry_at: hold.cooldown_until };
    }
    return { ...routes, cli: { ...routes.cli, cooldowns } };
  }) };
}

export async function routeHandoff(db, input, access, deps = {}) {
  const { provider, surface = 'auto', runtime = 'native', intent = 'review' } = input;
  const requestId = input.request_id;
  if (!['auto', 'cli', 'desktop'].includes(surface) || !['native', 'wsl'].includes(runtime)) {
    throw failure('INVALID_HANDOFF_SURFACE', 'Expected auto, cli or desktop and an optional native or wsl runtime');
  }
  if (typeof provider !== 'string' || !provider || provider === 'auto' ||
      typeof input.project_dir !== 'string' || !input.project_dir.trim() ||
      typeof input.prompt !== 'string' || !input.prompt.trim() ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(requestId) ||
      !['review', 'implement'].includes(intent)) {
    throw failure('INVALID_HANDOFF_REQUEST', 'Supply an exact member, project, stable request_id, intent and prompt');
  }
  if (input.session_id !== undefined || input.retry_before_send === true || input.turn_context !== undefined) {
    throw failure('EXISTING_SESSION_REQUIRED', 'Use session resume or reconcile for the original session and surface');
  }
  if (hasTrackedTaskFields(input)) {
    throw failure('TASK_ENVELOPE_REQUIRED', 'Use ordinary task dispatch to preserve task IDs, dependencies, leases and workflow options');
  }
  if (Object.entries(input).some(([key, value]) => value !== undefined && !handoffFields.has(key))) {
    throw failure('INVALID_HANDOFF_REQUEST', 'Independent handoff received an unsupported field');
  }
  const registry = deps.registry ?? cliRegistry();
  const agents = (deps.agents ?? listAgents)(db, { includeDisabled: true });
  const routes = memberRoutes(provider, registry, agents);
  const descriptor = { action: 'handoff', provider, request_id: requestId, project_dir: input.project_dir };
  const report = (code, details = {}) => ({ ok: false, ...descriptor, sent: false, code, routes, ...details });
  if (surface === 'desktop') {
    if (routes.disabled) return report('MEMBER_DISABLED');
    return routes.desktop ? report('NATIVE_HOST_REQUIRED', {
      surface, sent: null, next: 'Verify prior delivery and use the original project and native host bridge',
    }) : report('HANDOFF_SURFACE_UNAVAILABLE', { surface });
  }
  const run = deps.run ?? runCliSession;
  const turn = {
    provider, runtime, intent, project_dir: input.project_dir, prompt: input.prompt,
    request_id: requestId, approval_id: input.approval_id,
    ...(input.return_to !== undefined ? {return_to:input.return_to} : {}),
  };
  const options = { ...deps.cli, operator: access === 'cli', requireApproval: access === 'dispatch', registry };
  // An existing request stays inspectable even if the provider is no longer ready.
  let original;
  if (routes.cli) {
    try {
      original = await run(db, { ...turn, action: 'get' }, options);
    } catch (error) {
      if (error.code !== 'UNKNOWN_SESSION_REQUEST') throw error;
    }
  }
  if (original) {
    return { ...(await run(db, { ...turn, action: 'create' }, options)), surface: 'cli' };
  }
  if (routes.disabled) return report('MEMBER_DISABLED');
  if (!routes.cli) {
    if (surface === 'cli') return report('CLI_NOT_CONFIGURED', { surface, sent: null, next: 'Inspect prior delivery before choosing another route' });
    if (routes.external) return report('EXTERNAL_ROUTE_REQUIRED', { surface: routes.external });
    if (routes.task_driver) return report('TASK_ROUTE_REQUIRED', { surface: 'background', driver: routes.task_driver, next: 'Use ordinary task dispatch' });
    if (routes.desktop) return report('NATIVE_HOST_REQUIRED', { surface: 'desktop', next: 'Explicitly select the native host bridge' });
    return report('UNKNOWN_HANDOFF_MEMBER', { sent: null, next: 'Inspect prior delivery before choosing another route' });
  }
  if (!routes.cli.intents.includes(intent)) {
    return report('CLI_INTENT_UNSUPPORTED', { surface: 'cli', supported_intents: routes.cli.intents });
  }
  (deps.assertActive ?? assertFleetNotPaused)(db);
  const cooldown = (deps.cooldown ?? readCliCooldown)(db, provider, 'cli-session/' + runtime);
  if (cooldown) return report('PROVIDER_COOLDOWN', { surface: 'cli', retry_at: cooldown.cooldown_until });
  const check = await (deps.probe ?? checkCliOnce)(provider, registry.get(provider), runtime);
  if (!check.available || check.authentication === 'logged_out') {
    return report(check.error_code ?? 'CLI_AUTH_REQUIRED', { surface: 'cli', probe: check });
  }
  if (check.authentication === 'unknown') {
    return report('CLI_AUTH_UNVERIFIED', { surface: 'cli', probe: check });
  }
  const result = await run(db, { ...turn, action: 'create' }, options);
  return { ...result, surface: 'cli', isolation_tier: check.isolation_tier };
}
