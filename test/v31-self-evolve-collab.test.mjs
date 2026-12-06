/**
 * CollabHub v3.1.0 — dedicated E2E regression suite (Phase 2B concurrency / path guards included).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createConsensusRound, recordConsensusVote, syncConsensusVotesFromTasks } from '../src/consensus.mjs';
import { upsertMemberStatus } from '../src/db.mjs';
import { handleToolCall } from '../src/mcp-server.mjs';
import { runPlaybook } from '../src/playbooks.mjs';
import { planDispatch } from '../src/prober.mjs';
import {
  SPECIALTY_LANES, TASK_CATEGORIES, TASK_SUB_LANES, classifyTaskIntent,
  decomposeFirstPrinciplesSquad, resolveTaskLane, selectAdversarialReviewer,
} from '../src/router.mjs';
import { verifyUpgradeTask } from '../src/self-evolution.mjs';
import { fireEventTriggers, listTriggers, runTriggerNow, saveTrigger } from '../src/triggers.mjs';
import { claimRoomPath, promoteInboxFile, releaseRoomClaim, renewRoomClaim, stageInboxFile } from '../src/workspace-room.mjs';
import {
  assertProps, countEvents, initGitRepo, insertTask, insertWorktree,
  makeRoomFixture, mkDir, seedRoster, withHubDb, withTempDir,
} from './shared-test-kit.mjs';

const CASE_FOLD_ROOM_PATHS = process.platform === 'win32' || process.platform === 'darwin';
const GIT_OK = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

const withHubTemp = (prefix, fn) => withHubDb((db) => withTempDir(prefix, (dir) => fn(db, dir), { real: true }));

function makeGitFixtureRepo(repoDir) {
  return initGitRepo(repoDir, {
    'package.json': `${JSON.stringify({ name: 'collabhub-v31-fixture', private: true, type: 'module' }, null, 2)}\n`,
    'smoke.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('v31 fixture smoke', () => { assert.equal(2 + 2, 4); });\n",
  }, { email: 'v31@fixture.local', name: 'V31 Fixture', message: 'fixture: v3.1 verify target' });
}

test('v3.1 router: specialty lanes, adversarial reviewer selection & strength-calibrated squad', () => {
  assert.ok(Object.isFrozen(SPECIALTY_LANES));
  assert.ok(Object.isFrozen(TASK_SUB_LANES));
  assert.deepEqual(Object.keys(SPECIALTY_LANES), ['backend_core', 'aesthetics_ui', 'copywriting_docs', 'grunt_ops', 'research_critique']);
  for (const [lane, spec] of Object.entries(SPECIALTY_LANES)) {
    assert.ok(spec.preferred_members.length > 0, `${lane} must declare preferred members`);
    assert.ok(spec.categories.length > 0, `${lane} must declare categories`);
    assert.ok(spec.sub_lanes && Object.keys(spec.sub_lanes).length >= 2, `${lane} must declare sub_lanes`);
    for (const category of spec.categories) assert.ok(TASK_CATEGORIES.includes(category), `${lane}: unknown category ${category}`);
    assert.ok(spec.summary.length > 10, `${lane} needs a human summary`);
  }
  assert.deepEqual(SPECIALTY_LANES.grunt_ops.preferred_members, ['dsh', 'agy-hy']);
  assert.deepEqual(SPECIALTY_LANES.copywriting_docs.preferred_members, ['agy']);
  assert.equal(resolveTaskLane({ prompt: '优化界面 CSS 配色审美和交互排版' }).lane, 'aesthetics_ui');
  assert.equal(resolveTaskLane({ prompt: '撰写双语 README 和产品文案' }).sub_lane_owner, 'agy');
  assert.equal(resolveTaskLane({ prompt: 'Fix SQLite transaction deadlock & concurrency race' }).sub_lane, 'concurrency_tx');

  // Adversarial reviewer: never the author, cross-family candidates get the +12 bonus.
  assert.equal(selectAdversarialReviewer([{ member: 'codex', score: 99, model_family: 'f1' }], { authorMember: 'codex' }), null);
  const crossFamily = selectAdversarialReviewer(
    [{ member: 'a', score: 10, model_family: 'fam-1' }, { member: 'b', score: 5, model_family: 'fam-2' }],
    { authorMember: 'author', authorFamily: 'fam-1' },
  );
  assert.equal(crossFamily.member, 'b');
  const sameFamily = selectAdversarialReviewer(
    [{ member: 'a', score: 10, model_family: 'fam-1' }, { member: 'b', score: 5, model_family: 'fam-1' }],
    { authorMember: 'author', authorFamily: 'fam-1' },
  );
  assert.equal(sameFamily.member, 'a');

  // Squad decomposition over a mixed roster (offline agents must never be selected).
  const roster = [
    ['codex', 'online'], ['dsh', 'online'], ['claude', 'online'], ['muse', 'idle'], ['agy', 'offline'],
  ].map(([member, state]) => ({ member, state, enabled: true, in_cooldown: false }));
  const goal = 'implement backend concurrency module';
  assert.deepEqual(classifyTaskIntent({ prompt: goal, role: 'implementer' }), { category: 'coding', complexity: 'medium', signals: ['matched:coding'] });

  const squad = decomposeFirstPrinciplesSquad(roster, { goal });
  assert.equal(squad.length, 5);
  assert.deepEqual(squad.map((lane) => lane.lane), Object.keys(SPECIALTY_LANES));
  const byLane = new Map(squad.map((lane) => [lane.lane, lane]));
  for (const [lane, member] of [['backend_core', 'codex'], ['aesthetics_ui', 'claude'], ['copywriting_docs', 'claude'], ['grunt_ops', 'dsh'], ['research_critique', 'muse']]) {
    assert.equal(byLane.get(lane).primary_member, member);
  }
  assert.equal(byLane.get('grunt_ops').subagent_worker_hint, 'agy-hy (flash subagent) + dsh');
  assert.equal(byLane.get('research_critique').subagent_worker_hint, 'muse + agy-hy (flash subagent)');
  for (const lane of squad) {
    assert.notEqual(lane.primary_member, 'agy', `${lane.lane} selected an offline member`);
    assert.ok(lane.adversarial_reviewer, `${lane.lane} needs an adversarial reviewer`);
    assert.notEqual(lane.adversarial_reviewer, lane.primary_member, `${lane.lane} reviewer must differ from author`);
    assert.match(lane.first_principles_brief, /^First-Principles & Adversarial Execution Contract/);
    assert.ok(lane.first_principles_brief.endsWith(`Goal: ${goal}`));
  }

  const fullOnlineSquad = decomposeFirstPrinciplesSquad(roster.map((m) => ({ ...m, state: 'online' })), { goal });
  assert.equal(fullOnlineSquad.find((l) => l.lane === 'copywriting_docs').primary_member, 'agy');

  // Empirical calibration flips the backend lane away from the default.
  const calibrated = decomposeFirstPrinciplesSquad(roster, {
    goal, calibrationMap: new Map([['codex::coding', { delta: -12 }], ['dsh::coding', { delta: 12 }]]),
  });
  assert.equal(calibrated.find((lane) => lane.lane === 'backend_core').primary_member, 'dsh');

  // No eligible members -> lanes still materialize with null assignments.
  const empty = decomposeFirstPrinciplesSquad([], { goal });
  assert.equal(empty.length, 5);
  for (const lane of empty) {
    assert.equal(lane.primary_member, null);
    assert.equal(lane.adversarial_reviewer, null);
  }
});

test('v3.1 team-sprint playbook: 5-lane strength squad, handoff, dispatch & consensus round', () => withHubTemp('collabhub-v31-', async (db, dir) => {
  const ws = path.join(dir, 'ws'), proj = mkDir(ws, 'demo-proj'), wts = mkDir(dir, 'wts');
  seedRoster(db);

  const dispatchedArgs = [];
  const result = await runPlaybook(db, {
    playbook: 'team-sprint', projectDir: proj, goal: 'implement backend concurrency module', members: ['dsh'], initRoom: false,
  }, {
    workspaceRoot: ws, extraRoots: [wts],
    buildHandoffPack: () => ({ artifact: { artifact_id: 'art_v31_fixture' } }),
    dispatchBackgroundTask: async (_db2, args) => {
      dispatchedArgs.push(args);
      return { task_id: `ts_${args.member}`, member: args.member, state: 'running', external_id: null };
    },
  });

  assertProps(result, {
    playbook: 'team-sprint', batch_id: /^pb_/,
    dispatched: [{ task_id: 'ts_dsh', member: 'dsh', state: 'running', external_id: null }], desktop_handoff_packets: [],
  });
  assert.equal(result.handoff_artifact.artifact_id, 'art_v31_fixture');
  assert.equal(result.squad.length, 5);
  assert.equal(dispatchedArgs.length, 1);
  assertProps(dispatchedArgs[0], { role: 'tester', asyncRun: true });
  for (const pat of [/First-Principles & Adversarial Execution Contract/, /Handoff artifact: art_v31_fixture/, /JSON vote containing stance/]) {
    assert.match(dispatchedArgs[0].prompt, pat);
  }

  assert.ok(result.consensus_round);
  assertProps(result.consensus_round.round, { members: ['dsh'], status: 'open', topic: 'implement backend concurrency module', room_id: null });
}));

test('v3.1 self-evolution: collab_evolve record dedupe + verifyUpgradeTask applied-state guard', (t) => {
  if (!GIT_OK) return t.skip('git is unavailable; worktree verification cannot run');
  return withHubTemp('collabhub-v31-evolve-', async (db, dir) => {
    const first = await handleToolCall(db, 'collab_evolve', {
      action: 'record', source: 'test-suite', category: 'testing', severity: 'medium', component: 'test/v31',
      title: 'v3.1 modules lack dedicated E2E coverage', evidence_summary: 'No test/v31-*.test.mjs in the suite',
      proposed_fix: 'Add v31 E2E regression suite',
    });
    assertProps(first.item, { item_id: /^imp_/, status: 'open', occurrences: 1 });

    // Same fingerprint => upsert increments occurrences instead of duplicating.
    const duplicate = await handleToolCall(db, 'collab_evolve', {
      action: 'record', source: 'test-suite', category: 'testing', component: 'test/v31',
      title: 'v3.1 modules lack dedicated E2E coverage', severity: 'critical',
    });
    assertProps(duplicate.item, { item_id: first.item.item_id, occurrences: 2, severity: 'critical' });
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM improvement_items').get().c), 1);

    const listed = await handleToolCall(db, 'collab_evolve', { action: 'list', category: 'testing', limit: 10 });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].item_id, first.item.item_id);
    assert.ok(listed.summary.open_total >= 1);
    assert.equal(listed.summary.applied_total, 0);

    await assert.rejects(() => handleToolCall(db, 'collab_evolve', { action: 'verify_upgrade', item_id: first.item.item_id }), /has no linked_worktree_id/);

    const repo = path.join(dir, 'repo');
    const headSha = makeGitFixtureRepo(repo);
    insertWorktree(db, { taskId: 'wt_ev_v31fixture', repoDir: repo, branchName: 'collab/dsh/wt_ev_v31fixture', member: 'codex' });
    db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = ?, linked_task_id = ? WHERE item_id = ?")
      .run('wt_ev_v31fixture', 'ch_ev_v31fixture', first.item.item_id);

    const verified = await verifyUpgradeTask(db, { itemId: first.item.item_id, enqueue: false });
    assertProps(verified.verify, { passed: true, status: 'passed', head_sha: headSha });
    assertProps(verified.review, { dirty: false, head_sha: headSha });
    assertProps(verified.item, { status: 'ready_to_merge' });
    assert.equal(verified.item.after_metric.verify_passed, true);
    assert.equal(countEvents(db, 'evolve.verified'), 1);

    // Applied-state guard: already-applied upgrade must not regress status/metrics or re-log.
    db.prepare("UPDATE improvement_items SET status = 'applied', after_metric_json = ? WHERE item_id = ?")
      .run(JSON.stringify({ marker: 'keep-me', verify_passed: true }), first.item.item_id);
    const appliedBefore = db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(first.item.item_id);

    const reVerified = await verifyUpgradeTask(db, { itemId: first.item.item_id, enqueue: false });
    assert.equal(reVerified.verify.passed, true, 'guard must not block the verification run itself');
    assertProps(reVerified.item, { status: 'applied', after_metric: { marker: 'keep-me', verify_passed: true }, updated_at: appliedBefore.updated_at });
    assert.equal(countEvents(db, 'evolve.verified'), 1, 'applied items must not emit another evolve.verified event');

    // Dismissed items are equally terminal for the verify path.
    db.prepare("UPDATE improvement_items SET status = 'dismissed' WHERE item_id = ?").run(first.item.item_id);
    assert.equal((await verifyUpgradeTask(db, { itemId: first.item.item_id, enqueue: false })).item.status, 'dismissed');
  });
});

test('v3.1 shared room: stageInboxFile guards + case-aware claims & promote gates', () => withHubTemp('collabhub-v31-room-', async (db, dir) => {
  const { room } = await makeRoomFixture(db, dir, 'v31-guard-room', { goal: 'v3.1 shared-room guard fixture' });
  const roomId = room.room_id;
  const readRoomFile = (rel) => fs.readFileSync(path.join(room.room_dir, rel), 'utf8');

  const staged = stageInboxFile(db, { roomId, agent: 'codex', relPath: 'notes/plan.md', content: '# Plan\nship v3.1\n' });
  assertProps(staged, { ok: true, staged_path: 'inbox/codex/notes/plan.md', bytes: Buffer.byteLength('# Plan\nship v3.1\n') });
  assert.equal(readRoomFile(staged.staged_path), '# Plan\nship v3.1\n');
  assert.match(readRoomFile('ROOM-LOG.md'), /Staged `inbox\/codex\/notes\/plan\.md`/);

  // Path jail, secret scan, size cap and overwrite guard.
  const badStages = [
    [{ relPath: '../escape.md', content: 'x' }, /Invalid room claim path/],
    [{ relPath: 'notes/../../escape.md', content: 'x' }, /Invalid room claim path/],
    [{ relPath: '/etc/passwd', content: 'x' }, /Invalid room claim path/],
    [{ relPath: 'C:/windows/win.ini', content: 'x' }, /Invalid room claim path/],
    [{ relPath: 'leak.md', content: 'token=sk-proj-1234567890abcdefghijklmnop' }, /inline secret/i],
    [{ relPath: 'big.md', content: 'a'.repeat(256 * 1024 + 1) }, /exceeds 262144 byte limit/],
    [{ relPath: 'notes/plan.md', content: '# Plan v2\n', overwrite: false }, /already exists/],
  ];
  for (const [args, errRe] of badStages) {
    assert.throws(() => stageInboxFile(db, { roomId, agent: 'codex', ...args }), errRe);
  }
  assert.equal(stageInboxFile(db, { roomId, agent: 'codex', relPath: 'notes/plan.md', content: '# Plan v2\n' }).bytes, 10);
  assert.equal(readRoomFile('inbox/codex/notes/plan.md'), '# Plan v2\n');

  // Zone claim, parent/child overlap conflict, and same-owner lease renewal.
  const claim = claimRoomPath(db, { roomId, pathGlob: 'src/api/*', ownerAgent: 'codex' });
  assert.equal(claim.status, 'active');
  assert.throws(() => claimRoomPath(db, { roomId, pathGlob: 'src/api/routes.mjs', ownerAgent: 'claude' }), /CLAIM_CONFLICT/);
  const reClaim = claimRoomPath(db, { roomId, pathGlob: 'src/api/*', ownerAgent: 'codex', ttlMinutes: 45 });
  assert.equal(reClaim.claim_id, claim.claim_id);
  assert.ok(reClaim.lease_expires_at >= claim.lease_expires_at);

  // Case-awareness: Windows/macOS fold case for room paths, Linux is case-sensitive.
  claimRoomPath(db, { roomId, pathGlob: 'docs/readme.md', ownerAgent: 'claude' });
  const caseClaim = () => claimRoomPath(db, { roomId, pathGlob: 'DOCS/README.md', ownerAgent: 'muse' });
  if (CASE_FOLD_ROOM_PATHS) assert.throws(caseClaim, /CLAIM_CONFLICT/, 'case-folded hosts must treat DOCS/README.md as docs/readme.md');
  else assert.equal(caseClaim().status, 'active');

  // Promote destination denylist is case-insensitive on every platform.
  for (const destRelPath of ['CLAIMS.md', 'claims.md', 'Room-Log.md', 'inbox/plan.md']) {
    assert.throws(
      () => promoteInboxFile(db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath, confirmed: true }),
      /disallowed promote destination/,
    );
  }

  // Claim-gated promotion: another agent's staged file cannot land inside codex's zone.
  const claudeStaged = stageInboxFile(db, { roomId, agent: 'claude', relPath: 'overlap.md', content: 'overlapping edit\n' });
  assert.equal(claudeStaged.ok, true);
  assert.equal(claudeStaged.staged_path, 'inbox/claude/overlap.md');
  for (const confirmed of [true, false]) {
    assert.throws(
      () => promoteInboxFile(db, { roomId, agent: 'claude', relPath: 'overlap.md', destRelPath: 'src/api/overlap.md', confirmed }),
      /CLAIM_CONFLICT/,
      confirmed ? undefined : 'dry-run must surface the same lease conflict',
    );
  }

  // Owner dry-run then confirmed promote writes the file into the shared tree.
  assertProps(promoteInboxFile(db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'src/api/plan.md', confirmed: false }), { dry_run: true, destination_exists: false });
  assert.equal(fs.existsSync(path.join(room.room_dir, 'src/api/plan.md')), false);
  assert.equal(promoteInboxFile(db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'src/api/plan.md', confirmed: true }).dry_run, false);
  assert.equal(readRoomFile('src/api/plan.md'), '# Plan v2\n');
  assert.match(readRoomFile('ROOM-LOG.md'), /Promoted `inbox\/codex\/notes\/plan\.md` → `src\/api\/plan\.md`/);

  // Root-level promotion (destination parent == room root) must work and stay jailed.
  stageInboxFile(db, { roomId, agent: 'claude', relPath: 'root-note.md', content: 'root level note\n' });
  assert.equal(promoteInboxFile(db, { roomId, agent: 'claude', relPath: 'root-note.md', destRelPath: 'ROOT-NOTE.md', confirmed: true }).dry_run, false);
  assert.equal(readRoomFile('ROOT-NOTE.md'), 'root level note\n');
}));

test('v3.1 consensus: participant-only votes + idempotent task-vote ingestion & synthesis', () => withHubTemp('collabhub-v31-consensus-', async (db, dir) => {
  const proj = mkDir(dir, 'proj');
  const created = await createConsensusRound(db, {
    roundId: 'con_v31_guard', topic: 'Ship the v3.1 E2E regression suite?', members: ['codex', 'dsh'], projectDir: proj, autoDispatch: false,
  });
  assertProps(created.round, { members: ['codex', 'dsh'], status: 'open' });
  assert.deepEqual(created.votes ?? created.round.votes, []);
  assert.equal(created.dispatched.length, 0);

  // Non-participants and invalid stances are rejected before any write.
  assert.throws(() => recordConsensusVote(db, { roundId: 'con_v31_guard', member: 'muse', stance: 'approve', confidence: 0.9 }), /is not a participant/);
  assert.throws(() => recordConsensusVote(db, { roundId: 'con_v31_guard', member: 'codex', stance: 'ship-it' }), /Invalid stance/);
  const voted = recordConsensusVote(db, {
    roundId: 'con_v31_guard', member: 'codex', stance: 'approve', confidence: 0.9, rationale: 'guards covered',
  });
  assert.equal(voted.votes.length, 1);
  assert.equal(voted.verdict.decision, 'approved_quorum');

  const voteText = (stance, confidence, extra = '') => `Reviewed.\n\`\`\`json\n${JSON.stringify({ stance, confidence, rationale: `fixture ${stance}`, blockers: extra ? [extra] : [] })}\n\`\`\``;
  for (const [taskId, member, channel, state, resultText] of [
    ['con_v31_guard_dsh', 'dsh', 'dsh-baton', 'completed', voteText('approve', 0.8)],
    ['con_v31_guard_muse', 'muse', 'muse-tailnet', 'completed', voteText('reject', 0.95, 'not a participant')],
    ['con_v31_guard_pending', 'dsh', 'dsh-baton', 'running', ''],
    ['con_v31_guard_nojson', 'codex', 'desktop-native', 'completed', 'looks fine to me?'],
  ]) {
    insertTask(db, { taskId, batchId: 'con_v31_guard', projectDir: proj, member, role: 'reviewer', channel, title: 'consensus vote', prompt: 'vote', state, resultText });
  }

  const synced = await syncConsensusVotesFromTasks(db, 'con_v31_guard', { autoSynthesize: true });
  assert.deepEqual(synced.ingested_votes.map((v) => v.member), ['dsh']);
  assert.deepEqual(synced.pending_tasks.map((t) => t.task_id), ['con_v31_guard_pending']);
  assert.equal(synced.round.votes.length, 2, 'only participants with parseable votes are ingested');
  assert.equal(synced.round.status, 'synthesized');
  assert.equal(synced.round.verdict.decision, 'approved_unanimous');
  assert.deepEqual(synced.round.verdict.hard_blockers, [], 'non-participant blockers must never leak into the verdict');
  assert.equal(countEvents(db, 'consensus.synthesized'), 1);

  const resynced = await syncConsensusVotesFromTasks(db, 'con_v31_guard');
  assert.deepEqual(resynced.ingested_votes, []);
  assert.equal(resynced.round.votes.length, 2);
  assert.equal(resynced.round.verdict.decision, 'approved_unanimous');
  await assert.rejects(() => syncConsensusVotesFromTasks(db, 'con_missing'), /Consensus round not found/);
}));

test('v3.1 triggers: event-fire atomic claim, cooldown, filters & in-flight slot release', () => withHubTemp('collabhub-v31-triggers-', (db, dir) => {
  assert.throws(() => saveTrigger(db, { name: 'unsafe', kind: 'event', action: 'shell_exec', eventMatch: 'task.*' }), /Disallowed trigger action/);
  assert.throws(() => saveTrigger(db, { name: 'no match', kind: 'event', action: 'reconcile_stale_claims' }), /event_match pattern is required/);

  const trigger = saveTrigger(db, { name: 'v31 reconcile on task events', kind: 'event', action: 'reconcile_stale_claims', eventMatch: 'task.*' });
  assert.equal(trigger.enabled, true);
  assert.equal(trigger.run_count, 0);

  const fired = fireEventTriggers(db, { event_type: 'task.completed' }, { eventCooldownMs: 60000 });
  assert.equal(fired.length, 1);
  assert.equal(fired[0].status, 'ok');
  assert.match(fired[0].summary, /stale room claim/);
  let row = listTriggers(db).find((t) => t.trigger_id === trigger.trigger_id);
  assert.equal(row.run_count, 1);
  assert.ok(row.last_run_at);

  // Second immediate fire loses the atomic claim => cooldown guard holds.
  assert.deepEqual(fireEventTriggers(db, { event_type: 'task.completed' }, { eventCooldownMs: 60000 }), []);
  row = listTriggers(db).find((t) => t.trigger_id === trigger.trigger_id);
  assert.equal(row.run_count, 1);

  for (const ignored of ['room.created', 'trigger.executed', 'webhook.delivered', 'system.warning', 'evolve.recorded']) {
    assert.deepEqual(fireEventTriggers(db, { event_type: ignored }, { eventCooldownMs: 1000 }), []);
  }
  assert.deepEqual(fireEventTriggers(db, null), []);

  const disabled = saveTrigger(db, { name: 'v31 disabled trigger', kind: 'event', action: 'reconcile_stale_claims', eventMatch: 'task.*', enabled: false });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(fireEventTriggers(db, { event_type: 'task.failed' }, { eventCooldownMs: 1000 }), []);

  // Once cooldown elapses the same trigger runs again once.
  db.prepare('UPDATE automation_triggers SET last_run_at = ? WHERE trigger_id = ?').run(new Date(Date.now() - 5000).toISOString(), trigger.trigger_id);
  const refired = fireEventTriggers(db, { event_type: 'task.failed' }, { eventCooldownMs: 1000 });
  assert.equal(refired.length, 1);
  assert.equal(refired[0].trigger.run_count, 2);

  // Manual run releases in-flight slot even after an error.
  const backupTrigger = saveTrigger(db, { name: 'v31 backup trigger', kind: 'manual', action: 'hot_backup' });
  const notADir = path.join(dir, 'not-a-dir');
  fs.writeFileSync(notADir, 'x');
  assertProps(runTriggerNow(db, backupTrigger.trigger_id, { backupDir: notADir }), { status: 'error', summary: /EEXIST|file already exists/i });
  const recovered = runTriggerNow(db, backupTrigger.trigger_id, { backupDir: path.join(dir, 'backups') });
  assertProps(recovered, { status: 'ok', summary: /Backup OK/ });
  assertProps(recovered.trigger, { run_count: 2, last_status: 'ok' });
}));

test('v3.1 concurrent multi-task isolation: task_scope leases, active load balancing & independent dual team-sprints', () => withHubTemp('collabhub-v31-concurrent-', async (db, dir) => {
  const { room } = await makeRoomFixture(db, dir, 'v31-dual-room', { goal: 'v3.1 shared-room guard fixture' });
  const roomId = room.room_id;

  // 1. Two concurrent tasks run by the SAME agent (`codex`) with distinct `task_scope`.
  const c1 = claimRoomPath(db, { roomId, pathGlob: 'src/backend/*', ownerAgent: 'codex', taskScope: 'task_a', ttlMinutes: 30 });
  assert.equal(c1.task_scope, 'task_a');
  assert.throws(() => claimRoomPath(db, { roomId, pathGlob: 'src/backend/db.mjs', ownerAgent: 'codex', taskScope: 'task_b' }), /CLAIM_CONFLICT/);

  const c2 = claimRoomPath(db, { roomId, pathGlob: 'src/frontend/*', ownerAgent: 'codex', taskScope: 'task_b', ttlMinutes: 30 });
  assert.notEqual(c2.claim_id, c1.claim_id);
  assert.equal(c2.task_scope, 'task_b');
  const claimsMd = fs.readFileSync(path.join(room.room_dir, 'CLAIMS.md'), 'utf8');
  assert.match(claimsMd, /codex \(task_a\)/);
  assert.match(claimsMd, /codex \(task_b\)/);

  // Task B cannot renew, release, or promote into Task A's scoped lease even under same owner_agent.
  assert.throws(() => renewRoomClaim(db, { claimId: c1.claim_id, ownerAgent: 'codex', taskScope: 'task_b' }), /CLAIM_CONFLICT/);
  assert.throws(() => releaseRoomClaim(db, { claimId: c1.claim_id, ownerAgent: 'codex', taskScope: 'task_b' }), /CLAIM_CONFLICT/);
  stageInboxFile(db, { roomId, agent: 'codex', relPath: 'task_b/patch.js', content: '// task b\n' });
  assert.throws(() => promoteInboxFile(db, {
    roomId, agent: 'codex', relPath: 'task_b/patch.js', destRelPath: 'src/backend/db.mjs', taskScope: 'task_b', confirmed: true,
  }), /CLAIM_CONFLICT/);

  const promoted = promoteInboxFile(db, {
    roomId, agent: 'codex', relPath: 'task_b/patch.js', destRelPath: 'src/frontend/patch.js', taskScope: 'task_b', confirmed: true,
  });
  assert.equal(promoted.ok, true);
  releaseRoomClaim(db, { claimId: c2.claim_id, ownerAgent: 'codex', taskScope: 'task_b' });
  const remaining = db.prepare("SELECT claim_id, task_scope FROM room_claims WHERE room_id = ? AND status = 'active'").all(roomId);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].claim_id, c1.claim_id);

  // 2. planDispatch exposes active_task_count and steers concurrent work toward idle peer.
  upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'codex ready' });
  upsertMemberStatus(db, { member: 'claude', channel: 'desktop-native', state: 'online', detail: 'claude ready' });
  const beforeLoad = planDispatch(db, { role: 'implementer', prompt: 'Implement backend API endpoint' });
  assert.equal(beforeLoad.recommended.member, 'codex');
  assert.equal(beforeLoad.recommended.active_task_count, 0);

  for (let i = 0; i < 3; i += 1) {
    insertTask(db, { taskId: `busy_codex_${i}`, batchId: 'batch_busy', projectDir: dir, member: 'codex', title: 'busy', prompt: 'busy', state: 'running' });
  }
  const underLoad = planDispatch(db, { role: 'implementer', prompt: 'Implement feature module' });
  const codexCand = underLoad.candidates.find((c) => c.member === 'codex');
  assert.equal(codexCand.active_task_count, 3);
  assert.ok(codexCand.routing_reasons.some((r) => r.startsWith('active_load=3(')));

  // 3. Running two independent team-sprint playbooks in parallel produces two isolated sets.
  upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'dsh ready' });
  const projA = mkDir(dir, 'proj-alpha'), projB = mkDir(dir, 'proj-beta');
  const sprintDeps = {
    workspaceRoot: dir,
    dispatchBackgroundTask: async (_db, args) => ({ task_id: `t_${args.batchId}_${args.member}`, member: args.member, state: 'running' }),
  };
  const [sA, sB] = await Promise.all([
    runPlaybook(db, { playbook: 'team-sprint', batchId: 'pb_alpha_set', projectDir: projA, goal: 'Alpha backend' }, sprintDeps),
    runPlaybook(db, { playbook: 'team-sprint', batchId: 'pb_beta_set', projectDir: projB, goal: 'Beta linux test' }, sprintDeps),
  ]);
  assert.equal(sA.batch_id, 'pb_alpha_set');
  assert.equal(sB.batch_id, 'pb_beta_set');
  assert.notEqual(sA.room.room_id, sB.room.room_id);
  assert.notEqual(sA.handoff_artifact.artifact_id, sB.handoff_artifact.artifact_id);
  assert.equal(sA.consensus_round.round.round_id, 'pb_alpha_set');
  assert.equal(sB.consensus_round.round.round_id, 'pb_beta_set');
}));
