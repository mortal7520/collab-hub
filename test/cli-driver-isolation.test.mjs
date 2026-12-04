import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cliRegistry, cliIsolationTier, probeCliProvider, runProviderTurn } from '../src/cli-session-drivers.mjs';

test('native review preserves account inputs and hides unrelated environment and diagnostic output', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-driver-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'driver.mjs');
  fs.writeFileSync(script, `
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    const args = process.argv.slice(2);
    const object = {
      args, prompt, unrelated: process.env.HUB_ENV_CANARY ?? null,
      hasAccountHome: Boolean(process.env.USERPROFILE || process.env.HOME),
      privateTmp: process.env.TMPDIR.includes('.collabhub-tmp-'),
    };
    const text = JSON.stringify(object);
    const id = 'provider-test';
    const messages = args.includes('--json') ? [
      {type:'thread.started',thread_id:id}, {type:'item.completed',item:{type:'agent_message',text}},
      {type:'item.completed',item:{type:'agent_message',text:''}}, {type:'turn.completed'},
    ] : [
      {type:'system',subtype:'init',session_id:id}, {type:'assistant',message:{content:[{type:'text',text}]}},
      {type:'result',subtype:'success',session_id:id,result:''},
    ];
    process.stderr.write('x'.repeat(9 * 1024 * 1024));
    for (const message of messages) console.log(JSON.stringify(message));
  `);
  const previous=process.env.HUB_ENV_CANARY;
  process.env.HUB_ENV_CANARY='never forward this unrelated setting';
  t.after(()=>{if(previous===undefined) delete process.env.HUB_ENV_CANARY; else process.env.HUB_ENV_CANARY=previous;});
  for (const protocol of ['codex','claude']) {
    const order = [];
    const {text}=await runProviderTurn({protocol,command:protocol},{runtime:'native',dir:{path:root},
      prompt:'isolated',ephemeral:true,onSpawn:({pid})=>{assert.ok(pid>0);order.push('spawn');},onId:()=>order.push('session')},
      ()=>({exe:process.execPath,prefix:[script],cwd:root}));
    assert.deepEqual(order,['spawn','session']);
    const reply=JSON.parse(text);
    assert.equal(reply.prompt,'isolated');
    assert.equal(reply.unrelated,null);
    assert.equal(reply.hasAccountHome,true);
    assert.equal(reply.privateTmp,true);
    const expected=protocol==='codex'?['--ignore-user-config','--skip-git-repo-check','--ephemeral']:
      ['--safe-mode','--restricted','--no-session-persistence','--strict-mcp-config'];
    assert.ok(expected.every(flag=>reply.args.includes(flag)));
    assert.ok(!reply.args.includes('--ignore-rules'));
    if(protocol==='codex') assert.equal(reply.args.includes('windows.sandbox="elevated"'),process.platform==='win32');
  }
});

test('trusted provider timeouts are bounded and isolation reflects the actual driver', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-driver-config-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'config.json');
  for(const timeout_s of [-1,0,1.5,3601,60]) {
    fs.writeFileSync(file,JSON.stringify({cliSessionProviders:{codex:{timeout_s}}}));
    if(timeout_s===60) assert.equal(cliRegistry(file).get('codex').timeout_s,60);
    else assert.throws(()=>cliRegistry(file),{code:'INVALID_CLI_REGISTRY'});
  }
  assert.equal(cliIsolationTier({protocol:'codex'},'wsl'),'codex-wsl-read-only');
  assert.equal(cliIsolationTier({protocol:'acp',command:'agy'},'native'),'agy-plan-terminal-sandbox');
  assert.equal(cliIsolationTier({protocol:'acp',command:'other'},'native'),'acp-client-permissions');
});

test('two configured aliases retain independent account state and an empty profile never inherits API auth', async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-driver-profiles-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const profiles=['a','b'].map(name=>fs.realpathSync.native(fs.mkdirSync(path.join(root,name),{recursive:true})));
  const script=path.join(root,'profile.mjs');
  fs.writeFileSync(script,`
    import fs from 'node:fs';
    import path from 'node:path';
    const codex=process.argv.includes('--json');
    const home=process.env[codex?'CODEX_HOME':'CLAUDE_CONFIG_DIR'];
    const key=process.env[codex?'OPENAI_API_KEY':'ANTHROPIC_API_KEY'];
    let input='';
    for await(const bytes of process.stdin) input+=bytes;
    const mark=path.join(home,'mark');
    const prior=fs.existsSync(mark)?fs.readFileSync(mark,'utf8'):'';
    fs.writeFileSync(mark,input);
    const text=JSON.stringify({prior,leaked:Boolean(key)});
    const id='profile-proof';
    const out=codex?[{type:'thread.started',thread_id:id},{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed'}]:
      [{type:'result',subtype:'success',session_id:id,result:text}];
    for(const row of out) console.log(JSON.stringify(row));
  `);
  const resolver=()=>({exe:process.execPath,prefix:[script],cwd:root});
  for(const protocol of ['codex','claude']){
    const key=protocol==='codex'?'OPENAI_API_KEY':'ANTHROPIC_API_KEY';
    const priorKey=process.env[key];
    process.env[key]='fixture';
    try{
      const turn=(profile,prompt)=>runProviderTurn({command:protocol,protocol,profile_dir:profile},
        {runtime:'native',dir:{path:root},ephemeral:true,prompt,onId:()=>{}},resolver);
      for(const [index,prompt,prior] of [[0,'turn-a',''],[1,'turn-b',''],[0,'next','turn-a']]){
        assert.deepEqual(JSON.parse((await turn(profiles[index],prompt)).text),{prior,leaked:false});
      }
      for(const profile of profiles) fs.unlinkSync(path.join(profile,'mark'));
      await assert.rejects(turn('relative',''),{code:'INVALID_CLI_PROFILE'});
      await assert.rejects(turn(path.join(root,'missing'),''),{code:'INVALID_CLI_PROFILE'});
    }finally{
      if(priorKey===undefined) delete process.env[key]; else process.env[key]=priorKey;
    }
  }
  for(const [runtime,protocol] of [['wsl','codex'],['native','acp']]){
    await assert.rejects(runProviderTurn({command:protocol,protocol,profile_dir:profiles[0]},
      {runtime,dir:{path:root},prompt:'',onId:()=>{}},resolver),{code:'CLI_PROFILE_UNSUPPORTED'});
  }
});

test('provider endpoints and explicitly selected cloud profiles stay with their owning CLI', async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-routing-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sample={OPENAI_BASE_URL:'https://codex.invalid',CLAUDE_CODE_GIT_BASH_PATH:'fixture-bash',
    AWS_PROFILE:'fixture-aws',ANTHROPIC_VERTEX_PROJECT_ID:'fixture-project',
    CLAUDE_CODE_USE_BEDROCK:'0',CLAUDE_CODE_USE_VERTEX:'0'};
  const original=Object.fromEntries(Object.keys(sample).map(key=>[key,process.env[key]]));
  Object.assign(process.env,sample);
  t.after(()=>{for(const [k,v] of Object.entries(original)) { if(v===undefined) delete process.env[k]; else process.env[k]=v; }});
  const script=path.join(root,'route.mjs');
  fs.writeFileSync(script,`
    for await (const part of process.stdin) {}
    const exposed=${JSON.stringify(Object.keys(sample))}.filter(key=>process.env[key]!==undefined);
    const text=JSON.stringify(exposed.sort());
    const id='fixture';
    const rows=process.argv.includes('--json')?[{type:'thread.started',thread_id:id},{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed'}]:
      [{type:'result',subtype:'success',session_id:id,result:text}];
    for (const row of rows) console.log(JSON.stringify(row));
  `);
  async function keys(protocol,profile_dir){
    const result=await runProviderTurn({command:protocol,protocol,profile_dir},{runtime:'native',dir:{path:root},prompt:'',onId:()=>{}},
      ()=>({exe:process.execPath,prefix:[script],cwd:root}));
    return JSON.parse(result.text);
  }
  assert.deepEqual(await keys('codex'),['OPENAI_BASE_URL']);
  assert.deepEqual(await keys('claude'),['CLAUDE_CODE_GIT_BASH_PATH']);
  process.env.CLAUDE_CODE_USE_BEDROCK='1';
  assert.deepEqual(await keys('claude'),['AWS_PROFILE','CLAUDE_CODE_GIT_BASH_PATH','CLAUDE_CODE_USE_BEDROCK']);
  process.env.CLAUDE_CODE_USE_BEDROCK='0';
  process.env.CLAUDE_CODE_USE_VERTEX='true';
  assert.deepEqual(await keys('claude'),['ANTHROPIC_VERTEX_PROJECT_ID','CLAUDE_CODE_GIT_BASH_PATH','CLAUDE_CODE_USE_VERTEX']);
  assert.deepEqual(await keys('claude',fs.realpathSync.native(root)),['CLAUDE_CODE_GIT_BASH_PATH']);
  assert.deepEqual(await keys('codex',fs.realpathSync.native(root)),[]);
});

test('AGY needs plan and sandbox in top-level help and customization control in ACP help',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-agy-help-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const script=path.join(dir,'help.mjs');
  fs.writeFileSync(script,`
    const [missing,...args]=process.argv.slice(2);
    let help=args.includes('--version')?'1.5.24':args.includes('acp')?'--include-default-customizations':'acp  Start ACP\\n--sandbox\\n--mode\\n--model';
    console.error(help.replace(missing,''));
  `);
  for(const missing of ['nothing','--mode','--include-default-customizations']){
    const result=await probeCliProvider('team-agy',{protocol:'acp',command:'local-provider',native_path:path.join(dir,'agy.exe')},'native',
      ()=>({exe:process.execPath,prefix:[script,missing],cwd:dir}));
    assert.equal(result.available,missing==='nothing');
  }
});

test('unavailable native Windows sandbox has an actionable provider error', {skip:process.platform!=='win32'},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-sandbox-error-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const script=path.join(dir,'fail.mjs');
  fs.writeFileSync(script,'process.stderr.write("Windows sandbox setup failed"); process.exitCode=1;');
  await assert.rejects(runProviderTurn({command:'codex',protocol:'codex'},{runtime:'native',dir:{path:dir},prompt:'x',onId:()=>{}},
    ()=>({exe:process.execPath,prefix:[script],cwd:dir})),{code:'CLI_WINDOWS_SANDBOX_SETUP_REQUIRED',message:/Windows account/});
});
