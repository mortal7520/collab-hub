import { REPO_ROOT } from '../core/config.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hostFixture } from './host-fixture.mjs';
import { deliveryHash, recordDelivery, requireApproval } from '../core/gates.mjs';
import { mergeScope, mergeWorktree } from '../adapters/vcs.mjs';
import { verifyAuditChain } from '../core/db.mjs';

test('a receipt records an exact effect once and never grants privileges', t => {
  const { db, dir } = hostFixture(t);
  const action = 'external_send';
  const payload = { message: 'deploy:site-me:fixture' };
  const targetId = 'site-me-fixture';
  const scope = { payload, targetId, expectedHash: deliveryHash(action, targetId, payload) };
  const invoke = opts => recordDelivery(db, action, { ...scope, ...opts });
  assert.throws(() => requireApproval(db, action, { ...scope, actor: 'local-release', surface: 'manual' }),
    { code: 'DELIVERY_NOT_AUTHORIZED' });
  for (const op of ['delete_dirty_worktree','delete_branch','spend','unknown']) {
    assert.throws(() => recordDelivery(db, op, scope), { code: 'DELIVERY_SCOPE' });
  }
  assert.throws(() => invoke({ payload: { message: 'other' } }), { code: 'DELIVERY_DRIFT' });
  assert.equal(invoke({validateOnly:true}).allowed, undefined);
  assert.equal(fs.existsSync(path.join(dir,'local','delivery-hosts.json')), false);
  assert.equal(invoke().receipt.status, 'consumed');
  assert.throws(() => invoke(), { code: 'DELIVERY_CLOSED' });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM approvals WHERE status <> 'blocked'").get().n, 0);
  assert.equal(verifyAuditChain(db).ok, true);
});

test('withdrawal and write failure never leave usable grants', t => {
  const { db } = hostFixture(t);
  const action = 'modify_production';
  const targetId = 'local-test';
  const payload = { from: 'a', to: 'b' };
  const expectedHash = deliveryHash(action, targetId, payload);
  const apply = opts => recordDelivery(db, action, { targetId, payload, expectedHash, ...opts });
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk'); END");
  assert.throws(() => apply(), /disk/);
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE approval_id=?").get('dlv_' + expectedHash).n, 0);
  db.exec('DROP TRIGGER fail');
  assert.equal(apply({ revoke: true }).receipt.status, 'revoked');
  assert.throws(() => apply(), { code: 'DELIVERY_CLOSED' });
  assert.equal(verifyAuditChain(db).ok, true);
});

test('moved main or candidate blocks before reservation, exact fast forward retains the original object', t => {
  const { dir, db } = hostFixture(t);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, windowsHide: true, encoding: 'utf8' }).trim();
  const commit = msg => git('-c','user.name=Fixture', '-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','--allow-empty','-qm',msg);
  git('init','-q','-b','main');
  commit('remote');
  const from = git('rev-parse','HEAD');
  commit('local');
  const base = git('rev-parse','HEAD');
  commit('candidate');
  const to = git('rev-parse','HEAD');
  git('branch','next',to);
  git('switch','-q','--detach');
  git('branch','-f','main',base);
  git('switch','-q','main');
  const scope = mergeScope(repoDir,'next','main',true);
  const merge = () => mergeWorktree(db, {repoDir, branchName:'next', fastForward:true, expectedHash:scope.expectedHash});
  git('update-ref','refs/heads/main',from,base);
  assert.throws(merge, { code: 'DELIVERY_DRIFT' });
  git('update-ref','refs/heads/main',base,from);
  git('branch','-f','next',base);
  assert.throws(merge, { code: 'DELIVERY_DRIFT' });
  git('branch','-f','next',to);
  assert.equal(merge().merged_sha, to);
  assert.equal(git('rev-parse','main'), to);
  assert.throws(merge, { code: 'DELIVERY_DRIFT' });
  git('update-ref','refs/heads/main',base,to);
  assert.throws(merge, { code: 'DELIVERY_CLOSED' });
  assert.equal(git('rev-parse','main'), base);
  assert.equal(verifyAuditChain(db).ok, true);
});

test('an incomplete or redirected merge cannot be recorded', t => {
  const {db, dir} = hostFixture(t);
  const action = 'merge_worktree';
  const targetId = 'reviewed';
  const payload = { repo_dir: dir, branch_name: targetId, base_ref: 'main', fast_forward: true,
    base_sha:'a'.repeat(40), head_sha:'b'.repeat(40), head_tree:'c'.repeat(40) };
  const invoke = data => recordDelivery(db, action, { targetId, payload:data,
    expectedHash:deliveryHash(action,targetId,data) });
  const deny = data => assert.throws(() => invoke(data), {code:'DELIVERY_SCOPE'});
  deny({...payload,branch_name:'other'});
  deny({...payload,fast_forward:1});
  deny({...payload,repo_dir:'relative'});
  deny({...payload,base_ref:targetId});
  for (const field of Object.keys(payload)) {
    const copy = {...payload};
    delete copy[field];
    deny(copy);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n,0);
});

test('one maintenance CLI delivers two versions across a selector change with no new registration', t => {
  const {db, dir} = hostFixture(t);
  const root = path.join(dir, 'maintenance', 'collab-hub');
  const repo = path.join(dir, 'project');
  fs.mkdirSync(repo);
  for (const folder of ['core','adapters','drivers','bin']) {
    fs.cpSync(path.join(REPO_ROOT, folder), path.join(root, folder), { recursive: true });
  }
  for (const name of ['package.json','tools.json','sandbox.json']) fs.copyFileSync(path.join(REPO_ROOT,name),path.join(root,name));
  fs.writeFileSync(path.join(root,'.collab-hub.local.json'), JSON.stringify({ appRoot:dir }));
  const entry = path.join(root,'bin','merge.mjs');
  const file = path.join(dir,'local','delivery-hosts.json');
  const selector = path.join(dir,'local','dashboard-release.txt');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const git = (...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    ...args], {cwd:repo,encoding:'utf8',windowsHide:true}).trim();
  const run = (mode,...args) => execFileSync(process.execPath,[entry,mode,repo,'main','next',...args],
    {env:{...process.env,COLLAB_HUB_APP_ROOT:dir,COLLAB_HUB_DB_PATH:path.join(dir,'data','v10.db')},cwd:dir,encoding:'utf8',windowsHide:true,stdio:'pipe'});
  git('init','-q','-b','main');
  git('commit','-qm','start','--allow-empty','--no-gpg-sign');
  git('branch','next');
  for (const version of ['one','two']) {
    fs.writeFileSync(selector,version);
    git('switch','-q','next');
    fs.writeFileSync(path.join(repo,'result.txt'),version);
    git('add','result.txt');
    git('commit','-qm',version,'--no-gpg-sign');
    const head = git('rev-parse','HEAD');
    assert.throws(() => run('--check',git('rev-parse','main'),head),/DELIVERY_DRIFT/);
    git('switch','-q','main');
    const base = git('rev-parse','HEAD');
    assert.equal(JSON.parse(run('--check',base,head)).payload.head_sha,head);
    assert.throws(() => run('--deliver',base,'0'.repeat(40)),/Merge target changed/);
    assert.throws(() => run('--deliver','0'.repeat(40),head),/Merge target changed/);
    const command = (...extra) => execFileSync(process.execPath, [path.join(REPO_ROOT,'bin','collab-hub.mjs'),
      'merge','--repo',repo,'--base','main','--branch','next','--from',base,'--to',head,...extra],
      {env:{...process.env,COLLAB_HUB_APP_ROOT:dir,COLLAB_HUB_DB_PATH:path.join(dir,'data','v10.db')},
        cwd:dir,encoding:'utf8',windowsHide:true,stdio:'pipe'});
    assert.throws(() => command('--to',head),/Ambiguous merge/);
    assert.throws(() => command('--dry-run='),/INVALID_MERGE_PREVIEW/);
    const before = db.prepare('SELECT COUNT(*) n FROM audit').get().n;
    assert.throws(() => execFileSync(process.execPath, [path.join(REPO_ROOT,'bin','collab-hub.mjs'),
      'merge','next','--repo',repo,'--base','main','--dry-run'],
      {env:{...process.env,COLLAB_HUB_APP_ROOT:dir,COLLAB_HUB_DB_PATH:path.join(dir,'data','v10.db')},
        cwd:dir,encoding:'utf8',windowsHide:true,stdio:'pipe'}),/INVALID_MERGE_PREVIEW/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM audit').get().n,before);
    fs.writeFileSync(path.join(repo,'keep.txt'),'untouched');
    assert.throws(() => command(),/MAIN_WORKTREE_DIRTY/);
    assert.equal(fs.readFileSync(path.join(repo,'keep.txt'),'utf8'),'untouched');
    fs.unlinkSync(path.join(repo,'keep.txt'));
    command('--dry-run');
    assert.equal(git('rev-parse','HEAD'),base);
    assert.equal(JSON.parse(version==='one'?run('--deliver',base,head):command()).merged_sha,head);
    assert.throws(() => run('--deliver',base,head));
    assert.equal(git('rev-parse','HEAD'),head);
    assert.equal(fs.readFileSync(path.join(repo,'result.txt'),'utf8'),version);
    assert.equal(fs.existsSync(file),false);
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE action='delivery.consumed'").get().n,2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM approvals').get().n,0);
  assert.equal(verifyAuditChain(db).ok,true);
});

test('incomplete previews require no existing database and never create one', t => {
  const {dir} = hostFixture(t);
  const empty = path.join(dir,'unused');
  for (const args of [[],['--repo','--base','main','--branch','x','--from','a','--to','b']]) {
    assert.throws(() => execFileSync(process.execPath,[path.join(REPO_ROOT,'bin','collab-hub.mjs'),'merge','--dry-run',...args],
      {env:{...process.env,COLLAB_HUB_APP_ROOT:empty,COLLAB_HUB_DB_PATH:path.join(empty,'data','v10.db')},
       cwd:dir,encoding:'utf8',windowsHide:true,stdio:'pipe'}),/INVALID_MERGE_PREVIEW/);
    assert.equal(fs.existsSync(empty),false);
  }
});
