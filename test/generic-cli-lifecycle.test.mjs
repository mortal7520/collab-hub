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
const {runProviderTurn}=await import('../src/cli-session-drivers.mjs');
const {runGenericCliDriver}=await import('../src/executor-drivers.mjs');
after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
const project=()=>fs.mkdtempSync(path.join(root,'project-'));
const run=(cwd,command,args)=>runGenericCliDriver({id:'fixture',config:{command,args}},
  {cwd,prompt:'fixture'});

function pipeFixture(t, entry) {
  if(entry==='generic') return {cwd:project(), run, code:'GENERIC_CLI_OUTPUT_OPEN', ledger:()=>path.join(runtime,'data','cli-turn-leases')};
  // Model the release harness: APP_ROOT and the fixture home are inside the
  // repository being reviewed. Both scratch and receipt must live elsewhere.
  const stage=fs.mkdtempSync(path.join(os.tmpdir(),'ch-external-review-'));
  process.env.COLLAB_HUB_TURN_STAGING_ROOT=stage;
  t.after(()=>{delete process.env.COLLAB_HUB_TURN_STAGING_ROOT;fs.rmSync(stage,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
  return {cwd:root,code:'CLI_TIMEOUT',
    ledger:()=>path.join(stage,fs.readdirSync(stage).find(name=>name.startsWith('.leases-'))),
    run:(cwd,exe,prefix)=>runProviderTurn({protocol:'codex',command:'fixture'},
      {runtime:'native',dir:{path:cwd},prompt:'fixture',onId:()=>{},timeout:1200},()=>({exe,prefix,cwd}))};
}

for(const entry of ['generic','session']) test(entry+' inherited stdout keeps POSIX scratch usable after launcher exit', {skip:process.platform==='win32'},async t=>{
  const fixture=pipeFixture(t,entry), cwd=fixture.cwd, report=path.join(root,entry+'-continued.json'), childScript=path.join(root,entry+'-continued.cjs');
  fs.writeFileSync(childScript,`
    const fs=require('node:fs'),path=require('node:path');
    const dir=process.env.TMPDIR, file=path.join(dir,'ongoing');
    fs.writeFileSync(file,'before');
    setTimeout(()=>{
      fs.appendFileSync(file,'+after');
      fs.writeFileSync(process.argv[2],JSON.stringify({dir,value:fs.readFileSync(file,'utf8')}));
    },2100);`);
  const launch="require('node:child_process').spawn(process.execPath,[process.argv[1],process.argv[2]],{stdio:['ignore',1,'ignore']}).unref()";
  await assert.rejects(fixture.run(cwd,process.execPath,['-e',launch,childScript,report]),{code:fixture.code});
  const location=fixture.ledger();
  const early=fs.readdirSync(location).map(f=>JSON.parse(fs.readFileSync(path.join(location,f)))).find(r=>r.project===cwd);
  assert.ok(early.childPid);assert.equal(early.childPid,early.groupPid);
  reclaimTurnDirectories();
  for(let tries=0;tries<100 && !fs.existsSync(report);tries++) await new Promise(r=>setTimeout(r,30));
  const {dir,value}=JSON.parse(fs.readFileSync(report,'utf8'));
  assert.equal(value,'before+after');
  for(let tries=0;tries<25 && fs.existsSync(dir);tries++){reclaimTurnDirectories();await new Promise(r=>setTimeout(r,20));}
  // Some container init systems leave an orphan zombie group visible to
  // kill(-pgid, 0). Its evidence is intentionally retained.
  if(fs.existsSync(dir)){
    const ledger=fixture.ledger();
    const stored=fs.readdirSync(ledger).map(f=>JSON.parse(fs.readFileSync(path.join(ledger,f)))).find(r=>r.directory===dir);
    assert.equal(stored.state,'waiting_for_group');assert.doesNotThrow(()=>process.kill(-stored.groupPid,0));
  }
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
  if(process.platform==='win32'){
    assert.ok(fs.statSync(dir).isDirectory());
    const ledger=path.join(runtime,'data','cli-turn-leases');
    const stored=fs.readdirSync(ledger).map(f=>JSON.parse(fs.readFileSync(path.join(ledger,f)))).find(r=>r.directory===dir);
    assert.equal(stored.state,'inspection');assert.equal(stored.recovery_path,dir);
  } else assert.equal(fs.existsSync(dir),false);
  assert.ok(fs.statSync(decoy).isDirectory());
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
  const review=privateTurnDirectory(cwd,{hostManaged:true});
  assert.notEqual(fs.statSync(review.directory,{bigint:true}).dev,fs.statSync(cwd,{bigint:true}).dev);
  review.removeTemp();
  assert.deepEqual(fs.readdirSync(cwd),[]);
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

for(const entry of ['generic','session']) test(entry+' Windows launcher with inherited handles retains usable scratch for inspection', {skip:process.platform!=='win32'},async t=>{
  const compiler=path.join(process.env.WINDIR,'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  if(!fs.existsSync(compiler)){t.skip('Windows .NET Framework compiler is unavailable');return;}
  const exe=path.join(root,entry+'-pipe.exe'), source=path.join(root,entry+'-pipe.cs'), report=path.join(root,entry+'-win-report');
  fs.writeFileSync(source,`using System; using System.IO; using System.Threading; using System.Diagnostics;
    class Pipe {
      static void Main(string[] args) {
        if(args[0]!="child"){
          var p=new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName,"child "+Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(args[0])));
          p.UseShellExecute=false; p.CreateNoWindow=true; Process.Start(p); return;
        }
        var report=System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(args[1]));
        var dir=Environment.GetEnvironmentVariable("TMPDIR");
        var file=Path.Combine(dir,"active"); File.WriteAllText(file,"before"); Thread.Sleep(2200);
        File.AppendAllText(file,"+after"); File.WriteAllText(report,File.ReadAllText(file));
      }
    }`);
  const build=spawnSync(compiler,['/nologo','/out:'+exe,source],{encoding:'utf8',windowsHide:true});
  assert.equal(build.status,0,build.stdout);
  const fixture=pipeFixture(t,entry), cwd=fixture.cwd;
  await assert.rejects(fixture.run(cwd,exe,[report]),{code:fixture.code});
  reclaimTurnDirectories();
  for(let i=0;i<100 && !fs.existsSync(report);i++) await new Promise(r=>setTimeout(r,30));
  assert.equal(fs.readFileSync(report,'utf8'),'before+after');
  reclaimTurnDirectories();
  const ledger=fixture.ledger();
  const record=fs.readdirSync(ledger).map(f=>JSON.parse(fs.readFileSync(path.join(ledger,f)))).find(r=>r.project===cwd);
  assert.equal(record.state,'inspection');assert.ok(record.childPid);
  assert.equal(record.recovery_path,record.directory);assert.ok(fs.existsSync(record.recovery_path));
});

test('a foreign directory moved during cleanup stays discoverable without replacing later output',()=>{
  for(const occupied of [false,true]){
    const turn=privateTurnDirectory(project(),{recoverable:true}), rename=fs.renameSync;
    fs.renameSync=function(from,to){
      if(from!==turn.directory) return rename.call(this,from,to);
      rename.call(this,from,from+'-original');
      fs.mkdirSync(from);fs.writeFileSync(path.join(from,'foreign'),'foreign');
      rename.call(this,from,to);
      if(occupied){fs.mkdirSync(from);fs.writeFileSync(path.join(from,'later'),'later');}
    };
    try {turn.removeTemp();} finally {fs.renameSync=rename;}
    const ledger=path.join(runtime,'data','cli-turn-leases');
    const rec=fs.readdirSync(ledger).map(f=>JSON.parse(fs.readFileSync(path.join(ledger,f)))).find(r=>r.directory===turn.directory);
    assert.equal(rec.state,'inspection');
    assert.equal(fs.readFileSync(path.join(rec.recovery_path,'foreign'),'utf8'),'foreign');
    assert.equal(fs.readFileSync(path.join(turn.directory,occupied?'later':'foreign'),'utf8'),occupied?'later':'foreign');
    reclaimTurnDirectories();assert.ok(fs.existsSync(rec.recovery_path));
  }
});

test('busy cleanup retains its receipt and staged data across another sweep',()=>{
  const turn=privateTurnDirectory(project(),{recoverable:true}), remove=fs.rmSync;
  fs.rmSync=function(file,options){
    if(options?.recursive) throw Object.assign(new Error('fixture busy'),{code:'EBUSY'});
    return remove.call(this,file,options);
  };
  try {turn.removeTemp();} finally {fs.rmSync=remove;}
  const ledger=path.join(runtime,'data','cli-turn-leases');
  const record=fs.readdirSync(ledger).map(f=>JSON.parse(fs.readFileSync(path.join(ledger,f)))).find(r=>r.directory===turn.directory);
  assert.equal(record.state,'inspection');assert.ok(fs.existsSync(record.recovery_path));
  reclaimTurnDirectories();assert.ok(fs.existsSync(record.recovery_path));
});
