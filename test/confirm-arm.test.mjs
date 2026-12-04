import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import {
  CONFIRM_MIN_AGE_MS,
  CONFIRM_WINDOW_MS,
  armConfirm,
  confirmVerdict,
} from '../src/confirm-arm.mjs';
import { buildCockpitAppHtml } from '../src/mcp-app-ui.mjs';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = 1_700_000_000_000;

function inlineGate(html = buildCockpitAppHtml()) {
  const start = html.indexOf(`const CONFIRM_MIN_AGE_MS = ${CONFIRM_MIN_AGE_MS}`);
  const end = html.indexOf('let healArm', start);
  assert.ok(start > 0 && end > start, 'Cockpit must inline the shared gate');
  return runInNewContext(
    html.slice(start, end) + ';({ armConfirm, confirmVerdict, CONFIRM_MIN_AGE_MS, CONFIRM_WINDOW_MS })',
  );
}

test('shared gate: 400 ms dwell, 4000 ms window, explicit overdue verdict', () => {
  assert.equal(CONFIRM_MIN_AGE_MS, 400);
  assert.equal(CONFIRM_WINDOW_MS, 4000);
  const arm = armConfirm('task-a', T0);
  assert.equal(confirmVerdict(null, 'task-a', T0), 'idle');
  assert.equal(confirmVerdict(arm, 'task-a', T0), 'early');
  assert.equal(confirmVerdict(arm, 'task-a', T0 + 399), 'early');
  assert.equal(confirmVerdict(arm, 'task-a', T0 + 400), 'ready');
  assert.equal(confirmVerdict(arm, 'task-a', T0 + 3999), 'ready');
  assert.equal(confirmVerdict(arm, 'task-a', T0 + 4000), 'expired');
});

test('an overdue arm can never confirm, and another task can never confirm it', () => {
  const arm = armConfirm('task-a', T0);
  // A slept laptop or a throttled tab never fires the 4 s timer; the clock still wins.
  assert.equal(confirmVerdict(arm, 'task-a', T0 + 8 * 60 * 60 * 1000), 'expired');
  assert.equal(confirmVerdict(arm, 'task-a', T0 + 4000), 'expired');
  assert.equal(confirmVerdict(arm, 'task-b', T0 + 500), 'other');
  // Re-arming is the only way forward after expiry, and the fresh arm needs its own 400 ms.
  const rearmed = armConfirm('task-a', T0 + 4000);
  assert.equal(confirmVerdict(rearmed, 'task-a', T0 + 4000), 'early');
  assert.equal(confirmVerdict(rearmed, 'task-a', T0 + 4400), 'ready');
});

test('Cockpit inlines the shared gate as classic script instead of loading it', () => {
  const html = buildCockpitAppHtml();
  assert.ok(html.includes(armConfirm.toString()) && html.includes(confirmVerdict.toString()));
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false);

  const gate = inlineGate(html);
  assert.equal(gate.CONFIRM_MIN_AGE_MS, CONFIRM_MIN_AGE_MS);
  assert.equal(gate.CONFIRM_WINDOW_MS, CONFIRM_WINDOW_MS);
  const arm = gate.armConfirm('task-a', T0);
  assert.equal(gate.confirmVerdict(arm, 'task-a', T0 + 399), 'early');
  assert.equal(gate.confirmVerdict(arm, 'task-a', T0 + 400), 'ready');
  assert.equal(gate.confirmVerdict(arm, 'task-a', T0 + 4000), 'expired');
  assert.equal(gate.confirmVerdict(arm, 'task-b', T0 + 400), 'other');
});

test('generated Cockpit stays a single self-contained document with the shared gate wired in', async () => {
  const html = buildCockpitAppHtml();
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false, 'Cockpit must not load an external script');
  assert.match(html, /confirmVerdict\(cancelArm, taskId, now\)/);
  assert.match(html, /setTimeout\(disarmCancel, CONFIRM_WINDOW_MS\)/);
  assert.match(html, /cancelArm\.key !== String\(id\)/);

  const { Script } = await import('node:vm');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length >= 1);
  for (const source of scripts) new Script(source, { filename: 'cockpit-inline.js' });
});

test('Pages workflow rebuilds the static cockpit when only the shared gate changes', () => {
  const pagesYml = readFileSync(path.join(REPO_DIR, '.github', 'workflows', 'pages.yml'), 'utf8');
  assert.equal(pagesYml.includes("'src/confirm-arm.mjs'"), true);
  assert.equal(pagesYml.includes("'src/mcp-app-ui.mjs'"), true);
});

test('the Cockpit heal button still requires a fresh preview when its timer is delayed', async () => {
  const html = buildCockpitAppHtml();
  const start = html.indexOf('const CONFIRM_MIN_AGE_MS');
  const end = html.indexOf("$('#btnAskHost').addEventListener", start);
  assert.ok(start >= 0 && end > start);
  let now = T0;
  const applies = [];
  const button = { addEventListener(_, handler) { this.click = handler; } };
  runInNewContext(html.slice(start, end), {
    $: () => button, Date: { now: () => now },
    setTimeout: () => 1, clearTimeout() {}, showToast() {}, refreshState() {},
    callServer: async (name, { apply }) => {
      assert.equal(name, 'collab_self_heal');
      applies.push(apply);
      return { actions_taken: [1] };
    },
  });
  await button.click();
  now = T0 + 5000;
  await button.click();
  now += 400;
  await button.click();
  assert.deepEqual(applies, [false, false, true]);
});
