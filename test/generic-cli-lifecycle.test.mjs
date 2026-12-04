import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {after,test} from 'node:test';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'ch-generic-lease-'));
const runtime=path.join(root,'runtime');
process.env.COLLAB_HUB_APP_ROOT=runtime;
const fixtureHome=path.join(root,'test-home');
fs.mkdirSync(fixtureHome);
process.env.HOME=process.env.USERPROFILE=fixtureHome;
delete process.env.COLLAB_HUB_TURN_STAGING_ROOT;
const {privateTurnDirectory,reclaimTurnDirectories}=await import('../src/turn-directory.mjs');
const {runGenericCliDriver}=await import('../src/executor-drivers.mjs');
after(()=>fs.rmSync(root,{recursive:true,force:true}));
const project=()=>fs.mkdtempSync(path.join(root,'project-'));
const run=(cwd,command,args)=>runGenericCliDriver({id:'fixture',config:{command,args}},
  {cwd,prompt:'fixture'});

test('launcher exit releases scratch while inherited stdout remains open',async ()=>{
  const cwd=project();
  const worker="const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},3500)'],{stdio:['ignore',1,'ignore'],windowsHide:true,cwd:require('node:path').dirname(process.execPath)}); child.unref()";
  const result=await run(cwd,process.execPath,['-e',worker]).then(value=>value,error=>error);
  // Windows can close inherited Node pipes with the launcher. POSIX retains
  // the descriptor and the driver reports an incomplete output stream.
  if(process.platform==='win32' && result.exitCode===0) assert.equal(result.stdout,'');
  else assert.equal(result.code,'GENERIC_CLI_OUTPUT_OPEN');
  assert.deepEqual(fs.readdirSync(cwd),[]);
});

test('cleanup preserves replaced directories and missing ownership markers',()=>{
  const cwd=project();
  const first=privateTurnDirectory(cwd,{recoverable:true});
  fs.renameSync(first.directory,first.directory+'-original');
  fs.mkdirSync(first.directory);
  fs.writeFileSync(path.join(first.directory,'user-file'),'unchanged');
  first.removeTemp();reclaimTurnDirectories();
  assert.equal(fs.readFileSync(path.join(first.directory,'user-file'),'utf8'),'unchanged');
  const second=privateTurnDirectory(cwd,{recoverable:true});
  const owner=fs.readdirSync(second.directory).find(item=>item.startsWith('.owner-'));
  fs.unlinkSync(path.join(second.directory,owner));
  second.removeTemp();reclaimTurnDirectories();
  assert.ok(fs.statSync(second.directory).isDirectory());
});

test('a restarted coordinator preserves an active provider then reclaims only its original directory',async(t)=>{
  const cwd=project();
  const moduleUrl=new URL('../src/turn-directory.mjs',import.meta.url).href;
  // This child represents the terminated coordinator. The test owns the
  // stand-in provider to observe its actual process exit without a PID race.
  const provider=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
  const finished=once(provider,'exit');
  t.after(()=>{provider.stdin.end();});
  const script="import {privateTurnDirectory} from "+JSON.stringify(moduleUrl)+";const t=privateTurnDirectory(process.argv[1],{recoverable:true});t.registerChild(Number(process.argv[2]));process.stdout.write(t.directory);";
  const other=spawnSync(process.execPath,['--input-type=module','-e',script,cwd,String(provider.pid)],{encoding:'utf8',windowsHide:true});
  assert.equal(other.status,0,other.stderr);
  const dir=other.stdout;
  const decoy=path.join(cwd,'.collabhub-tmp-user');fs.mkdirSync(decoy);
  reclaimTurnDirectories();
  assert.ok(fs.statSync(dir).isDirectory());
  provider.stdin.end();await finished;
  reclaimTurnDirectories();
  assert.equal(fs.existsSync(dir),false); assert.ok(fs.statSync(decoy).isDirectory());
});

test('Windows WSL generic registration sees three translated task paths', {skip:process.platform!=='win32'},async t=>{
  const wsl=path.join(process.env.SystemRoot,'System32','wsl.exe');
  const prefix=['--exec'];
  const probe=spawnSync(wsl,[...prefix,'/usr/bin/id','-u'],{encoding:'utf8',timeout:5000,windowsHide:true});
  if(probe.status!==0 || Number(probe.stdout.trim())===0){t.skip('An ordinary default WSL user is needed');return;}
  const cwd=project();
  const script='[ -d "$TMPDIR" ] && [ "$TEMP" = "$TMPDIR" ] && [ "$TMP" = "$TMPDIR" ] && printf "%s\\n" "$TMPDIR"';
  const out=await run(cwd,wsl,[...prefix,'/bin/sh','-c',script]);
  assert.match(out.stdout,/^\/.+\/\.collabhub-tmp-[^/]+$/);
  assert.deepEqual(fs.readdirSync(cwd),[]);
});

test('recursive deletion runs in private staging and leaves a newly reused project path intact',()=>{
  const cwd=project(), receipt=privateTurnDirectory(cwd,{recoverable:true});
  const remove=fs.rmSync;let stage;
  fs.rmSync=function(file,options){
    if(options?.recursive) {
      stage=path.dirname(file);
      assert.equal(stage,path.join(runtime,'data','cli-turn-staging'));
      fs.mkdirSync(receipt.directory);
      fs.writeFileSync(path.join(receipt.directory,'new-contents'),'preserve');
    }
    return remove.call(this,file,options);
  };
  try {receipt.removeTemp();} finally {fs.rmSync=remove;}
  assert.ok(stage);assert.equal(fs.readFileSync(path.join(receipt.directory,'new-contents'),'utf8'),'preserve');
  assert.deepEqual(fs.readdirSync(stage),[]);
});

test('a different volume needs private same-volume staging before dispatch',async t=>{
  const candidates=process.platform==='win32'?[process.cwd(),process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Temp')]:['/dev/shm'];
  const device=fs.statSync(root,{bigint:true}).dev;
  const volume=candidates.find(dir=>dir && fs.statSync(dir,{bigint:true,throwIfNoEntry:false})?.dev!==device && fs.existsSync(dir));
  if(!volume){t.skip('A second writable volume is required');return;}
  const base=fs.mkdtempSync(path.join(volume,'ch-volume-')), cwd=path.join(base,'project');
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  fs.mkdirSync(cwd);
  assert.throws(()=>privateTurnDirectory(cwd,{recoverable:true}),{code:'CLI_SCRATCH_UNAVAILABLE'});
  assert.deepEqual(fs.readdirSync(cwd),[]);
  const staging=path.join(base,'host-staging');
  process.env.COLLAB_HUB_TURN_STAGING_ROOT=staging;
  try {
    const runResult=await run(cwd,process.execPath,['-e','process.stdout.write(process.env.TMPDIR)']);
    assert.equal(path.dirname(runResult.stdout),cwd);
    assert.deepEqual(fs.readdirSync(cwd),[]);
    assert.deepEqual(fs.readdirSync(staging),[]);
  } finally {delete process.env.COLLAB_HUB_TURN_STAGING_ROOT;}
});
