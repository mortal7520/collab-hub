import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../core/db.mjs';
import { createOrchestratedRun } from '../core/workflow.mjs';
import { selectEngine } from '../drivers/index.mjs';

import { handleMcpJsonRpc } from '../surface/mcp.mjs';
import { routeHttpRequest } from '../surface/http-routes.mjs';

function makeTempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hub-agy-preflight-'));
}

function makeTestCfg(workspaceRoot) {
  return {
    workspaceRoot,
    mailUrl: 'http://127.0.0.1:1',
  };
}

function assertAgyCapabilityNote(note) {
  assert.ok(note && typeof note === 'object', 'expected additive capability_note object');
  assert.equal(note.file_edits, 'supported');
  assert.equal(note.local_command, 'not_guaranteed');
  assert.match(note.summary, /prepare files/i);
  assert.match(note.summary, /local_command/i);
  assert.match(note.summary, /separately authorized host/i);
  assert.match(note.summary, /AGY_PERMISSION_DENIED/i);
}

async function withMockMailHub(fn) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

test('pinned AGY implement allows coding/local_fs and strips stale local_command without mutating agent row', () => {
  const db = openDb(':memory:');
  try {
    const staleCaps = JSON.stringify(['review', 'planning', 'local_command']);
    db.prepare("UPDATE agents SET capabilities_json = ? WHERE id = 'agy'").run(staleCaps);

    const pick = selectEngine(db, {
      member: 'agy',
      intent: 'implement',
      requiredCapabilities: ['coding', 'local_fs'],
      prompt: 'Edit manifest files',
    });
    assert.equal(pick.agent.id, 'agy');
    assert.ok(pick.agent.capabilities.includes('coding'));
    assert.ok(pick.agent.capabilities.includes('local_fs'));
    assert.ok(!pick.agent.capabilities.includes('local_command'));

    const row = db.prepare("SELECT capabilities_json FROM agents WHERE id = 'agy'").get();
    assert.equal(row.capabilities_json, staleCaps);
  } finally {
    db.close();
  }
});

test('explicit requiredCapabilities local_command on pinned AGY fails pre-dispatch even with stale advertised caps', async () => {
  const db = openDb(':memory:');
  const dir = makeTempProjectDir();
  try {
    const staleCaps = JSON.stringify(['review', 'planning', 'coding', 'local_fs', 'local_command']);
    db.prepare("UPDATE agents SET capabilities_json = ? WHERE id = 'agy'").run(staleCaps);

    assert.throws(
      () => selectEngine(db, { member: 'agy', intent: 'implement', requiredCapabilities: 'local_command' }),
      { code: 'INVALID_ARGUMENT' },
    );
    assert.throws(
      () => selectEngine(db, {
        member: 'agy',
        intent: 'implement',
        requiredCapabilities: ['local_command'],
      }),
      (err) => {
        assert.equal(err.code, 'ENGINE_UNAVAILABLE');
        assert.match(err.message, /local_command/);
        assert.match(err.message, /coding, local_fs/);
        assert.match(err.message, /separately authorized host/i);
        return true;
      },
    );

    assert.throws(
      () => selectEngine(db, {
        member: 'agy',
        intent: 'review',
        requiredCapabilities: ['LOCAL_COMMAND'],
      }),
      (err) => err.code === 'ENGINE_UNAVAILABLE' && /local_command/i.test(err.message),
    );

    await assert.rejects(
      () => createOrchestratedRun(db, {
        prompt: 'Prepare manifest',
        member: 'agy',
        intent: 'implement',
        projectDir: dir,
        requiredCapabilities: ['coding', 'local_command'],
        useWorktree: false,
        cfg: makeTestCfg(dir),
      }),
      (err) => err.code === 'ENGINE_UNAVAILABLE' && /local_command/.test(err.message),
    );

    await withMockMailHub(async () => {
      await assert.rejects(
        () => createOrchestratedRun(db, {
          prompt: 'Batch manifest prep',
          member: 'agy',
          intent: 'implement',
          projectDir: dir,
          fileSets: [['manifest.json'], ['assets/scene.json']],
          requiredCapabilities: ['local_command'],
          useWorktree: false,
          cfg: makeTestCfg(dir),
        }),
        (err) => err.code === 'ENGINE_UNAVAILABLE' && /local_command/.test(err.message),
      );
    });

    const taskCount = db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
    assert.equal(taskCount, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createOrchestratedRun attaches additive AGY implement capability note for single and batch without inferring permissions from prompt', async () => {
  const db = openDb(':memory:');
  const dir = makeTempProjectDir();
  try {
    const single = await createOrchestratedRun(db, {
      prompt: 'Run gflow deploy && shell local_command after preparing manifest.json',
      member: 'agy',
      intent: 'implement',
      projectDir: dir,
      fileSets: [['manifest.json']],
      useWorktree: false,
      cfg: makeTestCfg(dir),
    });
    assert.equal(single.plan.mode, 'single_agent');
    assert.equal(single.task.member, 'agy');
    assertAgyCapabilityNote(single.plan.capability_note);

    const batch = await withMockMailHub(() => createOrchestratedRun(db, {
      prompt: 'Prepare gflow manifests and assets in parallel',
      member: 'agy',
      intent: 'implement',
      projectDir: dir,
      fileSets: [['manifests/job.json'], ['assets/storyboard.json']],
      useWorktree: false,
      cfg: makeTestCfg(dir),
    }));
    assert.equal(batch.plan.mode, 'parallel_disjoint');
    assert.equal(batch.tasks.length, 2);
    assert.deepEqual(batch.plan.workers.map((w) => w.member), ['agy', 'agy']);
    assertAgyCapabilityNote(batch.plan.capability_note);
    assert.deepEqual(batch.plan.capability_note, single.plan.capability_note);

    const agyReview = await createOrchestratedRun(db, {
      prompt: 'Review manifest.json',
      member: 'agy',
      intent: 'review',
      projectDir: dir,
      useWorktree: false,
      cfg: makeTestCfg(dir),
    });
    assert.equal(agyReview.plan.capability_note, undefined);

    const codexImpl = await createOrchestratedRun(db, {
      prompt: 'Implement helper',
      member: 'codex',
      intent: 'implement',
      projectDir: dir,
      useWorktree: false,
      cfg: makeTestCfg(dir),
    });
    assert.equal(codexImpl.plan.capability_note, undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify_cmd keeps shell-free regex intact, improves UNSAFE_VERIFY_CMD for quoted Python >= without raw echo, and accepts safe examples', async () => {
  const db = openDb(':memory:');
  const dir = makeTempProjectDir();
  try {
    const safeInline = 'python -c "assert __import__(\'operator\').ge(2, 1)"';
    const r1 = await createOrchestratedRun(db, {
      prompt: 'Edit manifest',
      member: 'agy',
      intent: 'implement',
      projectDir: dir,
      verifyCmd: safeInline,
      useWorktree: false,
      cfg: makeTestCfg(dir),
    });
    assert.equal(r1.task.constraints.verify_cmd, safeInline);

    const safeScript = 'python check.py';
    const r2 = await createOrchestratedRun(db, {
      prompt: 'Edit manifest',
      member: 'agy',
      intent: 'implement',
      projectDir: dir,
      verifyCmd: safeScript,
      useWorktree: false,
      cfg: makeTestCfg(dir),
    });
    assert.equal(r2.task.constraints.verify_cmd, safeScript);

    const quotedPythonCases = [
      'python -c "assert SYNTH_SECRET_PY_111 and len([1, 2]) >= 1"',
      "python3 -c 'assert SYNTH_SECRET_PY_222 and 2 >= 1'",
      'py -c "assert SYNTH_SECRET_PY_333 and 1 <= 2"',
    ];
    for (const badCmd of quotedPythonCases) {
      await assert.rejects(
        () => createOrchestratedRun(db, {
          prompt: 'Edit manifest',
          member: 'agy',
          intent: 'implement',
          projectDir: dir,
          verifyCmd: badCmd,
          useWorktree: false,
          cfg: makeTestCfg(dir),
        }),
        (err) => {
          assert.equal(err.code, 'UNSAFE_VERIFY_CMD');
          assert.match(err.message, /operator\.ge/);
          assert.match(err.message, /python check\.py/);
          assert.match(err.message, />=/);
          assert.doesNotMatch(err.message, /SYNTH_SECRET_PY_/);
          return true;
        },
      );
    }

    const unsafeShellCases = [
      { cmd: 'echo SYNTH_SECRET_REDIR > out.txt', token: 'SYNTH_SECRET_REDIR' },
      { cmd: 'python check.py < SYNTH_SECRET_IN.txt', token: 'SYNTH_SECRET_IN' },
      { cmd: 'python -c "assert 2 >= 1" > SYNTH_SECRET_OUT.txt', token: 'SYNTH_SECRET_OUT' },
      { cmd: 'python check.py && echo SYNTH_SECRET_AND', token: 'SYNTH_SECRET_AND' },
      { cmd: 'python check.py || echo SYNTH_SECRET_OR', token: 'SYNTH_SECRET_OR' },
      { cmd: 'python check.py ; echo SYNTH_SECRET_SEMI', token: 'SYNTH_SECRET_SEMI' },
      { cmd: 'python check.py | cat SYNTH_SECRET_PIPE', token: 'SYNTH_SECRET_PIPE' },
      { cmd: 'python -c "assert 2 >= 1" && echo SYNTH_SECRET_PY_CHAIN', token: 'SYNTH_SECRET_PY_CHAIN' },
      { cmd: 'python check.py\necho SYNTH_SECRET_NL', token: 'SYNTH_SECRET_NL' },
      { cmd: 'echo $SYNTH_SECRET_VAR', token: 'SYNTH_SECRET_VAR' },
      { cmd: 'echo `SYNTH_SECRET_TICK`', token: 'SYNTH_SECRET_TICK' },
    ];
    for (const { cmd, token } of unsafeShellCases) {
      await assert.rejects(
        () => createOrchestratedRun(db, {
          prompt: 'Edit manifest',
          member: 'agy',
          intent: 'implement',
          projectDir: dir,
          verifyCmd: cmd,
          useWorktree: false,
          cfg: makeTestCfg(dir),
        }),
        (err) => {
          assert.equal(err.code, 'UNSAFE_VERIFY_CMD');
          assert.match(err.message, /simple shell-free command without pipes, redirects, or command chaining/);
          assert.doesNotMatch(err.message, /operator\.ge/);
          assert.ok(!err.message.includes(token), `must not echo sensitive token ${token}`);
          return true;
        },
      );
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP and HTTP must not drop malformed command requirements before AGY selection', async () => {
  const db = openDb(':memory:');
  const dir = makeTempProjectDir();
  const cfg = makeTestCfg(dir);
  try {
    const args = { prompt: 'Prepare files', member: 'agy', intent: 'implement', required_capabilities: 'local_command', project_dir: dir, use_worktree: false };
    const result = await handleMcpJsonRpc(db, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'collab_run', arguments: args },
    }, cfg);
    const code = JSON.parse(result.result.content[0].text).code;
    await assert.rejects(() => routeHttpRequest({
      db, cfg, boundPort: 5290, readJsonBody: async () => args, sendJson() {}, broadcast() {},
      isPaired: () => false, guards: { assertPostGuard() {} }, pendingPlans: new Map(),
    }, { method: 'POST', url: '/api/runs', headers: {} }, {}), { code: 'INVALID_ARGUMENT', status_code: 400 });
    assert.equal(code, 'INVALID_ARGUMENT');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
