import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isTaskId, runBoundCommand } from '../src/task-env-mcp.mjs';
import { taskEnvironmentAttachment } from '../src/task-env.mjs';
import { runClaudeTaskEnvironment } from '../src/session-task-environment.mjs';

const directory=fs.mkdtempSync(path.join(os.tmpdir(),'collabhub-task-mcp-'));
after(()=>fs.rmSync(directory,{recursive:true,force:true}));
const file=path.join(directory,'fake-backend.mjs');
fs.writeFileSync(file,`
const args=process.argv.slice(2);
const [cmd]=args.slice(args.indexOf('--')+1);
if (args[1]==='status') console.log(JSON.stringify({ok:true,task:{id:args[3]},binding_id:'b'.repeat(64),store:'/fake-private-guest',distro:'Fixture'}));
else if (cmd==='blocked') { console.error('denied'); process.exitCode=13; }
else if (cmd==='large') { process.stdout.write('x'.repeat(256*1024)); process.stderr.write('y'.repeat(70*1024)); }
else if (cmd==='credentials') console.log(process.env.ANTHROPIC_API_KEY?'present':'absent');
else process.stdout.write(JSON.stringify(args));
`);
const id=randomUUID();
const binding = {task:{id},binding_id:'b'.repeat(64),store:'/fake-private-guest',distro:'Fixture'};
function exchange(requests,overrides={}) {
  const {command,args}=taskEnvironmentAttachment(binding,file).mcpServers.task_env;
  const proc=spawnSync(command,args,{encoding:'utf8',
    input:requests.map(r=>typeof r==='string'?r:JSON.stringify({jsonrpc:'2.0',...r})).join('\n')+'\n',
    ...overrides});
  return {proc,replies:proc.stdout.trim().split('\n').filter(Boolean).map(row=>JSON.parse(row))};
}

test('MCP exposes just run and binds identity before the untrusted argv separator',()=>{
  const argv=['/bin/echo','--id',randomUUID(),'A B','$HOME',''];
  const {proc,replies}=exchange([
    {id:0,method:'initialize',params:{protocolVersion:'2025-06-18'}},{method:'notifications/initialized'},
    {id:1,method:'tools/list'},{id:2,method:'tools/call',params:{name:'run',arguments:{argv}}},
    {id:3,method:'tools/call',params:{name:'run',arguments:{argv:['blocked']}}},
  ]);
  assert.equal(proc.status,0);assert.equal(proc.stderr,'');
  assert.equal(replies.length,4);assert.equal(replies[0].result.protocolVersion,'2025-06-18');
  assert.deepEqual(replies[1].result.tools.map(t=>t.name),['run']);
  assert.deepEqual(Object.keys(replies[1].result.tools[0].inputSchema.properties),['argv']);
  const success=JSON.parse(replies[2].result.content[0].text);
  assert.deepEqual(JSON.parse(success.stdout),['env','run','--id',id,'--mcp-control-stdin','--binding-id','b'.repeat(64),'--',...argv]);
  assert.equal(success.exit_code,0);assert.equal(success.stderr,'');
  const denied=JSON.parse(replies[3].result.content[0].text);
  assert.equal(replies[3].result.isError,true);assert.equal(denied.exit_code,13);
  assert.equal(denied.stdout,'');assert.match(denied.stderr,/denied/);
});

test('unknown context or invalid RPC inputs do not reach backend',()=>{
  const invalid=[{argv:[],id},{argv:['/bin/pwd'],role:'implement'},{argv:['/bin/pwd'],cwd:'/'},{argv:['/bin/pwd'],network:true},{argv:'pwd'},{argv:[1]},{argv:['']},{argv:['x\0y']}];
  const {replies}=exchange(['broken',{id:'x',method:'unknown'},...invalid.map((args,index)=>({id:index,method:'tools/call',params:{name:'run',arguments:args}}))]);
  assert.equal(replies[0].error.code,-32700);assert.equal(replies[1].error.code,-32601);
  assert.ok(replies.slice(2).every(reply=>reply.error.code===-32602));
  assert.equal(isTaskId('../else'),false);
});

test('streams are drained independently within the display limit and exclude provider credentials', async()=>{
  const out=await runBoundCommand(id,['large'],file);
  assert.equal(out.stdout.length,64*1024);assert.equal(out.stderr.length,64*1024);
  assert.equal(out.stdout_truncated,true);assert.equal(out.stderr_truncated,true);assert.equal(out.exit_code,0);
  const {replies}=exchange([{id:1,method:'tools/call',params:{name:'run',arguments:{argv:['credentials']}}}],{
    env:{...process.env,ANTHROPIC_API_KEY:'dummy-test-only'}});
  assert.equal(JSON.parse(replies[0].result.content[0].text).stdout.trim(),'absent');
});

test('env ask selects the named native provider and checks its profile before launch',()=>{
  const cli=fileURLToPath(new URL('../bin/collab-hub.mjs',import.meta.url));
  const integrations=path.join(directory,'providers.json');
  fs.writeFileSync(integrations,JSON.stringify({cliSessionProviders:{
    'review-team':{protocol:'claude',command:'claude',profile_dir:'relative-profile'},
  }}));
  const env={...process.env,COLLAB_HUB_INTEGRATIONS_PATH:integrations};
  for (const [provider, message] of [
    ['review-team',/Expected an existing absolute profile directory/],
    ['unknown',/Unknown task environment provider/],
    ['codex',/no verified env ask driver/],
  ]) {
    const child=spawnSync(process.execPath,[cli,'env','ask','--id',id,'--provider',provider,'--prompt','Read a fixture'],
      {encoding:'utf8',env,timeout:5000});
    assert.equal(child.status,1,child.stderr);
    assert.match(child.stderr,message);
    assert.equal(child.stdout,'');
  }
  fs.writeFileSync(integrations, 'invalid fixture');
  const defaultProvider=spawnSync(process.execPath,[cli,'env','ask','--id',id,'--prompt',' '],
    {encoding:'utf8',env,timeout:5000});
  assert.equal(defaultProvider.status,1);
  assert.match(defaultProvider.stderr,/Expected a task UUID, prompt and positive timeout/);
});

test('native task turns keep host temporary files separate from each other and from the host default', async t => {
  const fakeProvider = `
    process.stdin.resume();
    process.stdin.on('end', () => {
      const session_id = 'fixture';
      const tools = ['mcp__task_env__run'];
      const { TEMP, TMP, TMPDIR } = process.env;
      console.log(JSON.stringify({type:'system',subtype:'init',session_id,tools,mcp_servers:[{name:'task_env',status:'connected'}]}));
      console.log(JSON.stringify({type:'result',subtype:'success',session_id,result:JSON.stringify({TEMP,TMP,TMPDIR,cwd:process.cwd()})}));
    });
  `;
  const spawn = childProcess.spawn;
  const fake = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(command, process.execPath);
    assert.equal(args[0], '--print');
    return spawn(command, ['-e', fakeProvider], options);
  });
  syncBuiltinESMExports();
  try {
    const ask = () => runClaudeTaskEnvironment({id,prompt:'Read the fixture.',cliPath:file,executable:process.execPath});
    const results = await Promise.all([ask(),ask()]);
    const [left,right] = results.map(result => JSON.parse(result.text));
    for (const result of [left,right]) {
      assert.equal(result.TEMP,path.join(path.dirname(result.cwd),'tmp'));
      assert.equal(result.TMP,result.TEMP);
      assert.equal(result.TMPDIR,result.TEMP);
      assert.equal(fs.existsSync(result.TEMP),false,'the host turn cleans its scratch');
    }
    assert.notEqual(left.TEMP,right.TEMP);
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
  }
});
