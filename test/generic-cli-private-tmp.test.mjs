import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, {after} from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
const app=mkdtempSync(path.join(tmpdir(),'collab-cli-runtime-'));
process.env.COLLAB_HUB_APP_ROOT=app;
const {runGenericCliDriver}=await import('../src/executor-drivers.mjs');
after(()=>rmSync(app,{recursive:true,force:true}));

const fixture = () => mkdtempSync(path.join(tmpdir(), 'collab-cli-fixture-'));
const run = (cwd, prompt, command, args) => runGenericCliDriver({
  id: 'fixture', config: { command, args, env_allow: ['TEMP', 'TMP', 'TMPDIR'] },
}, { cwd, prompt });

test('concurrent CLI runs in the same worktree can use the same temporary filename', async t => {
  const cwd = fixture();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = `
    const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
    const dir = os.tmpdir(), name = path.join(dir, 'same-name');
    fs.writeFileSync(name, process.argv[1], {flag:'wx'});
    setTimeout(() => console.log(JSON.stringify({
      dir, vars:[process.env.TEMP, process.env.TMP, process.env.TMPDIR],
      value:fs.readFileSync(name, 'utf8')
    })), 80);
  `;
  const output = await Promise.all(['A', 'B'].map(id => run(cwd, '', process.execPath, ['-e', script, id])));
  const [a, b] = output.map(r => JSON.parse(r.stdout));
  assert.notEqual(a.dir, b.dir);
  for (const [result, id] of [[a, 'A'], [b, 'B']]) {
    assert.equal(path.dirname(result.dir), cwd);
    assert.deepEqual(result.vars, Array(3).fill(result.dir));
    assert.equal(result.value, id);
    assert.equal(existsSync(result.dir), false);
  }
});

test('failed spawn and nonzero exit release their private temporary directories', async t => {
  const cwd = fixture();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await assert.rejects(run(cwd, '', path.join(cwd, 'missing-program'), []), { code: 'ENOENT' });
  await assert.rejects(run(cwd, '', process.execPath, ['-e', 'process.exit(3)']), { code: 'GENERIC_CLI_EXIT_3' });
  for (let i = 0; i < 50 && readdirSync(cwd).length; i++) await delay(10);
  assert.deepEqual(readdirSync(cwd), []);
});
