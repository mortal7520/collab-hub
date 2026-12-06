import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createServer } from 'vite';

test('workbench requests distinguish malformed replies, HTTP errors, and empty successful responses', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const { apiGet, apiPost, apiPut } = await vite.ssrLoadModule('/src/lib/api.ts');
  let reply, count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return reply.clone();
  });

  for (const request of [apiGet, apiPost, apiPut]) {
    for (const body of ['', '<html>Workbench</html>', '{"partial":']) {
      reply = new Response(body, { status: 200 });
      const before = count;
      await assert.rejects(request('/api/test'), /Invalid JSON response \(HTTP 200\)/);
      assert.equal(count, before + 1);
    }
    reply = Response.json({ id: 51 });
    assert.deepEqual(await request('/api/test'), { id: 51 });
    reply = Response.json({ error: 'task is busy' }, { status: 409 });
    await assert.rejects(request('/api/test'), /task is busy/);
    reply = new Response('<html>Service unavailable</html>', { status: 503 });
    await assert.rejects(request('/api/test'), /HTTP 503/);
    for (const status of [204, 205]) {
      reply = new Response(null, { status });
      assert.deepEqual(await request('/api/test'), {});
    }
  }
});

test('swarm live API helpers dispatch exact v7 endpoints, payloads, and handle detached pack gracefully', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const api = await vite.ssrLoadModule('/src/lib/api.ts');

  const calls = [];
  let nextReply = Response.json({ ok: true });
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(String(init.body)) : null });
    return nextReply.clone();
  });

  nextReply = Response.json({ ok: true, detached: true, status: 'detached', module_id: 'swarm-cortex' });
  const detachedRes = await api.fetchSwarmRuns();
  assert.equal(detachedRes.detached, true);
  assert.equal(detachedRes.status, 'detached');
  assert.equal(calls.at(-1).url, '/api/v7/swarm');

  nextReply = Response.json({ ok: true, swarm: { swarm_id: 'sw_1' } });
  await api.fetchSwarmRun('sw_1', { reader: 'coordinator', limit: 60 });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1?reader=coordinator&limit=60');

  nextReply = Response.json({ ok: true, up_to_post_id: 3, max_post_id: 8, post_count: 3, nodes: [], edges: [] });
  await api.fetchSwarmReplay('sw_1', 3);
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/replay?up_to=3');

  nextReply = Response.json({ ok: true, should_swarm: true, recommended_mode: 'swarm', shards: [] });
  await api.admitSwarm({ goal: 'Split auth and billing', candidate_files: ['src/auth/jwt.mjs', 'src/billing/ledger.mjs'], max_workers: 4 });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/admit');
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).headers['X-CollabHub-CSRF'], '1');
  assert.deepEqual(calls.at(-1).body.candidate_files, ['src/auth/jwt.mjs', 'src/billing/ledger.mjs']);

  nextReply = Response.json({ ok: true, swarm: { swarm_id: 'sw_new' } });
  await api.createSwarmRun({ title: 'Refactor', goal: 'Parallelize shards', mode: 'swarm' });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs');

  nextReply = Response.json({ ok: true, post: { post_id: 9 }, woken_members: ['verifier'], skipped_quota_paused: [] });
  await api.postSwarmMessage('sw_1', { sender: 'worker-1', kind: 'handoff', body: '@verifier ready', ticket_id: 'tk_1' });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/post');
  assert.equal(calls.at(-1).body.ticket_id, 'tk_1');

  nextReply = Response.json({ ok: true, status: 'stalled', nudge_sent: true, woken_members: ['verifier'], alerts: [] });
  await api.monitorSwarmRun('sw_1', { auto_nudge: true });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/monitor');
  assert.equal(calls.at(-1).body.auto_nudge, true);

  nextReply = Response.json({ ok: true, action: 'swap' });
  await api.mutateSwarmMember('sw_1', { action: 'swap', handle: 'worker-2', new_provider: 'agy' });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/member');
  assert.equal(calls.at(-1).body.new_provider, 'agy');

  nextReply = Response.json({ ok: true, claimed: true });
  await api.claimSwarmTicket('sw_1', { handle: 'worker-3', ticket_id: 'tk_5' });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/claim');

  nextReply = Response.json({ ok: true });
  await api.submitSwarmReview('sw_1', { ticket_id: 'tk_5', author: 'worker-3' });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/submit-review');

  nextReply = Response.json({ ok: true, cross_family: true });
  await api.verifySwarmTicket('sw_1', { ticket_id: 'tk_5', verifier: 'verifier', verdict: 'pass', summary: 'ok' });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/verify');
  assert.equal(calls.at(-1).body.verdict, 'pass');

  nextReply = Response.json({ ok: true, swarm_completed: false });
  await api.landSwarmTicket('sw_1', { ticket_id: 'tk_5', actor: 'coordinator', rebased_on_main: true });
  assert.equal(calls.at(-1).url, '/api/v7/swarm/runs/sw_1/land');
  assert.equal(calls.at(-1).body.rebased_on_main, true);
});

test('swarm offline ?demo=1 sandbox supports admit, create, board scrub/wake, replay, roster, and ticket pipeline', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => vite.close());
  const sb = await vite.ssrLoadModule('/src/lib/demoSandbox.ts');

  sb.resetDemoSandbox();

  // 1. Seeded swarm list and detail
  const list = sb.resolveDemoGet('/api/v7/swarm');
  assert.equal(list.ok, true);
  assert.ok(list.runs.length >= 2);
  const runId = list.runs[0].swarm_id;
  assert.equal(runId, 'sw_demo_auth_v7');

  const detail = sb.resolveDemoGet(`/api/v7/swarm/runs/${runId}`);
  assert.equal(detail.ok, true);
  assert.ok(detail.swarm.members.some((m) => m.state === 'working'));
  assert.ok(detail.swarm.members.some((m) => m.state === 'waiting'));
  assert.ok(detail.swarm.members.some((m) => m.state === 'quota_paused'));
  assert.ok(detail.swarm.members.some((m) => m.state === 'retired'));
  assert.equal(detail.swarm.board.unread_boundary_post_id, 5);
  assert.ok(detail.swarm.board.posts.some((p) => p.redacted_secrets > 0));
  assert.ok(detail.swarm.liveness.alerts.some((a) => a.code === 'quota_blocked_swarm'));
  assert.ok(detail.swarm.liveness.alerts.some((a) => a.code === 'compaction_drift_risk'));

  // 2. Time-travel replay slicing
  const replay = sb.resolveDemoGet(`/api/v7/swarm/runs/${runId}/replay?up_to=3`);
  assert.equal(replay.up_to_post_id, 3);
  assert.equal(replay.post_count, 3);
  assert.equal(replay.max_post_id, 8);
  assert.equal(replay.latest_post.post_id, 3);

  // 3. Admission gate: single file vs disjoint shards
  const singleAdmit = sb.resolveDemoPost('/api/v7/swarm/admit', {
    goal: 'Debug race condition in jwt.mjs',
    candidate_files: ['src/auth/jwt.mjs'],
  });
  assert.equal(singleAdmit.should_swarm, false);
  assert.equal(singleAdmit.recommended_mode, 'boost');

  const multiAdmit = sb.resolveDemoPost('/api/v7/swarm/admit', {
    goal: 'Parallelize auth, billing, and tests',
    candidate_files: ['src/auth/jwt.mjs', 'src/billing/ledger.mjs', 'test/auth.test.mjs'],
    max_workers: 4,
  });
  assert.equal(multiAdmit.should_swarm, true);
  assert.equal(multiAdmit.recommended_mode, 'swarm');
  assert.equal(multiAdmit.shards.length, 3);
  assert.ok(multiAdmit.verifier && multiAdmit.verifier.handle === 'verifier');

  // 4. Create new swarm from admitted shards
  const created = sb.resolveDemoPost('/api/v7/swarm/runs', {
    title: 'Admitted Parallel Run',
    goal: 'Execute admitted shards',
    mode: multiAdmit.recommended_mode,
    shards: multiAdmit.shards,
  });
  assert.equal(created.ok, true);
  assert.equal(created.swarm.tickets.length, 3);

  // 5. Board post: AgentLeak secret scrub + wake waiting + skip quota_paused
  const postRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/post`, {
    sender: 'coordinator',
    kind: 'signal',
    body: '@worker-3 @worker-2 please verify token sk-1234567890abcdef1234',
  });
  assert.equal(postRes.post.redacted_secrets, 1);
  assert.ok(postRes.post.body.includes('[REDACTED_SECRET]'));
  assert.ok(postRes.woken_members.includes('worker-3'));
  assert.ok(postRes.skipped_quota_paused.includes('worker-2'));

  // 6. Member lifecycle: swap quota_paused, salvage, retire
  const swapRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/member`, {
    action: 'swap',
    handle: 'worker-2',
    new_provider: 'agy',
  });
  assert.equal(swapRes.ok, true);
  assert.equal(swapRes.member.provider, 'agy');
  assert.equal(swapRes.member.state, 'working');

  const salvageRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/member`, {
    action: 'salvage',
    handle: 'worker-2',
    progress_summary: 'Handing off partial webhook queue edits',
  });
  assert.equal(salvageRes.ok, true);
  assert.equal(salvageRes.replacement.handle, 'worker-2-v2');
  assert.equal(salvageRes.replacement.compaction_count, 0);

  // 7. Ticket pipeline: claim -> submit-review -> anti-self-verify -> verify pass -> land
  const claimRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/claim`, {
    handle: 'worker-3',
    ticket_id: 'tk_test_05',
  });
  assert.equal(claimRes.claimed, true);
  assert.equal(claimRes.ticket.status, 'claimed');

  const submitRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/submit-review`, {
    ticket_id: 'tk_test_05',
    author: 'worker-3',
  });
  assert.equal(submitRes.ticket.status, 'in_review');

  assert.throws(
    () => sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/verify`, { ticket_id: 'tk_test_05', verifier: 'worker-3', verdict: 'pass', summary: 'self' }),
    /Anti-self-approval gate/,
  );

  const verifyRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/verify`, {
    ticket_id: 'tk_test_05',
    verifier: 'verifier',
    verdict: 'pass',
    summary: 'All integration checks green',
  });
  assert.equal(verifyRes.cross_family, true);
  assert.equal(verifyRes.ticket.status, 'verified');

  const landRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/land`, {
    ticket_id: 'tk_test_05',
    actor: 'coordinator',
    rebased_on_main: true,
  });
  assert.equal(landRes.ticket.status, 'landed');

  // 8. Monitor nudge
  const monRes = sb.resolveDemoPost(`/api/v7/swarm/runs/${runId}/monitor`, { auto_nudge: true });
  assert.equal(monRes.ok, true);
  assert.equal(monRes.nudge_sent, true);

  // Reset restores clean seed
  sb.resetDemoSandbox();
  assert.equal(sb.resolveDemoGet('/api/v7/swarm').runs.length, 2);
});
