import assert from 'node:assert/strict';
import test from 'node:test';
import { listHandoffRoutes, routeHandoff } from '../src/handoff-routing.mjs';
import { readCliCooldown } from '../src/cli-sessions.mjs';
import { getMemberStatuses, openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { isIndependentHandoff } from '../src/session-client.mjs';

const registry = new Map([
  ['codex', { protocol: 'codex' }],
  ['claude', { protocol: 'claude' }],
  ['agy', { protocol: 'acp' }],
  ['custom-acp', { protocol: 'acp' }],
]);
const agents = () => [
  { id: 'agy', enabled: true, driver: 'desktop-native' },
  { id: 'dsh', enabled: true, driver: 'dsh-baton' },
  { id: 'muse', enabled: true, driver: 'muse-tailnet' },
  { id: 'gemini-task', enabled: true, driver: 'generic-cli' },
];
const unknown = () => Object.assign(new Error('No original request'), { code: 'UNKNOWN_SESSION_REQUEST' });
const input = { project_dir: process.cwd(), prompt: 'Review the sample', request_id: 'fixture-native' };

function fixture() {
  const calls = [];
  return {
    calls,
    registry,
    agents,
    assertActive: () => {},
    cooldown: () => null,
    probe: async provider => {
      calls.push(['probe', provider]);
      return { available: true, authentication: provider === 'agy' ? 'unsupported' : 'authenticated', isolation_tier: 'fixture' };
    },
    run: async (_db, args, opts) => {
      calls.push([args.action, args.provider, args.request_id, opts.requireApproval]);
      if (args.action === 'get') throw unknown();
      return { ok: true, request_id: args.request_id, session: { provider: args.provider } };
    },
  };
}

test('eligible independent handoffs prefer the configured CLI in both directions, including AGY review', async () => {
  for (const provider of ['codex', 'claude', 'agy', 'custom-acp']) {
    const deps = fixture();
    const result = await routeHandoff(null, { ...input, provider }, 'dispatch', deps);
    assert.equal(result.surface, 'cli');
    assert.equal(result.session.provider, provider);
    assert.deepEqual(deps.calls, [['get', provider, input.request_id, true], ['probe', provider], ['create', provider, input.request_id, true]]);
  }
});

test('native and task surfaces keep their own routes and AGY cannot implement', async () => {
  const deps = fixture();
  const expectations = [
    [{ provider: 'agy', intent: 'implement' }, 'CLI_INTENT_UNSUPPORTED'],
    [{ provider: 'agy', surface: 'desktop' }, 'NATIVE_HOST_REQUIRED'],
    [{ provider: 'codex-cloud' }, 'EXTERNAL_ROUTE_REQUIRED'],
    [{ provider: 'dsh' }, 'TASK_ROUTE_REQUIRED'],
    [{ provider: 'muse' }, 'TASK_ROUTE_REQUIRED'],
    [{ provider: 'gemini-task' }, 'TASK_ROUTE_REQUIRED'],
  ];
  for (const [fields, code] of expectations) {
    const result = await routeHandoff(null, { ...input, ...fields }, 'cli', deps);
    assert.equal(result.code, code);
    assert.equal(result.sent, fields.surface === 'desktop' ? null : false);
  }
  assert.deepEqual(deps.calls, [
    ['get', 'agy', input.request_id, false],
  ]);
  const routes = Object.fromEntries(listHandoffRoutes(null, deps).members.map(item => [item.provider, item]));
  assert.equal(routes.dsh.task_driver, 'dsh-baton');
  assert.deepEqual(routes.agy.cli.intents, ['review']);
  assert.equal(routes['gemini-task'].task_driver, 'generic-cli');
});

test('cooldown and auth failure block dispatch before launch', async () => {
  const deps = fixture();
  deps.cooldown = () => ({ cooldown_until: '2099-06-01T00:00:00.000Z' });
  const call = { ...input, provider: 'claude' };
  const held = await routeHandoff(null, call, 'cli', deps);
  assert.equal(held.code, 'PROVIDER_COOLDOWN');
  assert.match(held.retry_at, /^2099/);
  assert.deepEqual(deps.calls, [['get', 'claude', input.request_id, false]]);
  deps.cooldown = () => null;
  deps.probe = async () => ({ available: true, authentication: 'logged_out' });
  assert.equal((await routeHandoff(null, call, 'cli', deps)).code, 'CLI_AUTH_REQUIRED');
  assert.equal(deps.calls.some(([action]) => action === 'create'), false);
});

test('reuses the exact durable request without a new capability decision and preserves errors after a launch', async () => {
  const deps = fixture();
  deps.probe = () => assert.fail('Existing request must not probe or choose another route');
  deps.run = async (_db, args) => {
    assert.equal(args.request_id, input.request_id);
    deps.calls.push(args.action);
    return { ok: false, request_id: args.request_id, session: { state: 'uncertain' } };
  };
  const result = await routeHandoff(null, { ...input, provider: 'codex' }, 'cli', deps);
  assert.equal(result.session.state, 'uncertain');
  assert.deepEqual(deps.calls, ['get', 'create']);

  const preflight = fixture();
  const ambiguous = Object.assign(new Error('Original send uncertain'), { code: 'CLI_TIMEOUT_UNKNOWN', request_id: input.request_id });
  preflight.run = async (_db, args) => { if (args.action === 'get') throw unknown(); throw ambiguous; };
  await assert.rejects(routeHandoff(null, { ...input, provider: 'agy' }, 'dispatch', preflight), ambiguous);
});

test('ordinary task metadata and original session IDs require their own entry points', async () => {
  const deps = fixture();
  assert.equal(isIndependentHandoff({ surface: 'auto', request_id: input.request_id }), true);
  assert.equal(isIndependentHandoff({ request_id: input.request_id }), false);
  assert.equal(isIndependentHandoff({ surface: 'auto', request_id: input.request_id, batch_id: 'existing' }), false);
  await assert.rejects(routeHandoff(null, { ...input, provider: 'codex', reserve_paths: ['src/api.mjs'] }, 'dispatch', deps), { code: 'TASK_ENVELOPE_REQUIRED' });
  await assert.rejects(routeHandoff(null, { ...input, provider: 'codex', session_id: 'existing' }, 'dispatch', deps), { code: 'EXISTING_SESSION_REQUIRED' });
  assert.deepEqual(deps.calls, []);
});

test('CLI quotas are isolated by channel and expire without a blacklist', () => {
  const db = openHubDb(':memory:');
  try {
    const set = (member, channel, cooldownUntil) => upsertMemberStatus(db, {
      member, state: 'cooldown', channel, cooldownChannel: channel, cooldownUntil,
    });
    set('agy', 'desktop-native', '2099-06-01T00:00:00.000Z');
    set('codex', 'cli-session/native', '2099-06-01T00:00:00.000Z');
    set('claude', 'claude-cli', '2000-06-01T00:00:00.000Z');
    assert.equal(readCliCooldown(db, 'agy', 'cli-session/native'), null);
    assert.ok(readCliCooldown(db, 'codex', 'cli-session/native'));
    assert.equal(readCliCooldown(db, 'codex', 'cli-session/wsl'), null);
    assert.equal(readCliCooldown(db, 'claude', 'cli-session/native'), null);
    const routes = Object.fromEntries(listHandoffRoutes(db, { registry, agents }).members.map(item => [item.provider, item]));
    assert.deepEqual(routes.codex.cli.cooldowns, { native: { retry_at: '2099-06-01T00:00:00.000Z' } });
    assert.deepEqual(routes.agy.cli.cooldowns, {});
    assert.deepEqual(routes.claude.cli.cooldowns, {});
    set('claude', 'claude-cli', '2099-06-01T00:00:00.000Z');
    const sharedHold = listHandoffRoutes(db, { registry, agents }).members.find(item => item.provider === 'claude');
    assert.deepEqual(sharedHold.cli.cooldowns, {
      native: { retry_at: '2099-06-01T00:00:00.000Z' },
      wsl: { retry_at: '2099-06-01T00:00:00.000Z' },
    });
    set('claude', 'claude-cli', '2000-06-01T00:00:00.000Z');
    const claude = getMemberStatuses(db).find(item => item.member === 'claude');
    assert.equal(claude.raw_state, 'cooldown');
    assert.equal(claude.state, 'unknown');
    assert.equal(claude.in_cooldown, false);
    assert.match(claude.detail, /ready for re-probe/);
  } finally { db.close(); }
});

test('a fleet pause blocks fresh probing and a disabled member still exposes its original request', async () => {
  const deps = fixture();
  deps.assertActive = () => { throw Object.assign(new Error('paused'), { code: 'FLEET_PAUSED' }); };
  await assert.rejects(routeHandoff(null, { ...input, provider: 'agy' }, 'dispatch', deps), { code: 'FLEET_PAUSED' });
  assert.deepEqual(deps.calls, [['get', 'agy', input.request_id, true]]);
  const previous = fixture();
  previous.agents = () => [{ id: 'agy', driver: 'desktop-native', enabled: false }];
  previous.run = async () => ({ ok: false, request_id: input.request_id, session: { state: 'uncertain' } });
  const result = await routeHandoff(null, { ...input, provider: 'agy' }, 'dispatch', previous);
  assert.equal(result.surface, 'cli');
  assert.equal(result.session.state, 'uncertain');
  assert.equal(result.sent, undefined);
});
