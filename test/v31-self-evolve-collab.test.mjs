/**
 * CollabHub v3.1.0 — dedicated E2E regression suite (Phase 2B concurrency / path guards included).
 *
 * Covers, against a real `openHubDb(":memory:")` plus real temp dirs:
 *  1. Strength router: SPECIALTY_LANES, selectAdversarialReviewer, decomposeFirstPrinciplesSquad,
 *     empirical calibration override, and the `team-sprint` playbook (5-lane squad + consensus).
 *  2. Self-evolution: `collab_evolve` record/list dedupe, verify-before-dispatch refusal, and the
 *     `verifyUpgradeTask` applied-state guard (already-applied items never regress / never re-log).
 *  3. Shared rooms: `stageInboxFile` jail/secret/size/overwrite guards, case-aware claim conflicts,
 *     case-insensitive promote destination denylist, and claim-gated promotion.
 *  4. Consensus: non-participant vote rejection, task-vote ingestion (idempotent), auto-synthesize.
 *  5. Triggers: `fireEventTriggers` atomic claim/cooldown + re-entry slot release after an error.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createConsensusRound, recordConsensusVote, syncConsensusVotesFromTasks,
} from '../src/consensus.mjs';
import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { handleToolCall } from '../src/mcp-server.mjs';
import { runPlaybook } from '../src/playbooks.mjs';
import { planDispatch } from '../src/prober.mjs';
import {
  SPECIALTY_LANES, TASK_CATEGORIES, TASK_SUB_LANES, classifyTaskIntent, decomposeFirstPrinciplesSquad,
  resolveTaskLane, selectAdversarialReviewer,
} from '../src/router.mjs';
import { verifyUpgradeTask } from '../src/self-evolution.mjs';
import { fireEventTriggers, listTriggers, runTriggerNow, saveTrigger } from '../src/triggers.mjs';
import {
  claimRoomPath, createCollabRoom, promoteInboxFile, releaseRoomClaim, renewRoomClaim, stageInboxFile,
} from '../src/workspace-room.mjs';

const CASE_FOLD_ROOM_PATHS = process.platform === 'win32' || process.platform === 'darwin';

function makeHub() {
  const db = openHubDb(':memory:');
  return { db, close: () => db.close() };
}

function makeTempRoot(prefix = 'collabhub-v31-') {
  const dir = (fs.realpathSync.native || fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const GIT_OK = gitAvailable();

/** Minimal committed git repo that `verifyWorktree` can run `node --test` inside. */
function makeGitFixtureRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'package.json'), `${JSON.stringify({ name: 'collabhub-v31-fixture', private: true, type: 'module' }, null, 2)}\n`);
  fs.writeFileSync(path.join(repoDir, 'smoke.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "test('v31 fixture smoke', () => { assert.equal(2 + 2, 4); });",
    '',
  ].join('\n'));
  const quiet = { cwd: repoDir, stdio: 'ignore' };
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', ['-c', 'user.email=v31@fixture.local', '-c', 'user.name=V31 Fixture', 'commit', '-m', 'fixture: v3.1 verify target'], quiet);
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function seedRoster(db) {
  upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'claude', channel: 'claude-cli', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'muse', channel: 'muse-tailnet', state: 'idle', sessions: [], detail: 'idle' });
  upsertMemberStatus(db, { member: 'agy', channel: 'desktop-native', state: 'offline', sessions: [], detail: 'offline' });
}

function countEvents(db, eventType) {
  return Number(db.prepare('SELECT COUNT(*) AS c FROM events WHERE event_type = ?').get(eventType)?.c || 0);
}

async function makeRoomFixture(db, rootDir, name) {
  const ws = path.join(rootDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const room = await createCollabRoom(db, {
    name,
    goal: 'v3.1 shared-room guard fixture',
    createGitRepo: false,
    writeAgentPointers: false,
    workspaceRoot: ws,
    confirmed: true,
    discoverDeps: {
      probeLocalEndpoint: async (entry) => ({ ...entry, reachable: false, models: [] }),
      locateBinary: async () => null,
    },
  });
  assert.equal(room.ok, true);
  assert.equal(room.dry_run, false);
  return { ws, room };
}

test('v3.1 router: specialty lanes, adversarial reviewer selection & strength-calibrated squad', () => {
  // 1. Lane table is frozen, references real categories, and names preferred members.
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

  // 2. Adversarial reviewer: never the author, cross-family candidates get the +12 bonus.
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

  // 3. Squad decomposition over a mixed roster (offline agents must never be selected).
  const roster = [
    { member: 'codex', state: 'online', enabled: true, in_cooldown: false },
    { member: 'dsh', state: 'online', enabled: true, in_cooldown: false },
    { member: 'claude', state: 'online', enabled: true, in_cooldown: false },
    { member: 'muse', state: 'idle', enabled: true, in_cooldown: false },
    { member: 'agy', state: 'offline', enabled: true, in_cooldown: false },
  ];
  const goal = 'implement backend concurrency module';
  assert.deepEqual(classifyTaskIntent({ prompt: goal, role: 'implementer' }), { category: 'coding', complexity: 'medium', signals: ['matched:coding'] });

  const squad = decomposeFirstPrinciplesSquad(roster, { goal });
  assert.equal(squad.length, 5);
  assert.deepEqual(squad.map((lane) => lane.lane), Object.keys(SPECIALTY_LANES));
  const byLane = new Map(squad.map((lane) => [lane.lane, lane]));
  assert.equal(byLane.get('backend_core').primary_member, 'codex');
  assert.equal(byLane.get('aesthetics_ui').primary_member, 'claude');
  // Offline `agy` falls back cleanly on copywriting_docs, then wins when `agy` is online:
  assert.equal(byLane.get('copywriting_docs').primary_member, 'claude');
  assert.equal(byLane.get('grunt_ops').primary_member, 'dsh');
  assert.equal(byLane.get('research_critique').primary_member, 'muse');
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

  // 4. Empirical calibration (the v3.1 feedback loop) flips the backend lane away from the default.
  const calibrated = decomposeFirstPrinciplesSquad(roster, {
    goal,
    calibrationMap: new Map([['codex::coding', { delta: -12 }], ['dsh::coding', { delta: 12 }]]),
  });
  assert.equal(calibrated.find((lane) => lane.lane === 'backend_core').primary_member, 'dsh');

  // 5. No eligible members -> lanes still materialize, but with null assignments.
  const empty = decomposeFirstPrinciplesSquad([], { goal });
  assert.equal(empty.length, 5);
  for (const lane of empty) {
    assert.equal(lane.primary_member, null);
    assert.equal(lane.adversarial_reviewer, null);
  }
});

test('v3.1 team-sprint playbook: 5-lane strength squad, handoff, dispatch & consensus round', async () => {
  const hub = makeHub();
  const tmp = makeTempRoot();
  const ws = path.join(tmp.dir, 'ws');
  const proj = path.join(ws, 'demo-proj');
  const wts = path.join(tmp.dir, 'wts');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(wts, { recursive: true });

  try {
    seedRoster(hub.db);
    const dispatchedArgs = [];
    const result = await runPlaybook(hub.db, {
      playbook: 'team-sprint',
      projectDir: proj,
      goal: 'implement backend concurrency module',
      members: ['dsh'],
      initRoom: false,
    }, {
      workspaceRoot: ws,
      extraRoots: [wts],
      buildHandoffPack: () => ({ artifact: { artifact_id: 'art_v31_fixture' } }),
      dispatchBackgroundTask: async (db2, args) => {
        dispatchedArgs.push(args);
        return { task_id: `ts_${args.member}`, member: args.member, state: 'running', external_id: null };
      },
    });

    assert.equal(result.playbook, 'team-sprint');
    assert.match(result.batch_id, /^pb_/);
    assert.equal(result.handoff_artifact.artifact_id, 'art_v31_fixture');
    assert.equal(result.squad.length, 5);
    // Offline `agy` is filtered out; the explicitly requested background member is dispatched.
    assert.deepEqual(result.dispatched, [{ task_id: 'ts_dsh', member: 'dsh', state: 'running', external_id: null }]);
    assert.deepEqual(result.desktop_handoff_packets, []);
    assert.equal(dispatchedArgs.length, 1);
    assert.equal(dispatchedArgs[0].role, 'tester');
    assert.equal(dispatchedArgs[0].asyncRun, true);
    assert.match(dispatchedArgs[0].prompt, /First-Principles & Adversarial Execution Contract/);
    assert.match(dispatchedArgs[0].prompt, /Handoff artifact: art_v31_fixture/);
    assert.match(dispatchedArgs[0].prompt, /JSON vote containing stance/);

    // The consensus round opened by team-sprint only lists dispatched participants.
    assert.ok(result.consensus_round);
    assert.deepEqual(result.consensus_round.round.members, ['dsh']);
    assert.equal(result.consensus_round.round.status, 'open');
    assert.equal(result.consensus_round.round.topic, 'implement backend concurrency module');
    assert.equal(result.consensus_round.round.room_id, null);
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.1 self-evolution: collab_evolve record dedupe + verifyUpgradeTask applied-state guard', async (t) => {
  if (!GIT_OK) return t.skip('git is unavailable; worktree verification cannot run');
  const hub = makeHub();
  const tmp = makeTempRoot('collabhub-v31-evolve-');
  try {
    const first = await handleToolCall(hub.db, 'collab_evolve', {
      action: 'record',
      source: 'test-suite',
      category: 'testing',
      severity: 'medium',
      component: 'test/v31',
      title: 'v3.1 modules lack dedicated E2E coverage',
      evidence_summary: 'No test/v31-*.test.mjs in the suite',
      proposed_fix: 'Add v31 E2E regression suite',
    });
    assert.match(first.item.item_id, /^imp_/);
    assert.equal(first.item.status, 'open');
    assert.equal(first.item.occurrences, 1);

    // Same fingerprint => upsert increments occurrences instead of duplicating the item.
    const duplicate = await handleToolCall(hub.db, 'collab_evolve', {
      action: 'record',
      source: 'test-suite',
      category: 'testing',
      component: 'test/v31',
      title: 'v3.1 modules lack dedicated E2E coverage',
      severity: 'critical',
    });
    assert.equal(duplicate.item.item_id, first.item.item_id);
    assert.equal(duplicate.item.occurrences, 2);
    assert.equal(duplicate.item.severity, 'critical');
    assert.equal(Number(hub.db.prepare('SELECT COUNT(*) AS c FROM improvement_items').get().c), 1);

    const listed = await handleToolCall(hub.db, 'collab_evolve', { action: 'list', category: 'testing', limit: 10 });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].item_id, first.item.item_id);
    assert.ok(listed.summary.open_total >= 1);
    assert.equal(listed.summary.applied_total, 0);

    // verify_upgrade before dispatch_upgrade must be refused (no worktree link yet).
    await assert.rejects(
      () => handleToolCall(hub.db, 'collab_evolve', { action: 'verify_upgrade', item_id: first.item.item_id }),
      /has no linked_worktree_id/,
    );

    // Bind a real committed fixture repo as the upgrade worktree and verify it for real.
    const repo = path.join(tmp.dir, 'repo');
    const headSha = makeGitFixtureRepo(repo);
    const now = new Date().toISOString();
    hub.db.prepare(`
      INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run('wt_ev_v31fixture', repo, repo, repo, 'collab/dsh/wt_ev_v31fixture', 'codex', 'main', now, now);
    hub.db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = ?, linked_task_id = ? WHERE item_id = ?")
      .run('wt_ev_v31fixture', 'ch_ev_v31fixture', first.item.item_id);

    const verified = await verifyUpgradeTask(hub.db, { itemId: first.item.item_id, enqueue: false });
    assert.equal(verified.verify.passed, true);
    assert.equal(verified.verify.status, 'passed');
    assert.equal(verified.verify.head_sha, headSha);
    assert.equal(verified.review.dirty, false);
    assert.equal(verified.review.head_sha, headSha);
    assert.equal(verified.item.status, 'ready_to_merge');
    assert.equal(verified.item.after_metric.verify_passed, true);
    assert.equal(countEvents(hub.db, 'evolve.verified'), 1);

    // Applied-state guard: an already-applied upgrade must not regress status/metrics or re-log.
    hub.db.prepare("UPDATE improvement_items SET status = 'applied', after_metric_json = ? WHERE item_id = ?")
      .run(JSON.stringify({ marker: 'keep-me', verify_passed: true }), first.item.item_id);
    const appliedBefore = hub.db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(first.item.item_id);

    const reVerified = await verifyUpgradeTask(hub.db, { itemId: first.item.item_id, enqueue: false });
    assert.equal(reVerified.verify.passed, true, 'guard must not block the verification run itself');
    assert.equal(reVerified.item.status, 'applied');
    assert.deepEqual(reVerified.item.after_metric, { marker: 'keep-me', verify_passed: true });
    assert.equal(reVerified.item.updated_at, appliedBefore.updated_at);
    assert.equal(countEvents(hub.db, 'evolve.verified'), 1, 'applied items must not emit another evolve.verified event');

    // Dismissed items are equally terminal for the verify path.
    hub.db.prepare("UPDATE improvement_items SET status = 'dismissed' WHERE item_id = ?").run(first.item.item_id);
    const dismissed = await verifyUpgradeTask(hub.db, { itemId: first.item.item_id, enqueue: false });
    assert.equal(dismissed.item.status, 'dismissed');
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.1 shared room: stageInboxFile guards + case-aware claims & promote gates', async () => {
  const hub = makeHub();
  const tmp = makeTempRoot('collabhub-v31-room-');
  try {
    const { room } = await makeRoomFixture(hub.db, tmp.dir, 'v31-guard-room');
    const roomId = room.room_id;

    // Stage a deliverable inside inbox/<agent>/ — atomic write + room log entry.
    const staged = stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', content: '# Plan\nship v3.1\n' });
    assert.equal(staged.ok, true);
    assert.equal(staged.staged_path, 'inbox/codex/notes/plan.md');
    assert.equal(staged.bytes, Buffer.byteLength('# Plan\nship v3.1\n'));
    assert.equal(fs.readFileSync(path.join(room.room_dir, staged.staged_path), 'utf8'), '# Plan\nship v3.1\n');
    assert.match(fs.readFileSync(path.join(room.room_dir, 'ROOM-LOG.md'), 'utf8'), /Staged `inbox\/codex\/notes\/plan\.md`/);

    // Path jail, secret scan, size cap and overwrite guard.
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: '../escape.md', content: 'x' }), /Invalid room claim path/);
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/../../escape.md', content: 'x' }), /Invalid room claim path/);
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: '/etc/passwd', content: 'x' }), /Invalid room claim path/);
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'C:/windows/win.ini', content: 'x' }), /Invalid room claim path/);
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'leak.md', content: 'token=sk-proj-1234567890abcdefghijklmnop' }), /inline secret/i);
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'big.md', content: 'a'.repeat(256 * 1024 + 1) }), /exceeds 262144 byte limit/);
    assert.throws(() => stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', content: '# Plan v2\n', overwrite: false }), /already exists/);
    assert.equal(stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', content: '# Plan v2\n' }).bytes, 10);
    assert.equal(fs.readFileSync(path.join(room.room_dir, 'inbox/codex/notes/plan.md'), 'utf8'), '# Plan v2\n');

    // Zone claim, then a child path from another agent must conflict (parent/child overlap).
    const claim = claimRoomPath(hub.db, { roomId, pathGlob: 'src/api/*', ownerAgent: 'codex' });
    assert.equal(claim.status, 'active');
    assert.throws(
      () => claimRoomPath(hub.db, { roomId, pathGlob: 'src/api/routes.mjs', ownerAgent: 'claude' }),
      /CLAIM_CONFLICT/,
    );
    // Same owner re-claiming the same canonical path extends the existing lease (no duplicate row).
    const reClaim = claimRoomPath(hub.db, { roomId, pathGlob: 'src/api/*', ownerAgent: 'codex', ttlMinutes: 45 });
    assert.equal(reClaim.claim_id, claim.claim_id);
    assert.ok(reClaim.lease_expires_at >= claim.lease_expires_at);

    // Case-awareness: Windows/macOS fold case for room paths, Linux is case-sensitive.
    claimRoomPath(hub.db, { roomId, pathGlob: 'docs/readme.md', ownerAgent: 'claude' });
    const caseClaim = () => claimRoomPath(hub.db, { roomId, pathGlob: 'DOCS/README.md', ownerAgent: 'muse' });
    if (CASE_FOLD_ROOM_PATHS) {
      assert.throws(caseClaim, /CLAIM_CONFLICT/, 'case-folded hosts must treat DOCS/README.md as docs/readme.md');
    } else {
      const accepted = caseClaim();
      assert.equal(accepted.status, 'active');
    }

    // Promote destination denylist is case-insensitive on every platform.
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'CLAIMS.md', confirmed: true }),
      /disallowed promote destination/,
    );
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'claims.md', confirmed: true }),
      /disallowed promote destination/,
    );
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'Room-Log.md', confirmed: true }),
      /disallowed promote destination/,
    );
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'inbox/plan.md', confirmed: true }),
      /disallowed promote destination/,
    );

    // Claim-gated promotion: another agent's staged file cannot land inside codex's zone.
    // (Staged at `inbox/claude/` root — the destination parent is the agent inbox itself.)
    const claudeStaged = stageInboxFile(hub.db, { roomId, agent: 'claude', relPath: 'overlap.md', content: 'overlapping edit\n' });
    assert.equal(claudeStaged.ok, true);
    assert.equal(claudeStaged.staged_path, 'inbox/claude/overlap.md');
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId, agent: 'claude', relPath: 'overlap.md', destRelPath: 'src/api/overlap.md', confirmed: true }),
      /CLAIM_CONFLICT/,
    );
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId, agent: 'claude', relPath: 'overlap.md', destRelPath: 'src/api/overlap.md', confirmed: false }),
      /CLAIM_CONFLICT/,
      'dry-run must surface the same lease conflict',
    );

    // Owner dry-run then confirmed promote writes the file into the shared tree.
    const dry = promoteInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'src/api/plan.md', confirmed: false });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.destination_exists, false);
    assert.equal(fs.existsSync(path.join(room.room_dir, 'src/api/plan.md')), false);
    const live = promoteInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'notes/plan.md', destRelPath: 'src/api/plan.md', confirmed: true });
    assert.equal(live.dry_run, false);
    assert.equal(fs.readFileSync(path.join(room.room_dir, 'src/api/plan.md'), 'utf8'), '# Plan v2\n');
    assert.match(fs.readFileSync(path.join(room.room_dir, 'ROOM-LOG.md'), 'utf8'), /Promoted `inbox\/codex\/notes\/plan\.md` → `src\/api\/plan\.md`/);

    // Root-level promotion (destination parent == room root) must work and stay jailed.
    stageInboxFile(hub.db, { roomId, agent: 'claude', relPath: 'root-note.md', content: 'root level note\n' });
    const rootPromoted = promoteInboxFile(hub.db, { roomId, agent: 'claude', relPath: 'root-note.md', destRelPath: 'ROOT-NOTE.md', confirmed: true });
    assert.equal(rootPromoted.dry_run, false);
    assert.equal(fs.readFileSync(path.join(room.room_dir, 'ROOT-NOTE.md'), 'utf8'), 'root level note\n');
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.1 consensus: participant-only votes + idempotent task-vote ingestion & synthesis', async () => {
  const hub = makeHub();
  const tmp = makeTempRoot('collabhub-v31-consensus-');
  const proj = path.join(tmp.dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  try {
    const created = await createConsensusRound(hub.db, {
      roundId: 'con_v31_guard',
      topic: 'Ship the v3.1 E2E regression suite?',
      members: ['codex', 'dsh'],
      projectDir: proj,
      autoDispatch: false,
    });
    assert.deepEqual(created.round.members, ['codex', 'dsh']);
    assert.equal(created.round.status, 'open');
    assert.deepEqual(created.votes ?? created.round.votes, []);
    assert.equal(created.dispatched.length, 0);

    // Non-participants are rejected before any write.
    assert.throws(
      () => recordConsensusVote(hub.db, { roundId: 'con_v31_guard', member: 'muse', stance: 'approve', confidence: 0.9 }),
      /is not a participant/,
    );
    assert.throws(
      () => recordConsensusVote(hub.db, { roundId: 'con_v31_guard', member: 'codex', stance: 'ship-it' }),
      /Invalid stance/,
    );
    const voted = recordConsensusVote(hub.db, {
      roundId: 'con_v31_guard', member: 'codex', stance: 'approve', confidence: 0.9, rationale: 'guards covered',
    });
    assert.equal(voted.votes.length, 1);
    assert.equal(voted.verdict.decision, 'approved_quorum');

    const now = new Date().toISOString();
    const insertTask = hub.db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, result_text, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'reviewer', ?, 'consensus vote', 'vote', ?, ?, ?, ?)
    `);
    const voteText = (stance, confidence, extra = '') => `Reviewed.\n\`\`\`json\n${JSON.stringify({ stance, confidence, rationale: `fixture ${stance}`, blockers: extra ? [extra] : [] })}\n\`\`\``;
    insertTask.run('con_v31_guard_dsh', 'con_v31_guard', proj, 'dsh', 'dsh-baton', 'completed', voteText('approve', 0.8), now, now);
    insertTask.run('con_v31_guard_muse', 'con_v31_guard', proj, 'muse', 'muse-tailnet', 'completed', voteText('reject', 0.95, 'not a participant'), now, now);
    insertTask.run('con_v31_guard_pending', 'con_v31_guard', proj, 'dsh', 'dsh-baton', 'running', '', now, now);
    insertTask.run('con_v31_guard_nojson', 'con_v31_guard', proj, 'codex', 'desktop-native', 'completed', 'looks fine to me?', now, now);

    const synced = await syncConsensusVotesFromTasks(hub.db, 'con_v31_guard', { autoSynthesize: true });
    assert.deepEqual(synced.ingested_votes.map((v) => v.member), ['dsh']);
    assert.deepEqual(synced.pending_tasks.map((t) => t.task_id), ['con_v31_guard_pending']);
    assert.equal(synced.round.votes.length, 2, 'only participants with parseable votes are ingested');
    assert.equal(synced.round.status, 'synthesized');
    assert.equal(synced.round.verdict.decision, 'approved_unanimous');
    assert.deepEqual(synced.round.verdict.hard_blockers, [], 'non-participant blockers must never leak into the verdict');
    assert.equal(countEvents(hub.db, 'consensus.synthesized'), 1);

    // Idempotent: the same task rows are never re-ingested.
    const resynced = await syncConsensusVotesFromTasks(hub.db, 'con_v31_guard');
    assert.deepEqual(resynced.ingested_votes, []);
    assert.equal(resynced.round.votes.length, 2);
    assert.equal(resynced.round.verdict.decision, 'approved_unanimous');

    // Unknown rounds are a hard error, not a silent success.
    await assert.rejects(() => syncConsensusVotesFromTasks(hub.db, 'con_missing'), /Consensus round not found/);
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.1 triggers: event-fire atomic claim, cooldown, filters & in-flight slot release', () => {
  const hub = makeHub();
  const tmp = makeTempRoot('collabhub-v31-triggers-');
  try {
    // Unsafe actions remain rejected at save time.
    assert.throws(() => saveTrigger(hub.db, { name: 'unsafe', kind: 'event', action: 'shell_exec', eventMatch: 'task.*' }), /Disallowed trigger action/);
    assert.throws(() => saveTrigger(hub.db, { name: 'no match', kind: 'event', action: 'reconcile_stale_claims' }), /event_match pattern is required/);

    const trigger = saveTrigger(hub.db, {
      name: 'v31 reconcile on task events',
      kind: 'event',
      action: 'reconcile_stale_claims',
      eventMatch: 'task.*',
    });
    assert.equal(trigger.enabled, true);
    assert.equal(trigger.run_count, 0);

    // First matching event executes and stamps last_run_at/run_count.
    const fired = fireEventTriggers(hub.db, { event_type: 'task.completed' }, { eventCooldownMs: 60000 });
    assert.equal(fired.length, 1);
    assert.equal(fired[0].status, 'ok');
    assert.match(fired[0].summary, /stale room claim/);
    let row = listTriggers(hub.db).find((t) => t.trigger_id === trigger.trigger_id);
    assert.equal(row.run_count, 1);
    assert.ok(row.last_run_at);

    // Second immediate fire loses the atomic claim => re-entry/cooldown guard holds.
    assert.deepEqual(fireEventTriggers(hub.db, { event_type: 'task.completed' }, { eventCooldownMs: 60000 }), []);
    row = listTriggers(hub.db).find((t) => t.trigger_id === trigger.trigger_id);
    assert.equal(row.run_count, 1);

    // Non-matching events, self-generated event namespaces and disabled triggers never fire.
    assert.deepEqual(fireEventTriggers(hub.db, { event_type: 'room.created' }, { eventCooldownMs: 1000 }), []);
    for (const ignored of ['trigger.executed', 'webhook.delivered', 'system.warning', 'evolve.recorded']) {
      assert.deepEqual(fireEventTriggers(hub.db, { event_type: ignored }, { eventCooldownMs: 1000 }), []);
    }
    assert.deepEqual(fireEventTriggers(hub.db, null), []);

    const disabled = saveTrigger(hub.db, {
      name: 'v31 disabled trigger', kind: 'event', action: 'reconcile_stale_claims', eventMatch: 'task.*', enabled: false,
    });
    assert.equal(disabled.enabled, false);
    assert.deepEqual(fireEventTriggers(hub.db, { event_type: 'task.failed' }, { eventCooldownMs: 1000 }), []);

    // Once the cooldown window has elapsed the same trigger may run again exactly once.
    hub.db.prepare('UPDATE automation_triggers SET last_run_at = ? WHERE trigger_id = ?')
      .run(new Date(Date.now() - 5000).toISOString(), trigger.trigger_id);
    const refired = fireEventTriggers(hub.db, { event_type: 'task.failed' }, { eventCooldownMs: 1000 });
    assert.equal(refired.length, 1);
    assert.equal(refired[0].trigger.run_count, 2);

    // Manual run bypasses the event claim, but the in-flight slot is always released on error:
    // an invalid backupDir fails, and the very next run still executes instead of being skipped.
    const backupTrigger = saveTrigger(hub.db, { name: 'v31 backup trigger', kind: 'manual', action: 'hot_backup' });
    const notADir = path.join(tmp.dir, 'not-a-dir');
    fs.writeFileSync(notADir, 'x');
    const errored = runTriggerNow(hub.db, backupTrigger.trigger_id, { backupDir: notADir });
    assert.equal(errored.status, 'error');
    assert.match(errored.summary, /EEXIST|file already exists/i);
    const recovered = runTriggerNow(hub.db, backupTrigger.trigger_id, { backupDir: path.join(tmp.dir, 'backups') });
    assert.equal(recovered.status, 'ok');
    assert.match(recovered.summary, /Backup OK/);
    assert.equal(recovered.trigger.run_count, 2);
    assert.equal(recovered.trigger.last_status, 'ok');
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.1 concurrent multi-task isolation: task_scope leases, active load balancing & independent dual team-sprints', async () => {
  const hub = makeHub();
  const tmp = makeTempRoot('collabhub-v31-concurrent-');
  try {
    const { room } = await makeRoomFixture(hub.db, tmp.dir, 'v31-dual-room');
    const roomId = room.room_id;

    // 1. Two concurrent tasks run by the SAME agent (`codex`) with distinct `task_scope`
    const c1 = claimRoomPath(hub.db, {
      roomId, pathGlob: 'src/backend/*', ownerAgent: 'codex', taskScope: 'task_a', ttlMinutes: 30,
    });
    assert.equal(c1.task_scope, 'task_a');

    // Overlapping path under a different task_scope raises CLAIM_CONFLICT even for the same agent!
    assert.throws(
      () => claimRoomPath(hub.db, { roomId, pathGlob: 'src/backend/db.mjs', ownerAgent: 'codex', taskScope: 'task_b' }),
      /CLAIM_CONFLICT/,
    );

    // Non-overlapping path under task_b acquires an independent claim and leaves CLAIMS.md labeled per scope
    const c2 = claimRoomPath(hub.db, {
      roomId, pathGlob: 'src/frontend/*', ownerAgent: 'codex', taskScope: 'task_b', ttlMinutes: 30,
    });
    assert.notEqual(c2.claim_id, c1.claim_id);
    assert.equal(c2.task_scope, 'task_b');
    const claimsMd = fs.readFileSync(path.join(room.room_dir, 'CLAIMS.md'), 'utf8');
    assert.match(claimsMd, /codex \(task_a\)/);
    assert.match(claimsMd, /codex \(task_b\)/);

    // Task B cannot renew, release, or promote into Task A's scoped lease even under the same owner_agent
    assert.throws(() => renewRoomClaim(hub.db, { claimId: c1.claim_id, ownerAgent: 'codex', taskScope: 'task_b' }), /CLAIM_CONFLICT/);
    assert.throws(() => releaseRoomClaim(hub.db, { claimId: c1.claim_id, ownerAgent: 'codex', taskScope: 'task_b' }), /CLAIM_CONFLICT/);
    stageInboxFile(hub.db, { roomId, agent: 'codex', relPath: 'task_b/patch.js', content: '// task b\n' });
    assert.throws(
      () => promoteInboxFile(hub.db, {
        roomId, agent: 'codex', relPath: 'task_b/patch.js', destRelPath: 'src/backend/db.mjs', taskScope: 'task_b', confirmed: true,
      }),
      /CLAIM_CONFLICT/,
    );

    // Releasing task_b leaves task_a lease intact; scoped promote into task_b's zone succeeds before release
    const promoted = promoteInboxFile(hub.db, {
      roomId, agent: 'codex', relPath: 'task_b/patch.js', destRelPath: 'src/frontend/patch.js', taskScope: 'task_b', confirmed: true,
    });
    assert.equal(promoted.ok, true);
    releaseRoomClaim(hub.db, { claimId: c2.claim_id, ownerAgent: 'codex', taskScope: 'task_b' });
    const remaining = hub.db.prepare("SELECT claim_id, task_scope FROM room_claims WHERE room_id = ? AND status = 'active'").all(roomId);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].claim_id, c1.claim_id);

    // 2. planDispatch exposes active_task_count and steers concurrent work toward idle peer
    upsertMemberStatus(hub.db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'codex ready' });
    upsertMemberStatus(hub.db, { member: 'claude', channel: 'desktop-native', state: 'online', detail: 'claude ready' });
    const beforeLoad = planDispatch(hub.db, { role: 'implementer', prompt: 'Implement backend API endpoint' });
    assert.equal(beforeLoad.recommended.member, 'codex');
    assert.equal(beforeLoad.recommended.active_task_count, 0);

    const now = new Date().toISOString();
    for (let i = 0; i < 3; i += 1) {
      hub.db.prepare(`
        INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
        VALUES (?, 'batch_busy', ?, 'codex', 'implementer', 'desktop-native', 'busy', 'busy', 'running', ?, ?)
      `).run(`busy_codex_${i}`, tmp.dir, now, now);
    }
    const underLoad = planDispatch(hub.db, { role: 'implementer', prompt: 'Implement feature module' });
    const codexCand = underLoad.candidates.find((c) => c.member === 'codex');
    assert.equal(codexCand.active_task_count, 3);
    assert.ok(codexCand.routing_reasons.some((r) => r.startsWith('active_load=3(')));

    // 3. Running two independent team-sprint playbooks in parallel produces two isolated sets
    upsertMemberStatus(hub.db, { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'dsh ready' });
    const projA = path.join(tmp.dir, 'proj-alpha');
    const projB = path.join(tmp.dir, 'proj-beta');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    const sprintDeps = {
      workspaceRoot: tmp.dir,
      dispatchBackgroundTask: async (_db, args) => ({ task_id: `t_${args.batchId}_${args.member}`, member: args.member, state: 'running' }),
    };
    const [sA, sB] = await Promise.all([
      runPlaybook(hub.db, { playbook: 'team-sprint', batchId: 'pb_alpha_set', projectDir: projA, goal: 'Alpha backend' }, sprintDeps),
      runPlaybook(hub.db, { playbook: 'team-sprint', batchId: 'pb_beta_set', projectDir: projB, goal: 'Beta linux test' }, sprintDeps),
    ]);
    assert.equal(sA.batch_id, 'pb_alpha_set');
    assert.equal(sB.batch_id, 'pb_beta_set');
    assert.notEqual(sA.room.room_id, sB.room.room_id);
    assert.notEqual(sA.handoff_artifact.artifact_id, sB.handoff_artifact.artifact_id);
    assert.equal(sA.consensus_round.round.round_id, 'pb_alpha_set');
    assert.equal(sB.consensus_round.round.round_id, 'pb_beta_set');
  } finally {
    hub.close();
    tmp.cleanup();
  }
});
