import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {REPO_ROOT} from '../core/config.mjs';
import {openDb,verifyAuditChain} from '../core/db.mjs';

// Stub only the external GitHub transport. Exercise the installed entry,
// selector, GitHub CLI arguments and real database. Never access an account.
const transport = `
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const opt=JSON.parse(fs.readFileSync('fixture.json'));
const {id,sha,branch,repo,ci}=opt;
const file='observed';
function response(route,body) {
  if(opt.offline) throw Error();
  if(route==='user')return {login:'owner',id:opt.actor};
  const root='repos/'+repo;
  if(route===root)return {id,full_name:repo,default_branch:branch,private:true,
    disabled:false,archived:false,permissions:{push:opt.push}};
  assert(route.startsWith(root+'/'));
  if(body){
    assert.equal(route,root+'/releases');
    fs.appendFileSync('sent',JSON.stringify(body)+'\\n');
    if(opt.lost)throw Error('lost');
    fs.writeFileSync(file,JSON.stringify(body));return {};
  }
  const result=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):null;
  if(route.includes('/actions/runs?'))return {total_count:1,workflow_runs:[{
    event:'push',head_sha:sha,head_branch:branch,repository:{id},status:'completed',conclusion:ci}]};
  if(route.includes('matching-refs'))return result?[{ref:'refs/tags/'+result.tag_name,object:{type:'commit',sha}}]:[];
  if(route.includes('/releases?'))return [];
  if(route.includes('/releases/'))return {...result,id:37,published_at:'today',assets:[]};
  if(route.includes('/git/ref/heads/'))return {object:{sha:opt.tip}};
  throw Error('unexpected endpoint');
}
cp.execFileSync=(exe,args,opts)=>{
  assert.deepEqual(args.slice(0,3),['api','--hostname','github.com']);
  if(opts.input)assert.deepEqual(args.slice(4),['--method','POST','--input','-']);
  return JSON.stringify(response(args[3],opts.input && JSON.parse(opts.input)));
};
syncBuiltinESMExports();
`;

function installation(t) {
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ch-release-')));

  const root=path.join(dir,'.collabhub-releases','current','collab-hub');
  const local=path.join(dir,'local');
  fs.mkdirSync(local,{recursive:true});
  fs.writeFileSync(path.join(local,'dashboard-release.txt'),'current');
  fs.writeFileSync(path.join(dir,'transport.mjs'),transport);
  fs.writeFileSync(path.join(dir,process.platform==='win32'?'gh.exe':'gh'),'');
  for(const part of ['bin','core'])fs.cpSync(path.join(REPO_ROOT,part),path.join(root,part),{recursive:true});
  const db=openDb(path.join(dir,'data','v10.db'));
  t.after(()=>{if(db.isOpen)db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});});
  const env={...process.env,COLLAB_HUB_WORKSPACE_ROOT:dir,COLLAB_HUB_APP_ROOT:dir,GH_DEBUG:'',GH_HOST:''};
  for(const key of Object.keys(env))if(key.toLowerCase()==='path')delete env[key];
  env.PATH=dir;
  function call(mode,scope,options,digest,fail=false){
    fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(scope));
    fs.writeFileSync(path.join(root,'fixture.json'),JSON.stringify(options));
    const args=['--import','../../../transport.mjs','bin/collab-hub.mjs','release','--'+mode,'manifest.json'];
    if(digest)args.push(digest);
    const result=spawnSync(process.execPath,args,{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:15000});
    assert.equal(result.status,fail?1:0,result.stderr);
    if(!fail)return JSON.parse(result.stdout.slice(result.stdout.indexOf('{\n')));
  }
  return {call,db,root,local};
}

test('one installation handles different repositories, default branches and versions without registration',t=>{
  const {call,db,root,local}=installation(t);
  let n=0;
  for(const repo of ['owner/first','owner/first','another-org/new-project']){
    n++;
    fs.rmSync(path.join(root,'observed'),{force:true});
    const sha=String(n).repeat(40);
    const m={repo,sha,tag:'v'+n,title:'Example '+n,body:'多语言正文'};
    const o={repo,sha,tip:sha,branch:n===3?'stable/app':'main',ci:'success',push:true,id:n===3?8:7,actor:10};
    const preview=call('check',m,o);
    const key=preview.expectedHash;
    if(n===1){
      for(const change of [{tip:'a'.repeat(40)},{actor:11},{push:false},{ci:'failure'},{id:123},{branch:'different'}])
        call('deliver',m,{...o,...change},key,true);
      call('deliver',{...m,body:'changed'},o,key,true);
      call('withdraw',preview,{...o,offline:true},key);
      call('deliver',m,o,key,true);
      m.title='new scope';
    }
    const digest=call('check',m,o).expectedHash;
    call('deliver',m,{...o,lost:n===2},digest,n===2);
    assert.equal(call('inspect',m,o).published,n!==2);
    call('deliver',m,o,digest,true);
    if(n===2){
      const other={...m,title:'different notes'};
      call('check',other,o,undefined,true);
    }
    assert.equal(fs.readFileSync(path.join(root,'sent'),'utf8').trimEnd().split('\n').length,n);
    assert.equal(fs.existsSync(path.join(local,'delivery-hosts.json')),false);
  }
  assert.equal(verifyAuditChain(db).ok,true);
  db.close();
});
