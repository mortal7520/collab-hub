import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { REPO_ROOT, resolveRuntimeConfig, findOnPath } from '../core/config.mjs';
import { verifyAuditChain } from '../core/db.mjs';
import { deliveryHash, recordDelivery } from '../core/gates.mjs';

function check(ok,msg){ if(!ok) throw Error(msg); }
function request(endpoint,body){
  const gh=findOnPath([process.platform==='win32'?'gh.exe':'gh']);
  check(gh && path.isAbsolute(gh),'GitHub CLI missing');
  const args=['api','--hostname','github.com',endpoint];
  if(body) args.push('--method','POST','--input','-');
  try {
    return JSON.parse(execFileSync(gh,args,{cwd:REPO_ROOT,windowsHide:true,timeout:35000,
      encoding:'utf8',input:body?JSON.stringify(body):'',stdio:['pipe','pipe','pipe'],
      env:{...process.env,GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',GH_PAGER:'cat'}}));
  }catch{ throw Error('GitHub response unavailable. Inspect only after a send.'); }
}
function readManifest(file){
  const m=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  check(m && Object.keys(m).sort().join(',')==='body,repo,sha,tag,title' &&
    Object.values(m).every(x=>typeof x==='string') &&
    /^(?:[A-Za-z0-9-]+\/)?(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(m.repo),'Invalid manifest');
  validateText(m);
  const {sha,tag}=m;
  check(/^[a-f0-9]{40}$/.test(sha) && /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(tag) &&
    !tag.includes('..') && !tag.endsWith('.') && !tag.endsWith('.lock'),'Invalid tag or commit');
  return m;
}
function validateText({title,body}){
  check(title.trim() && title.length<=180 && !/[\x00-\x1f]/.test(title) &&
    body.trim() && body.length<=16000 && !body.includes('\0'),'Invalid text');
}
function plan(file){
  const {repo,sha,tag,title,body}=readManifest(file);
  const account=request('user');
  check(typeof account.login==='string' && account.login && Number.isSafeInteger(account.id) && account.id>0,'No active GitHub account');
  const full=repo.includes('/')?repo:account.login+'/'+repo;
  check(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(full),'Missing GitHub account');
  const url='repos/'+full;
  const data={tag_name:tag,target_commitish:sha,name:title,body,draft:false,prerelease:false,make_latest:'true'};
  const {id,default_branch:branch,private:isPrivate}=repository({full,url});
  return {id,full,url,data,branch,isPrivate,actor:account.id};
}
function repository(p){
  const r=request(p.url);
  check(Number.isSafeInteger(r.id) && r.id>0 && typeof r.default_branch==='string' &&
    r.default_branch && typeof r.private==='boolean','Incomplete repository metadata');
  check(r.full_name===p.full && r.archived===false && r.disabled===false &&
    r.permissions?.push===true,'Repository mismatch');
  if(p.id!==undefined) check(r.id===p.id && r.default_branch===p.branch &&
    r.private===p.isPrivate,'Repository identity changed');
  return r;
}
function tags(p){
  const tag='tags/'+p.data.tag_name;
  const refs=request(p.url+'/git/matching-refs/'+tag);
  check(Array.isArray(refs),'Missing tag data');
  return refs.filter(ref=>ref.ref==='refs/'+tag);
}
function inspect(p){
  const refs=tags(p);
  if(!refs.length)return {published:false,tagPresent:false};
  const d=p.data;
  check(refs.length===1 && refs[0].object.type==='commit' && refs[0].object.sha===d.target_commitish,'Tag drift');
  const r=request(p.url+'/releases/tags/'+d.tag_name);
  matchRelease(r,d);
  return {published:true,sha:d.target_commitish,link:r.html_url,latest:request(p.url+'/releases/latest').id===r.id};
}
function matchRelease(r,d){
  const normalize=s=>s.replace(/\r\n/g,'\n').trimEnd();
  check(r.tag_name===d.tag_name && r.name===d.name && normalize(r.body)===normalize(d.body) &&
    r.draft===false && r.prerelease===false && r.published_at && r.assets.length===0,'Release mismatch');
}
function verify(p){
  const sha=p.data.target_commitish;
  const branch=encodeURIComponent(p.branch);
  const page=request(p.url+'/actions/runs?branch='+branch+'&event=push&head_sha='+sha+'&per_page=100');
  check(page.total_count>0 && page.total_count===page.workflow_runs?.length &&
    page.workflow_runs.every(run=>run.head_sha===sha && run.head_branch===p.branch && run.event==='push' &&
      run.status==='completed' && run.conclusion==='success' && run.repository.id===p.id),'Default branch CI incomplete');
  check(!tags(p).length,'Existing tag. Inspect only.');
  const releases=request(p.url+'/releases?per_page=100');
  check(Array.isArray(releases) && !releases.some(x=>x.tag_name===p.data.tag_name || x.target_commitish===sha),'Existing release');
  repository(p);
  check(request('user').id===p.actor,'GitHub account changed');
  check(request(p.url+'/git/ref/heads/'+p.branch.split('/').map(encodeURIComponent).join('/')).object.sha===sha,'Branch moved');
}

// Use the active application and its existing journal, never a per-project registry.
function journal(preview) {
  const {appRoot,workspaceRoot}=resolveRuntimeConfig();
  const selected=fs.readFileSync(path.join(appRoot,'local','dashboard-release.txt'),'utf8').trim();
  check(/^[a-z0-9-]{1,63}$/.test(selected) &&
    fs.realpathSync.native(path.join(workspaceRoot,'.collabhub-releases',selected,'collab-hub'))===fs.realpathSync.native(REPO_ROOT),
    'Use the current installed CollabHub command');
  const file=path.join(appRoot,'data','v10.db');
  check(fs.statSync(file).isFile() && fs.realpathSync.native(file)===path.resolve(file),'Invalid receipt store');
  return new DatabaseSync(file,{readOnly:preview});
}

function reserve(db,mode,p,digest) {
  const action='external_send', targetId='github:'+p.full+':release:'+p.data.tag_name;
  const expectedHash=deliveryHash(action,targetId,p);
  const preview=mode==='--check';
  check(preview || digest===expectedHash,'Release changed');
  const opts={targetId,payload:p,expectedHash};
  check(verifyAuditChain(db).ok,'Audit mismatch');
  if(mode==='--withdraw')return recordDelivery(db,action,{...opts,revoke:true});
  recordDelivery(db,action,{...opts,validateOnly:true});
  verify(p);
  check(!db.prepare("SELECT 1 FROM audit WHERE action='delivery.consumed' AND target_id=?").get(targetId),'Previously sent. Inspect only.');
  if(preview)return {targetId,repositoryId:p.id,expectedHash,sha:p.data.target_commitish,title:p.data.name,payload:p};
  // Include receipts from the previous standalone publisher. Serialize competing
  // claims even if two callers supplied different release notes.
  db.exec("CREATE TEMP TRIGGER once_per_tag BEFORE INSERT ON main.audit "+
    "WHEN EXISTS (SELECT 1 FROM audit WHERE action='delivery.consumed' AND target_id=NEW.target_id) "+
    "BEGIN SELECT RAISE(ABORT,'Previously sent. Inspect only.'); END");
  const {receipt}=recordDelivery(db,action,opts);
  check(receipt.status==='consumed' && receipt.id==='dlv_'+digest,'No receipt');
  console.log(JSON.stringify({receipt:receipt.id,targetId}));
  request(p.url+'/releases',p.data);
  const result=inspect(p);
  check(result.published && result.latest,'Unconfirmed send. Inspect only.');
  return result;
}

export function release([mode,file,digest,...extra]){
  const read=['--inspect','--check'].includes(mode);
  check(file && !extra.length && (read?digest===undefined:
    ['--deliver','--withdraw'].includes(mode)&&/^[a-f0-9]{64}$/.test(digest||'')),
    'Use release --inspect|--check FILE or --deliver|--withdraw FILE DIGEST');
  check(!process.env.GH_HOST && !process.env.GH_DEBUG,'Use github.com without debug logging');
  const p=mode==='--withdraw'?JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')).payload:plan(file);
  if(mode==='--inspect')return inspect(p);
  const db=journal(read);
  try { return reserve(db,mode,p,digest); } finally { db.close(); }
}
