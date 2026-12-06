import assert from 'node:assert/strict';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { saveRecipe } from '../src/recipes.mjs';
import { registerAgent } from '../src/registry.mjs';
import { runDagWorkflow } from '../src/workflows.mjs';

function fixture(t) {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  registerAgent(db, {
    agentId: 'fixture-cli',
    name: 'Fixture',
    driver: 'generic-cli',
    roles: ['researcher'],
    config: { command: process.execPath },
  });

  // Recipes supply prompt content. The workflow API defines and validates the edges.
  const recipe = saveRecipe(db, {
    recipeId: 'dag-fixture',
    title: 'DAG fixture',
    prompt: 'Synthetic workflow input',
  });
  const calls = [];
  const projectDir = process.cwd();
  return {
    db,
    calls,
    step: (id, depends_on = []) => ({
      id,
      depends_on,
      member: 'fixture-cli',
      role: recipe.role,
      prompt: recipe.prompt,
      auto_inject_context: false,
      inject_guardrails: false,
    }),
    run: (steps) => runDagWorkflow(db, {
      batchId: 'fixture',
      projectDir,
      steps,
      waitSec: 1,
      saveReportToMemory: false,
    }, {
      workspaceRoot: projectDir,
      extraRoots: [],
      runGenericCli: async (_agent, { taskId, prompt }) => {
        calls.push({ taskId, prompt });
        return { stdout: prompt, exitCode: 0 };
      },
    }),
  };
}

test('a diamond workflow runs its shared recipe-backed upstream once', async (t) => {
  const { calls, step, run } = fixture(t);
  const result = await run([
    step('join', ['left', 'right']),
    step('left', ['root']),
    step('right', ['root']),
    step('root'),
  ]);

  assert.deepEqual(result.errors, []);
  assert.equal(result.all_completed, true);
  assert.deepEqual(result.pending_steps, []);
  const taskIds = calls.map(({ taskId }) => taskId);
  assert.deepEqual(taskIds.slice(0, 1), ['fixture_root']);
  assert.deepEqual(taskIds.slice(1, 3).sort(), ['fixture_left', 'fixture_right']);
  assert.deepEqual(taskIds.slice(3), ['fixture_join']);
  assert.ok(calls.every(({ prompt }) => prompt === 'Synthetic workflow input'));
});

test('a cycle rejects the whole workflow before planning or dispatch', async (t) => {
  const { db, calls, step, run } = fixture(t);
  await assert.rejects(
    () => run([step('root'), step('left', ['right']), step('right', ['left'])]),
    { message: 'Workflow steps contain a dependency cycle' },
  );

  assert.deepEqual(db.prepare('SELECT batch_id FROM workflow_plans').all(), []);
  assert.deepEqual(db.prepare('SELECT task_id FROM tasks').all(), []);
  assert.deepEqual(calls, []);
});

test('repeated dependencies retain their order and multiplicity without redispatching steps', async (t) => {
  const { db, calls, step, run } = fixture(t);
  const steps = [step('join', ['left', 'right', 'left']), step('left'), step('right')];
  const result = await run(steps);

  assert.deepEqual(result.errors, []);
  assert.equal(result.all_completed, true);
  assert.deepEqual(calls.map(({ taskId }) => taskId).sort(), [
    'fixture_join', 'fixture_left', 'fixture_right',
  ]);
  const plan = db.prepare('SELECT plan_json FROM workflow_plans WHERE batch_id = ?').get('fixture');
  const task = db.prepare('SELECT depends_on_json FROM tasks WHERE task_id = ?').get('fixture_join');
  const expected = ['fixture_left', 'fixture_right', 'fixture_left'];
  assert.deepEqual(JSON.parse(plan.plan_json).steps.find(({ stepId }) => stepId === 'join').dependsOnTaskIds, expected);
  assert.deepEqual(JSON.parse(task.depends_on_json), expected);
  await assert.rejects(
    () => run([step('join', ['left', 'right']), ...steps.slice(1)]),
    /different immutable plan digest/,
  );
});
