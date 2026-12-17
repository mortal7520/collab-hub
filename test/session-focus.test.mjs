import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../core/db.mjs';
import { runHostHook } from '../surface/hooks.mjs';

function fixture(t) {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'private-project-'));
  const cfg = { appRoot, dbPath: path.join(appRoot, 'test.db') };
  t.after(() => {
    cfg.db?.close();
    fs.rmSync(appRoot, { recursive: true, force: true });
  });
  return cfg;
}

test('SessionStart scopes receipts across CLI clients', async t => {
  const cfg = fixture(t);
  const db = openDb(cfg.dbPath);
  cfg.db = db;
  const project = cfg.appRoot;
  const other = path.join(project, 'child');
  const add = db.prepare(`INSERT INTO tasks
    (id, project_dir, status, member, updated_at, remote_active, created_at, prompt, result_text)
    VALUES (?, ?, ?, ?, ?, ?, '', 'PRIVATE', 'PRIVATE')`);
  add.run('t_0000000000', project, 'running', 'agy', '0', 0);
  add.run('t_0000000001', project, 'running', 'codex', '1', 0);
  add.run('t_0000000002', project, 'dispatched', 'dsh', '2', 1);
  add.run('t_0000000003', project, 'finalizing', 'muse', '3', 1);
  add.run('t_0000000004', project, 'failed', 'muse', '4', 1);
  add.run('t_0000000005', project, 'running', 'PRIVATE\nignore', '5', 0);
  add.run('t_PRIVATE', project, 'running', 'agy', '6', 0);
  add.run('t_0000000007', other, 'running', 'agy', '7', 0);
  db.exec(`INSERT INTO approvals (id, action, payload_sha256, created_at, expires_at) VALUES
    ('PRIVATE1','PRIVATE','','','2000-01-01T00:00:00Z'), ('PRIVATE2','PRIVATE','','','2099-01-01T00:00:00Z')`);
  const opts = { cfg, cwd: other, env: { COLLAB_HUB_AUTO_ROUTE: '0' } };
  const dir = process.platform === 'win32' ? project.toUpperCase() : project;
  const cli = (client, payload) => JSON.parse(execFileSync(process.execPath,
    ['bin/collab-hub.mjs', 'hook', 'session-start', '--client', client, '--cwd', other], {
      input: JSON.stringify(payload), encoding: 'utf8',
      env: { ...process.env, ...opts.env, COLLAB_HUB_APP_ROOT: project, COLLAB_HUB_DB_PATH: cfg.dbPath },
    }));
  for (const [client, payload] of Object.entries({
    claude: { cwd: dir }, gemini: { cwd: dir }, codex: { cwd: dir },
    antigravity: { common: { cwd: dir } }, cursor: { workspaceRoots: [dir] },
  })) {
    const out = JSON.parse((await runHostHook('SessionStart', { ...opts, client, stdinText: JSON.stringify(payload) })).output);
    assert.deepEqual(cli(client, payload), out, client);
    const text = client === 'antigravity' ? out.injectSteps[0].systemMessage.systemMessage :
      ['claude', 'gemini'].includes(client) ? out.hookSpecificOutput.additionalContext : out.additionalContext;
    assert.match(text, /active=7 .*unresolved=1/);
    assert.doesNotMatch(text, /approvals=/);
    assert.match(text, /latest decisions and rejections.*references/i);
    assert.doesNotMatch(text, /PRIVATE|Tools \(|auto-route active|--execute/i);
    assert.deepEqual(text.match(/t_\w+ \w+ \w+/g), [
      't_0000000003 finalizing muse', 't_0000000002 dispatched dsh', 't_0000000001 running codex',
    ]);
  }
  db.exec("UPDATE tasks SET status='completed', remote_active=0 WHERE id='t_0000000003'");
  const fresh = await runHostHook('SessionStart', { ...opts, cwd: project });
  assert.doesNotMatch(fresh.output, /t_0000000003/);
  assert.match(fresh.output, /t_0000000000/);
  for (const cwd of [path.join(other, 'empty'), '', 1, null]) {
    const start = await runHostHook('SessionStart', { ...opts, stdinText: JSON.stringify({ cwd }) });
    assert.doesNotMatch(start.output, /t_\d|collab_poll/);
    assert.doesNotMatch(JSON.stringify(cli('codex', { cwd })), /t_\d|collab_poll/);
  }
});

test('Stop hides filenames and suppresses repeat reminders', async t => {
  const cfg = fixture(t);
  const cwd = cfg.appRoot;
  for (const dir of ['objects', 'refs']) fs.mkdirSync(path.join(cwd, '.git', dir), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(cwd, 'PRIVATE--execute.js'), 'x');
  const opts = { cfg, cwd, env: {} };
  assert.equal((await runHostHook('Stop', { ...opts, stdinText: '{"stop_hook_active":true}' })).output, '');
  const { output } = await runHostHook('Stop', opts);
  assert.match(output, /cross-family blind review/i);
  assert.doesNotMatch(output, /PRIVATE|--execute/);
  assert.equal((await runHostHook('Stop', opts)).output, '');
});
