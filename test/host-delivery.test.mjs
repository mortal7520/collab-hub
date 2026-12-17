import { REPO_ROOT, sha256Hex } from '../core/config.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hostFixture } from './host-fixture.mjs';
import { deliveryHash, localDelivery, requireApproval } from '../core/gates.mjs';
import { mergeScope, mergeWorktree } from '../adapters/vcs.mjs';
import { verifyAuditChain } from '../core/db.mjs';

test('only an installed operator may reserve an exact effect, once, without issuing credentials', t => {
  const { db, policy, install, dir } = hostFixture(t, ['external_send']);
  const action = 'external_send';
  const payload = { message: 'deploy:site-me:fixture' };
  const targetId = 'site-me-fixture';
  const scope = { payload, targetId, expectedHash: deliveryHash(action, targetId, payload) };
  const invoke = opts => localDelivery(db, action, { ...scope, ...opts });
  assert.throws(() => requireApproval(db, action, { ...scope, actor: 'local-release', surface: 'manual' }),
    { code: 'DELIVERY_NOT_AUTHORIZED' });
  for (const field of ['username','database','uid','release','node','entry','sha256']) {
    const obj = field in policy ? policy : policy.hosts[0];
    const prior = obj[field];
    obj[field] = 'drift';
    install();
    assert.throws(() => invoke(), { code: 'UNTRUSTED_OPERATOR' });
    obj[field] = prior;
  }
  install();
  for (const op of ['delete_dirty_worktree','delete_branch','spend','unknown']) {
    assert.throws(() => localDelivery(db, op, scope), { code: 'DELIVERY_SCOPE' });
  }
  assert.throws(() => invoke({ payload: { message: 'other' } }), { code: 'DELIVERY_DRIFT' });
  const selector = path.join(dir, 'local', 'dashboard-release.txt');
  const selected = fs.readFileSync(selector);
  fs.writeFileSync(selector, 'earlier-release');
  assert.throws(() => invoke(), { code: 'UNTRUSTED_OPERATOR' });
  fs.writeFileSync(selector, selected);
  assert.equal(invoke({ validateOnly: true }).allowed, true);
  assert.equal(invoke().receipt.status, 'consumed');
  assert.throws(() => invoke(), { code: 'DELIVERY_CLOSED' });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM approvals WHERE status <> 'blocked'").get().n, 0);
  assert.equal(verifyAuditChain(db).ok, true);
});

test('withdrawal and write failure never leave usable grants', t => {
  const { db } = hostFixture(t, ['modify_production']);
  const action = 'modify_production';
  const targetId = 'local-test';
  const payload = { from: 'a', to: 'b' };
  const expectedHash = deliveryHash(action, targetId, payload);
  const apply = opts => localDelivery(db, action, { targetId, payload, expectedHash, ...opts });
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk'); END");
  assert.throws(() => apply(), /disk/);
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE approval_id=?").get('dlv_' + expectedHash).n, 0);
  db.exec('DROP TRIGGER fail');
  assert.equal(apply({ revoke: true }).allowed, false);
  assert.throws(() => apply(), { code: 'DELIVERY_CLOSED' });
  assert.equal(verifyAuditChain(db).ok, true);
});

test('moved main or candidate blocks before reservation, exact fast forward retains the original object', t => {
  const { dir, db, route } = hostFixture(t);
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
  const merge = () => mergeWorktree(db, {repoDir, branchName:'next', fastForward:true, ...route(repoDir,'next',true), expectedHash:scope.expectedHash});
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

test('missing, duplicate and incomplete routes deny even matching omissions in the request', t => {
  const {db, dir, route, policy, install} = hostFixture(t);
  const action = 'merge_worktree';
  const routeName = 'fixture';
  const targetId = 'reviewed';
  const payload = { repo_dir: dir, branch_name: targetId, base_ref: 'main', fast_forward: true,
    base_sha:'a'.repeat(40), head_sha:'b'.repeat(40), head_tree:'c'.repeat(40) };
  const invoke = data => localDelivery(db, action, { targetId, payload:data, routeName,
    expectedHash:deliveryHash(action,targetId,data) });
  const deny = data => assert.throws(() => invoke(data), {code:'DELIVERY_SCOPE'});
  deny(payload);
  route(dir, targetId, true);
  const host = policy.hosts[0];
  const r = host.routes[0];
  for (const routes of [[], [r,r], [{...r,branchName:'other'}], [{...r,fastForward:1}], [{}]]) {
    host.routes = routes;
    install();
    deny(payload);
  }
  host.routes = [{name:routeName,branchName:targetId}];
  install();
  deny({branch_name:targetId});
  host.routes = [r];
  install();
  for (const field of Object.keys(payload)) {
    const copy = {...payload};
    delete copy[field];
    deny(copy);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n,0);
});

test('one maintenance CLI delivers two versions across a selector change with no new registration', t => {
  const {db, dir, policy, route} = hostFixture(t);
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
  const digest = p => sha256Hex(fs.readFileSync(p));
  policy.release = root;
  const files = ['core/gates.mjs','adapters/vcs.mjs','core/config.mjs','core/db.mjs'].map(name => {
    const p = path.join(root,name);
    return {path:p,sha256:digest(p)};
  });
  Object.assign(policy.hosts[0], {entry,files,sha256:digest(entry),nodeArgs:[]});
  route(repo, 'next', true);
  const initial = digest(file);
  const git = (...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    ...args], {cwd:repo,encoding:'utf8',windowsHide:true}).trim();
  const run = (mode,...args) => execFileSync(process.execPath,[entry,mode,'fixture',...args],
    {cwd:dir,encoding:'utf8',windowsHide:true,stdio:'pipe'});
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
    git('switch','-q','main');
    const { expectedHash } = JSON.parse(run('--check'));
    assert.throws(() => run('--deliver','0'.repeat(64)),/Merge target changed/);
    assert.equal(JSON.parse(run('--deliver',expectedHash)).merged_sha,head);
    assert.throws(() => run('--deliver',expectedHash));
    assert.equal(git('rev-parse','HEAD'),head);
    assert.equal(fs.readFileSync(path.join(repo,'result.txt'),'utf8'),version);
    assert.equal(digest(file),initial);
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit WHERE action='delivery.consumed'").get().n,2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM approvals').get().n,0);
  assert.equal(verifyAuditChain(db).ok,true);
});
