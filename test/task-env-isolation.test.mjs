import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = process.env.COLLAB_HUB_TEST_CLI || fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));
const enabled = process.env.COLLAB_HUB_TEST_TASK_ENVS === '1';

async function execute(command, args, { cwd, env = process.env, input = '', expected = 0, timeoutMs = 90000 } = {}) {
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: 'pipe' });
  const stdout = [], stderr = [];
  child.stdout.on('data', data => stdout.push(data));
  child.stderr.on('data', data => stderr.push(data));
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stdin.on('error', err => { if (err.code !== 'EPIPE') child.destroy(err); });
  if (input !== null) child.stdin.end(input);
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const { code, signal } = await finished;
    const result = { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') };
    assert.equal(signal, null, `${command} interrupted by ${signal}`);
    assert.equal(code, expected, `${command} ${args[0]}: ${(result.stderr || result.stdout.toString()).slice(-3000)}`);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

test('CLI and MCP both honor an explicit Linux store without WSLENV', {skip: !enabled}, async () => {
  const env = {...process.env, COLLAB_HUB_ENV_STORE:'relative-store-is-invalid', WSLENV:''};
  const list = await execute(process.execPath, [cli, 'env', 'list'], {env, expected:1});
  assert.equal(JSON.parse(list.stderr).code, 'INVALID_STORE');
  const request = JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'run', arguments:{argv:['/bin/pwd']}}});
  const rpc = await execute(process.execPath, [cli,'env','mcp','--id',randomUUID()], {env, input:request + '\n', expected:1});
  assert.equal(rpc.stdout.length, 0);
  assert.match(rpc.stderr, /Store must be an absolute native path/);
});

test('task backend ignores an inherited Python installation override', {skip: !enabled}, async () => {
  const env = {...process.env, COLLAB_HUB_ENV_STORE:'relative-store-is-invalid',
    PYTHONHOME:'/missing-collabhub-fixture-python', WSLENV:'PYTHONHOME'};
  const rejected = await execute(process.execPath, [cli, 'env', 'list'], {env, expected:1});
  assert.equal(JSON.parse(rejected.stderr).code, 'INVALID_STORE');
});

test('an empty committed tree produces an empty task snapshot', {skip: !enabled}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collabhub-empty-tree-'));
  const id = randomUUID();
  const env = {...process.env};
  if (process.platform !== 'win32') env.COLLAB_HUB_ENV_STORE = path.join(root, 'store');
  const git = (...args) => execute('git', args, {cwd:root});
  const hub = (action, ...args) => execute(process.execPath, [cli, 'env', action, '--id', id, ...args], {cwd:root,env});
  t.after(async () => {
    try { await hub('remove'); }
    finally { await fs.rm(root, {recursive:true,force:true}); }
  });
  await git('init', '-q');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-qm', 'fixture');
  const expected = (await git('rev-parse', 'HEAD^{tree}')).stdout.toString().trim();
  const {task} = JSON.parse((await hub('create', '--dir', root)).stdout);
  assert.equal(task.snapshot_tree,expected);
  assert.equal((await hub('export')).stdout.length,0);
});

test('task snapshots match Git trees for SHA-1 and SHA-256', {skip: !enabled, timeout: 60000}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collabhub-tree-'));
  const env = {...process.env};
  if (process.platform !== 'win32') env.COLLAB_HUB_ENV_STORE = path.join(root, 'store');
  const hub = (...args) => execute(process.execPath, [cli, 'env', ...args], {cwd: root, env});
  const created = new Set();
  t.after(async () => {
    try {
      await Promise.all([...created].map(id => hub('remove', '--id', id)));
    } finally {
      await fs.rm(root, {recursive:true, force:true});
    }
  });
  for (const format of ['sha1', 'sha256']) {
    const repo = path.join(root, format);
    await fs.mkdir(path.join(repo, 'a'), {recursive:true});
    const git = (...args) => execute('git', args, {cwd: repo});
    await git('init', '-q', '--object-format=' + format);
    await git('config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(repo, 'a', 'é.bin'), Buffer.alloc(300000, 255));
    await fs.writeFile(path.join(repo, 'a.txt'), 'first\n');
    await fs.writeFile(path.join(repo, 'run.sh'), '#!/bin/sh\nexit 0\n');
    await fs.writeFile(path.join(repo, 'zero'), '');
    await git('add', '.');
    await git('update-index', '--chmod=+x', 'run.sh');
    const link = (await execute('git', ['hash-object', '-w', '--stdin'], {cwd:repo, input:'a.txt'})).stdout.toString().trim();
    await git('update-index', '--add', '--cacheinfo', `120000,${link},link`);
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'fixture');
    const expected = (await git('rev-parse', 'HEAD^{tree}')).stdout.toString().trim();
    const receipt = JSON.parse((await hub('create', '--dir', repo)).stdout).task;
    created.add(receipt.id);
    assert.equal(receipt.snapshot_tree, expected);
    assert.equal((await hub('run', '--id', receipt.id, '--', 'readlink', 'link')).stdout.toString().trim(), 'a.txt');
    await hub('run', '--id', receipt.id, '--', 'test', '-x', 'run.sh');
    assert.equal((await hub('export', '--id', receipt.id)).stdout.length, 0);
    if (format === 'sha1') {
      const unpack = `
import subprocess, sys
from pathlib import Path
store, task_id = sys.argv[1:]
store = Path(store) if store else Path.home() / '.local/state/collab-hub/task-envs'
repo = store / task_id / 'baseline.git'
packs = repo / 'objects' / 'pack'
fixture = repo / 'old-packs'
packs.rename(fixture)
packs.mkdir()
inputs = list(fixture.glob('*.pack'))
assert inputs
for source in inputs:
    with source.open('rb') as stream:
        subprocess.run(['/usr/bin/git', '--git-dir=' + str(repo), 'unpack-objects', '-q'], stdin=stream, check=True)
`;
      const python = ['python3', '-c', unpack, env.COLLAB_HUB_ENV_STORE || '', receipt.id];
      const distro = env.COLLAB_HUB_ENV_DISTRO ? ['--distribution', env.COLLAB_HUB_ENV_DISTRO] : [];
      if (process.platform === 'win32') await execute('wsl.exe', [...distro, '--exec', ...python]);
      else await execute(python[0], python.slice(1));
      const legacyExport = await execute(process.execPath, [cli, 'env', 'export', '--id', receipt.id],
        {cwd:root, env, input:null, timeoutMs:10000});
      assert.equal(legacyExport.stdout.length, 0);
    }
  }
});

const probe = `import errno, json, os, socket, sys, time
from pathlib import Path

action, label, host_path = sys.argv[1:]
workspace = Path.cwd()
home = Path.home()
tmp = Path(os.environ["TMPDIR"])
canary = Path(host_path)
assert workspace == Path("/workspace"), workspace
assert home == Path("/home/agent"), home
assert tmp == Path("/tmp"), tmp
assert canary.is_absolute() and not canary.exists(), canary
markers = [workspace / "new.txt", home / "state.txt", tmp / "state.txt"]
tracked = workspace / "tracked.txt"

if action == "write":
    assert tracked.read_text() == "original\\n"
    assert all(not p.exists() for p in markers)
    for p in [tracked, *markers]:
        p.write_text(label + "\\n")
    (workspace / "added.bin").write_bytes(bytes([0, 255]) + label.encode())
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 41639))
        listener.listen()
        start = time.monotonic_ns()
        with socket.create_connection(listener.getsockname(), timeout=3) as client:
            peer, _ = listener.accept()
            with peer:
                peer.sendall(label.encode())
            assert client.makefile("rb").read() == label.encode()
        time.sleep(6)
        end = time.monotonic_ns()
    ns = {k: os.readlink("/proc/self/ns/" + k) for k in ["pid", "mnt", "net"]}
    print(json.dumps({"start":start,"end":end,"ns":ns}))
    print("stderr:" + label, file=sys.stderr)
elif action == "resume":
    print(json.dumps([p.read_text() for p in [tracked, *markers]]))
elif action == "review":
    assert tracked.read_text() == "original\\n"
    assert all(not p.exists() for p in markers)
    for p in [tracked, markers[0]]:
        try:
            p.write_text("review change")
        except OSError as err:
            assert err.errno in [errno.EACCES, errno.EPERM, errno.EROFS], err
        else:
            raise AssertionError("review write succeeded: " + str(p))
    assert tracked.read_text() == "original\\n" and not markers[0].exists()
    print("read-only")
else:
    raise ValueError(action)
`;

test('task env CLI isolates concurrent writers and a reviewer, resumes state and exports changes', {
  skip: enabled ? false : 'Set COLLAB_HUB_TEST_TASK_ENVS=1 to run with the Linux or Windows/WSL backend',
  timeout: 240000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collabhub-task-env-'));
  const repo = path.join(root, 'source');
  const hostMarker = path.join(root, 'host-canary.txt');
  const ids = Array.from({ length: 3 }, () => randomUUID());
  const created = [];
  const env = { ...process.env, COLLAB_HUB_APP_ROOT: path.join(root, 'app'),
    COLLAB_HUB_HOME: path.join(root, 'app'), COLLAB_HUB_DATA_DIR: path.join(root, 'app', 'data') };
  if (process.platform !== 'win32') env.COLLAB_HUB_ENV_STORE = path.join(root, 'env-store');
  const hub = (...args) => execute(process.execPath, [cli, 'env', ...args], { cwd: root, env });
  t.after(async () => {
    try {
      const removals = await Promise.allSettled(created.map(id => hub('remove', '--id', id)));
      const failures = removals.flatMap((result, i) => result.status === 'rejected' ? [created[i] + ': ' + result.reason.message] : []);
      assert.deepEqual(failures, [], 'task cleanup must succeed');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  await fs.mkdir(repo);
  await fs.writeFile(hostMarker, 'host-only\n');
  const git = (...args) => execute('git', args, { cwd: repo });
  await git('init', '-q');
  await git('config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'original\n');
  await fs.writeFile(path.join(repo, 'probe.py'), probe);
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'fixture');
  const head = (await git('rev-parse', 'HEAD')).stdout;
  const wsl = env.COLLAB_HUB_ENV_DISTRO ? ['--distribution', env.COLLAB_HUB_ENV_DISTRO] : [];
  const guestHostPath = process.platform === 'win32'
    ? (await execute('wsl.exe', [...wsl, '--exec', 'wslpath', '-u', hostMarker])).stdout.toString('utf8').trim()
    : hostMarker;
  assert.ok(guestHostPath.startsWith('/'));
  if (process.platform === 'win32') {
    assert.equal((await execute('wsl.exe', [...wsl, '--exec', 'cat', guestHostPath])).stdout.toString(), 'host-only\n');
  }

  for (const [i, id] of ids.entries()) {
    const receipt = await hub('create', '--id', id, '--dir', repo, '--role', i === 2 ? 'review' : 'implement');
    created.push(id);
    assert.equal(JSON.parse(receipt.stdout).task.id, id);
  }
  const { tasks } = JSON.parse((await hub('list')).stdout);
  for (const [i, id] of ids.entries()) {
    assert.ok(tasks.some(task => task.id === id));
    const { task } = JSON.parse((await hub('status', '--id', id)).stdout);
    assert.equal(task.id, id);
    assert.equal(task.role, i === 2 ? 'review' : 'implement');
  }

  const run = (id, action) => hub('run', '--id', id, '--', 'python3', 'probe.py', action, id, guestHostPath);
  const reads = await Promise.allSettled([run(ids[0], 'write'), run(ids[1], 'write'), run(ids[2], 'review')]);
  const [a, b, reviewer] = reads.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  const left = JSON.parse(a.stdout), right = JSON.parse(b.stdout);
  for (const key of ['pid', 'mnt', 'net']) {
    assert.match(left.ns[key], new RegExp('^' + key + ':\\[\\d+\\]$'));
    assert.match(right.ns[key], new RegExp('^' + key + ':\\[\\d+\\]$'));
    assert.notEqual(left.ns[key], right.ns[key], key);
  }
  assert.ok(Math.max(left.start, right.start) < Math.min(left.end, right.end), 'same-port listeners must overlap');
  assert.equal(a.stderr.trim(), 'stderr:' + ids[0]);
  assert.equal(b.stderr.trim(), 'stderr:' + ids[1]);
  assert.equal(reviewer.stdout.toString().trim(), 'read-only');
  const failed = await execute(process.execPath, [cli, 'env', 'run', '--id', ids[0], '--',
    'python3', '-c', 'import sys; print("still resumable", file=sys.stderr); sys.exit(17)'],
  { cwd: root, env, expected: 17 });
  assert.equal(failed.stderr.trim(), 'still resumable');
  await testCancellation(cli,env,ids[0],ids[1]);
  const review = JSON.parse((await hub('handoff', '--id', ids[0])).stdout).task;
  created.push(review.id);
  assert.equal(review.role, 'review');
  assert.equal(review.source_task_id, ids[0]);
  assert.match(review.snapshot_tree, /^[0-9a-f]{40}$/);
  await hub('run', '--id', ids[0], '--', 'sh', '-c', 'printf later > tracked.txt');
  const reviewSource = await hub('run', '--id', review.id, '--', 'cat', 'tracked.txt');
  assert.equal(reviewSource.stdout.toString(), ids[0] + '\n');
  await hub('run', '--id', ids[0], '--', 'sh', '-c', 'cat new.txt > tracked.txt');
  const cleanHome = await hub('run', '--id', review.id, '--', 'sh', '-c',
    'test -z "$(ls -A "$HOME")" && test -z "$(ls -A "$TMPDIR")"');
  assert.equal(cleanHome.stdout.length, 0);
  const refused = await execute(process.execPath, [cli, 'env', 'run', '--id', review.id, '--', 'touch', '/workspace/probe'],
    {cwd:root, env, expected:1});
  assert.match(refused.stderr, /Read-only file system/);
  assert.equal((await hub('export','--id',review.id)).stdout.length, 0);
  ids.push(review.id);
  await hub('run', '--id', ids[0], '--', 'sh', '-c',
    'mkdir 00-locked && touch 00-locked/probe && chmod 555 00-locked && mkfifo 99-pipe');
  const blockedHandoff = await execute(process.execPath, [cli, 'env', 'handoff', '--id', ids[0]],
    {cwd:root, env, expected:1});
  assert.match(JSON.parse(blockedHandoff.stderr).error, /named pipe/);
  if (process.platform !== 'win32') {
    assert.equal((await fs.readdir(env.COLLAB_HUB_ENV_STORE)).filter(name => name.startsWith('.')).length, 0);
  }
  await hub('run', '--id', ids[0], '--', 'sh', '-c',
    'chmod 700 00-locked && rm 00-locked/probe 99-pipe && rmdir 00-locked');
  for (const [i, id] of ids.slice(0, 2).entries()) {
    assert.deepEqual(JSON.parse((await run(id, 'resume')).stdout), Array(4).fill(id + '\n'));
    const exported = await hub('export', '--id', id);
    const checkout = path.join(root, 'apply-' + i);
    await git('clone', '--quiet', '--no-hardlinks', repo, checkout);
    await execute('git', ['-c', 'core.autocrlf=false', 'apply', '--binary', '-'], { cwd: checkout, input: exported.stdout });
    for (const f of ['tracked.txt', 'new.txt']) assert.equal(await fs.readFile(path.join(checkout, f), 'utf8'), id + '\n');
    assert.deepEqual(await fs.readFile(path.join(checkout, 'added.bin')), Buffer.concat([Buffer.from([0, 255]), Buffer.from(id)]));
    const changed = (await execute('git', ['status', '--porcelain'], { cwd: checkout })).stdout.toString().trimEnd();
    assert.deepEqual(changed.split(/\r?\n/).sort(), [' M tracked.txt', '?? added.bin', '?? new.txt']);
  }
  for (const id of ids) {
    const removed = JSON.parse((await hub('remove', '--id', id)).stdout);
    assert.equal(removed.removed, true);
    assert.equal(removed.id, id);
    created.splice(created.indexOf(id), 1);
  }
  const remaining = JSON.parse((await hub('list')).stdout).tasks;
  assert.ok(remaining.every(task => !ids.includes(task.id)));
  assert.equal((await git('status', '--porcelain')).stdout.length, 0);
  assert.deepEqual((await git('rev-parse', 'HEAD')).stdout, head);
  assert.equal(await fs.readFile(hostMarker, 'utf8'), 'host-only\n');
  assert.equal(await fs.readFile(path.join(repo, 'tracked.txt'), 'utf8'), 'original\n');
});

async function testCancellation(cli,env,id,other) {
  const request={jsonrpc:'2.0',id:17,method:'tools/call',params:{name:'run',arguments:{argv:['/bin/sleep','40']}}};
  const frame=JSON.stringify(request)+'\n';
  const hub=args=>execute(process.execPath,[cli,'env',...args],{env});
  async function waitBusy(id,expected) {
    const deadline=Date.now()+10000;
    do {
      if(JSON.parse((await hub(['status','--id',id])).stdout).task.busy===expected) return;
      await new Promise(resolve=>setTimeout(resolve,100));
    } while(Date.now()<deadline);
    assert.fail('Task '+id+' did not reach busy='+expected);
  }
  function running(taskId) {
    const processHandle=spawn(process.execPath,[cli,'env','mcp','--id',taskId],{env,windowsHide:true,stdio:'pipe'});
    const chunks=[];
    processHandle.stdout.on('data',chunk=>chunks.push(chunk));
    const ended=new Promise((resolve,reject)=>{
      processHandle.once('error',reject);processHandle.once('close',()=>resolve(Buffer.concat(chunks).toString('utf8')));
    });
    processHandle.stdin.on('error',err=>{if(err.code!=='EPIPE') throw err;});
    processHandle.stdin.write(frame);
    return {processHandle,ended};
  }
  // One client's cancellation or sudden death must leave another guest alive.
  const independent=running(other);
  try {
    await waitBusy(other,true);
    for (const kind of ['cancel','server-exit']) {
      const {processHandle,ended}=running(id);
      try {
        await waitBusy(id,true);
        if(kind==='cancel') {
          processHandle.stdin.end(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:17}})+'\n');
          assert.equal(JSON.parse(await ended).error.code,-32800);
        } else {processHandle.kill('SIGKILL');await ended;}
        await waitBusy(id,false);
        assert.equal(JSON.parse((await hub(['status','--id',other])).stdout).task.busy,true);
      } finally {processHandle.kill('SIGKILL');}
    }
    // A client can exit without sending a cancellation or signalling the server.
    const clientCode=`const {spawn}=require('node:child_process');const server=spawn(process.execPath,
      [process.argv[1],'env','mcp','--id',process.argv[2]],{windowsHide:true,stdio:'pipe'});
      server.stdin.write(process.argv[3]);server.stdout.resume();server.stderr.resume();`;
    const client=spawn(process.execPath,['-e',clientCode,cli,id,frame],{env,windowsHide:true,stdio:'ignore'});
    try {
      await waitBusy(id,true);client.kill('SIGKILL');await waitBusy(id,false);
      assert.equal(JSON.parse((await hub(['status','--id',other])).stdout).task.busy,true);
    } finally {client.kill('SIGKILL');}
  } finally {independent.processHandle.kill('SIGKILL');await independent.ended;await waitBusy(other,false);}
  const server=pathToFileURL(path.join(path.dirname(path.dirname(cli)),'src/task-env-mcp.mjs')).href;
  const code='import {startBoundTaskEnvironment} from '+JSON.stringify(server)+';'+
    'await startBoundTaskEnvironment(process.argv[1],undefined,process.argv[2],{timeoutMs:1000})';
  const timed=await execute(process.execPath,['--input-type=module','-e',code,id,cli],{env,input:frame});
  assert.equal(JSON.parse(timed.stdout).error.code,-32001);
  await waitBusy(id,false);
  // Half-closing stdin after sending a complete RPC is legal.
  request.params.arguments.argv=['/bin/pwd'];
  const normal=await execute(process.execPath,[cli,'env','mcp','--id',id],{env,input:JSON.stringify(request)+'\n'});
  assert.equal(JSON.parse(JSON.parse(normal.stdout).result.content[0].text).stdout,'/workspace\n');
  const piped=await execute(process.execPath,[cli,'env','run','--id',id,'--','/bin/cat'],{env,input:'ordinary stdin\n'});
  assert.equal(piped.stdout.toString(),'ordinary stdin\n');
}


test('desktop attachments stay pinned to the original task instance and store', {skip: !enabled, timeout: 90000}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collabhub-env-attach-'));
  const env = {...process.env, WSLENV:''};
  if (process.platform !== 'win32') env.COLLAB_HUB_ENV_STORE = path.join(root, 'store');
  const id = randomUUID();
  const hub = (...args) => execute(process.execPath, [cli,'env',...args], {cwd:root,env});
  const git = (...args) => execute('git',args,{cwd:root});
  let client;
  t.after(async () => {
    client?.kill();
    try { await hub('remove','--id',id); }
    finally { await fs.rm(root,{recursive:true,force:true}); }
  });
  await git('init','-q');
  await fs.writeFile(path.join(root,'probe.txt'),'isolated');
  await git('add','probe.txt');
  await git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','fixture');
  await hub('create','--id',id,'--dir',root,'--role','review');
  const attachment = JSON.parse((await hub('attach','--id',id)).stdout);
  const entry = attachment.mcpServers.task_env;
  assert.equal(attachment.task.role,'review');
  assert.equal(entry.env.COLLAB_HUB_ENV_STORE,env.COLLAB_HUB_ENV_STORE);
  if (process.platform === 'win32') assert.ok(entry.env.COLLAB_HUB_ENV_DISTRO);
  assert.equal(path.basename(entry.args[0]),'task-env-mcp.mjs');
  const configArgs = entry.args.slice(1);
  assert.deepEqual(configArgs.slice(0,3),['--id',id,'--binding-id']);
  assert.deepEqual(configArgs.slice(4),['--cli',cli]);
  client = spawn(entry.command,entry.args,{cwd:root,env:{...env,...entry.env},windowsHide:true,stdio:'pipe'});
  const lines = createInterface({input:client.stdout})[Symbol.asyncIterator]();
  let seq = 0;
  const rpc = async (method, params) => {
    const id = ++seq;
    client.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params}) + '\n');
    const next = await lines.next();
    assert.equal(next.done,false,'MCP disconnected');
    const result = JSON.parse(next.value);
    assert.equal(result.id,id);
    return result.result;
  };
  await rpc('initialize',{protocolVersion:'2025-06-18'});
  assert.deepEqual((await rpc('tools/list')).tools.map(x=>x.name),['run']);
  const call = (...argv) => rpc('tools/call',{name:'run',arguments:{argv}});
  const read = await call('/bin/cat','/workspace/probe.txt');
  assert.equal(JSON.parse(read.content[0].text).stdout,'isolated');
  await hub('remove','--id',id);
  await hub('create','--id',id,'--dir',root,'--role','implement');
  const denied = await call('/bin/touch','/workspace/changed');
  assert.equal(denied.isError,true);
  assert.equal(JSON.parse(JSON.parse(denied.content[0].text).stderr).code,'TASK_BINDING_CHANGED');
  await hub('run','--id',id,'--','/bin/test','!','-e','/workspace/changed');
  const reopened = await execute(entry.command,entry.args,{cwd:root,env:{...env,...entry.env},expected:1});
  assert.match(reopened.stderr,/different task instance/);
  client.stdin.end();
});

test('an unconfirmed Git archive never publishes a task', {skip: !enabled, timeout: 60000}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collabhub-env-archive-'));
  const win = process.platform === 'win32';
  const python = fileURLToPath(new URL('../src/task-env-linux.py',import.meta.url));
  const distro = process.env.COLLAB_HUB_ENV_DISTRO ? ['--distribution',process.env.COLLAB_HUB_ENV_DISTRO] : [];
  const env = {...process.env,WSLENV:''};
  const store = win ? env.COLLAB_HUB_ENV_STORE : path.join(root,'store');
  assert.ok(store);
  env.COLLAB_HUB_ENV_STORE = store;
  const id=randomUUID();
  const hub = (action) => execute(process.execPath,[cli,'env',action,'--id',id],{cwd:root,env});
  t.after(async () => {
    try { await hub('remove'); }
    finally { await fs.rm(root,{recursive:true,force:true}); }
  });
  const git = (...args) => execute('git',args,{cwd:root});
  await git('init','-q');
  await fs.writeFile(path.join(root,'probe.txt'),'isolated');
  await git('add','probe.txt');
  await git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','fixture');
  const revision = (await git('rev-parse','HEAD')).stdout.toString().trim();
  const archive = (await git('archive','--format=tar',revision)).stdout;
  const guestPath = win
    ? (await execute('wsl.exe',[...distro,'--cd','/','--exec','wslpath','-a','-u',python])).stdout.toString().trim()
    : python;
  const args = ['python3','-ESB',guestPath,'create','--id',id,'--revision',revision,'--role','review','--archive-trailer','a'.repeat(64)];
  const rejected = win
    ? await execute('wsl.exe',[...distro,'--cd','/','--exec','/usr/bin/env','COLLAB_HUB_ENV_STORE='+store,...args],{env,input:archive,expected:1})
    : await execute(args[0],args.slice(1),{env,input:archive,expected:1});
  assert.equal(JSON.parse(rejected.stderr).code,'INCOMPLETE_ARCHIVE');
  assert.equal(rejected.stdout.length,0);
  const missing = await execute(process.execPath,[cli,'env','status','--id',id],{env,expected:1});
  assert.equal(JSON.parse(missing.stderr).code,'TASK_NOT_FOUND');
});

