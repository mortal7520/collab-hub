import assert from 'node:assert/strict';
import test from 'node:test';
import { clearChannelProjectAuthDenials, isChannelProjectAuthDenied, openHubDb, recordChannelProjectAuthDenied, upsertMemberStatus } from '../src/db.mjs';
import { checkExpiredCooldowns } from '../src/triggers.mjs';
import { deferQuotaWorkflowStep, resumeDeferredQuotaSteps } from '../src/workflow-quota-resume.mjs';
import { runDagWorkflow } from '../src/workflows.mjs';

const projectDir = process.cwd();
const member = 'muse';
const channel = 'muse-tailnet';

test('a quota-blocked workflow waits and resumes the original task once after a fresh channel probe', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const retryAt = new Date(Date.now() + 60_000);
  const after = new Date(retryAt.getTime() + 1);
  upsertMemberStatus(db, {
    member, channel, state: 'cooldown', cooldownUntil: retryAt.toISOString(), cooldownChannel: channel,
  });
  const batchId = 'apex-quota-test';
  const taskId = batchId + '_review';
  const result = await runDagWorkflow(db, {
    batchId, projectDir, waitSec: 0, saveReportToMemory: false,
    steps: [{ id: 'review', member, role: 'reviewer', prompt: 'Review synthetic text' }],
  }, { workspaceRoot: projectDir });
  assert.equal(result.dispatched_count, 0);
  assert.deepEqual(result.pending_steps, [{
    step: 'review', member, waiting_for: [], reason: 'provider_cooldown', retry_at: retryAt.toISOString(),
  }]);
  assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id=?').get(taskId), undefined);

  let sends = 0;
  const dispatch = async (database, packet) => {
    sends++;
    assert.equal(packet.taskId, taskId);
    assert.equal(packet.prompt, 'Review synthetic text');
    assert.equal(packet.member, member);
    const persistedAt = after.toISOString();
    database.prepare(`INSERT INTO tasks
      (task_id, batch_id, member, role, channel, project_dir, title, prompt, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      taskId, batchId, member, 'reviewer', channel, projectDir, 'Review', packet.prompt, 'completed', persistedAt, persistedAt,
    );
    return { state: 'completed' };
  };
  assert.deepEqual(await resumeDeferredQuotaSteps(db, { dispatch }), []);
  recordChannelProjectAuthDenied(db, { member, channel, projectDir });
  checkExpiredCooldowns(db, { nowIso: after.toISOString() });
  assert.equal(isChannelProjectAuthDenied(db, { member, channel, projectDir }), true);
  assert.deepEqual(await resumeDeferredQuotaSteps(db, { now: after, dispatch }), []);
  db.prepare("UPDATE member_status SET checked_at=?, state='online' WHERE member=?").run(after.toISOString(), member);
  assert.deepEqual(await resumeDeferredQuotaSteps(db, { now: after, dispatch }), []);
  assert.equal(sends, 0);

  // Simulate the separate, authorized project grant becoming available.
  clearChannelProjectAuthDenials(db, member);
  assert.equal(isChannelProjectAuthDenied(db, { member, channel, projectDir }), false);
  const results = await Promise.all([
    resumeDeferredQuotaSteps(db, { now: after, dispatch }),
    resumeDeferredQuotaSteps(db, { now: after, dispatch }),
  ]);
  assert.deepEqual(results.flat(), [taskId]);
  assert.equal(sends, 1);
  assert.deepEqual(await resumeDeferredQuotaSteps(db, { now: after, dispatch }), []);
  db.prepare("UPDATE tasks SET state='uncertain' WHERE task_id=?").run(taskId);
  deferQuotaWorkflowStep(db, {
    taskId, batchId, dependsOn: [],
    error: { code: 'PROVIDER_COOLDOWN', retry_at: retryAt.toISOString(), member, channel },
  });
  assert.deepEqual(await resumeDeferredQuotaSteps(db, { now: after, dispatch }), []);
  assert.equal(sends, 1);
});

test('uncertain provider errors do not enter the auto-resume queue', (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  assert.equal(deferQuotaWorkflowStep(db, {
    taskId: 'unknown-task', batchId: 'unknown-batch', dependsOn: [],
    error: { code: 'BATON_TIMEOUT_UNCERTAIN', retry_at: new Date().toISOString(), member, channel },
  }), null);
  assert.equal(db.prepare("SELECT count(*) AS total FROM events WHERE event_type='workflow.quota_wait'").get().total, 0);
});
