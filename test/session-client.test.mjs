import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getToolsForProfile, handleMcpJsonRpcMessage, handleToolCall } from '../src/mcp-server.mjs';
import { runSessionClient, reviewPrompt } from '../src/session-client.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Desktop tools expose host-owned actions and isolate dispatch from discovery', async () => {
  for (const [profile,count] of [['micro',6],['core',16],['cockpit',36],['full',57]]) {
    assert.equal(getToolsForProfile(profile).length, count);
    const reply=await handleMcpJsonRpcMessage({__collabHubSnapshot:true},{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'collab_dispatch',arguments:{session_action:'providers',surface:'desktop'}}},{profile});
    assert.equal(reply.result.structuredContent.hosts.codex.create,'create_thread');
  }
  const args = { surface: 'desktop', session_action: 'providers' };
  const r = await handleToolCall(null,'collab_agent_list',args);
  assert.equal(r.hosts.codex.create, 'create_thread');
  assert.equal(r.hosts.agy.create, null);
  await assert.rejects(handleToolCall(null,'collab_agent_list',{session_action:'create'}), {code:'INVALID_SESSION_ACTION'});
  const discovery=await handleToolCall(null,'collab_dispatch',args);
  assert.deepEqual(discovery,r);
  await assert.rejects(handleToolCall(null,'collab_dispatch',{session_action:'drop'}), {code:'INVALID_SESSION_ACTION'});
  const create = await handleToolCall(null,'collab_dispatch',{surface:'desktop',session_action:'create',member:'claude'});
  assert.equal(create.code,'NATIVE_HOST_REQUIRED');
  assert.equal(create.native_action,null);
  assert.equal(create.session_id, undefined);
  await assert.rejects(runSessionClient(null,{surface:'desktop',action:'create',provider:'constructor'}), /native desktop provider/);
});

test('public session CLI reports native host capabilities and preserves JSON errors', t => {
  const root=mkdtempSync(join(tmpdir(),'session-client-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cli=fileURLToPath(new URL('../bin/collab-hub.mjs',import.meta.url));
  const run=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{encoding:'utf8',env:{
    ...process.env,NODE_NO_WARNINGS:'1',COLLAB_HUB_HOME:root,COLLAB_HUB_APP_ROOT:root,COLLAB_HUB_DATA_DIR:join(root,'data'),COLLAB_HUB_DB_PATH:join(root,'hub.db'),
  }});
  const caps=run('capabilities','--surface','desktop');
  assert.equal(caps.status,0,caps.stderr);
  assert.equal(JSON.parse(caps.stdout).hosts.claude.resume,'send_to_claude_session');
  const bad=run('remove');
  assert.equal(bad.status,1);
  assert.equal(JSON.parse(bad.stderr).code,'INVALID_SESSION_ACTION');
});

test('dispatch requests approval before a CLI turn and the CLI can inspect the original request', t => {
  const root = mkdtempSync(join(tmpdir(), 'session-approval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = join(root, 'providers.json');
  writeFileSync(registry, JSON.stringify({ cliSessionProviders: {
    fixture: { protocol: 'codex', command: 'fixture', native_path: join(root, 'absent.exe') },
  } }));
  const env = { ...process.env, NODE_NO_WARNINGS: '1', COLLAB_HUB_APP_ROOT: root,
    COLLAB_HUB_WORKSPACE_ROOT: root, COLLAB_HUB_INTEGRATIONS_PATH: registry,
    COLLAB_HUB_DB_PATH: join(root, 'hub.db') };
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
  const pending = run('--input-type=module', '-e', `
    import { openHubDb } from './src/db.mjs';
    import { handleMcpJsonRpcMessage } from './src/mcp-server.mjs';
    const db = openHubDb();
    const args = { member:'fixture', project_dir:process.env.COLLAB_HUB_WORKSPACE_ROOT, request_id:'mcp-turn',
      session_action:'create', prompt:'Inspect files', requireApproval:false };
    const reply = await handleMcpJsonRpcMessage(db, { jsonrpc:'2.0', id:1, method:'tools/call',
      params:{ name:'collab_dispatch', arguments:args } }, { profile:'micro' });
    console.log(JSON.stringify(reply.result)); db.close();
  `);
  assert.equal(pending.status, 0, pending.stderr);
  const reply = JSON.parse(pending.stdout);
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.code, 'APPROVAL_REQUIRED');
  assert.equal(reply.structuredContent.request_id, 'mcp-turn');
  assert.ok(reply.structuredContent.approval.approval_id);
  const cli = (...args) => run('bin/collab-hub.mjs', 'session', ...args);
  const list = cli('list', '--dir', root);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).sessions, []);
  const get = cli('get', '--provider', 'fixture', '--dir', root, '--request-id', 'absent');
  assert.equal(get.status, 1);
  assert.equal(JSON.parse(get.stderr).code, 'UNKNOWN_SESSION_REQUEST');
});


test('independent review serializes only the evidence packet and cannot reuse a producer session', async () => {
  const packet = { spec: 'Keep order', diff: '+ example', evidence: '2 tests passed', history: 'other-thread' };
  const first = reviewPrompt(packet);
  const second = reviewPrompt({ ...packet, diff: '+ different' });
  assert.equal(first.split('\n\n')[0], second.split('\n\n')[0]);
  assert.deepEqual(JSON.parse(first.slice(first.indexOf('\n\n') + 2)), {
    spec: packet.spec, diff: packet.diff, evidence: packet.evidence,
  });
  assert.throws(() => reviewPrompt({ ...packet, diff: '' }), /diff/);
  await assert.rejects(runSessionClient(null, { action: 'review', review_packet: packet, session_id: 'prior' }), /fresh/);
  await assert.rejects(runSessionClient(null, { action: 'review', review_packet: packet, intent: 'implement' }), /read-only/);
  await assert.rejects(runSessionClient(null, { action: 'review', review_packet: packet }, 'query'), { code: 'INVALID_SESSION_ACTION' });
});
