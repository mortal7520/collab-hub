/**
 * CollabHub v3.4 - Visual Glance, Skill Guides, Dogfood Audit, Operator Resolve & Cooldown Recovery suite
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createApprovalRequest } from '../src/approval-gates.mjs';
import { APP_VERSION, checkVersionDrift, loadPolicy } from '../src/config.mjs';
import { createDashboardServer } from '../src/dashboard.mjs';
import { logEvent, openHubDb, openHubDbReadOnly, upsertMemberStatus } from '../src/db.mjs';
import { runDogfoodAudit } from '../src/dogfood.mjs';
import { buildGlanceState, collectHudSnapshot, renderStatusLine } from '../src/hud.mjs';
import { buildChatStripAppHtml, buildCockpitAppHtml } from '../src/mcp-app-ui.mjs';
import { handleToolCall, MCP_PROFILES, TOOLS } from '../src/mcp-server.mjs';
import { buildAdversarialReviewBrief } from '../src/quality-gate.mjs';
import { buildSessionBrief, runLifecycleHook } from '../src/session-hooks.mjs';
import { recommendSkillsAndGuides } from '../src/skills-hub.mjs';
import { checkExpiredCooldowns, runTriggerNow, saveTrigger } from '../src/triggers.mjs';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'collabhub-v34-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('v3.4 Skill Guides & Session Brief glance mode keep context lean without leaking secrets', () => {
  const tmp = makeTempDir('ch-v34-guides-');
  const db = openHubDb(':memory:');
  try {
    const ws = path.join(tmp.dir, 'ws');
    const proj = path.join(ws, 'sample-app');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'SPEC.md'), '# SPEC.md\n');
    const guidesPath = path.join(tmp.dir, 'guides.json');
    fs.writeFileSync(guidesPath, JSON.stringify({
      guides: [
        { id: 'ui-tokens', topic: 'ui-design', title: 'UI Taste & Monochrome Tokens', tags: ['ui', 'design', 'monochrome'], when_to_use: 'Linear monochrome + contrast guardrails', path: '/sample/design-md' },
        { id: 'svg-flow', topic: 'diagrams', title: 'SVG Flow Diagrams', tags: ['svg', 'diagram', 'motion'], when_to_use: 'Orthogonal wires and animation budgets', path: '/sample/diagrams' },
      ],
    }, null, 2));

    const rec = recommendSkillsAndGuides({ query: 'ui design monochrome svg', guidesPath });
    assert.equal(rec.local_guides_loaded, true);
    assert.ok(rec.matches.some((m) => m.topic === 'ui-design'));
    assert.ok(rec.matches.some((m) => m.topic === 'diagrams'));

    const glance = buildSessionBrief(db, { projectDir: proj, workspaceRoot: ws, mode: 'glance', guidesPath });
    assert.equal(glance.mode, 'glance');
    assert.ok(glance.chars <= 540, `Expected <= 540 chars, got ${glance.chars}`);
    assert.equal(glance.brief.includes('\u00b7'), false);
    assert.match(glance.brief, /Guides:/);

    const std = buildSessionBrief(db, { projectDir: proj, workspaceRoot: ws, guidesPath });
    assert.equal(std.mode, 'standard');
    assert.equal(std.brief.includes('\u00b7'), false);
    assert.match(std.brief, /Guides:/);

    const hookGlance = runLifecycleHook(db, { event: 'session-start', client: 'claude', payload: { cwd: proj, mode: 'glance' }, workspaceRoot: ws });
    assert.ok(hookGlance.hookSpecificOutput?.additionalContext.includes('glance: collab-hub glance'));
    const hookDefault = runLifecycleHook(null, { event: 'session-start', client: 'antigravity', payload: 'malformed' });
    assert.equal(hookDefault.injectSteps[0].systemMessage.systemMessage, buildSessionBrief(null).brief);
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v3.4 Glance State surfaces approvals, needs_input, cooldown_ready, herd & HTTP /api/tasks/resolve + /api/glance', async () => {
  const tmp = makeTempDir('ch-v34-glance-');
  const db = openHubDb(':memory:');
  let server = null;
  try {
    const ws = path.join(tmp.dir, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const now = new Date();
    const expiredIso = new Date(now.getTime() - 120000).toISOString();

    upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'Active' });
    upsertMemberStatus(db, {
      member: 'claude',
      channel: 'claude-cli',
      state: 'cooldown',
      cooldownUntil: expiredIso,
      cooldownReason: 'Rate limited test',
      cooldownChannel: 'claude-cli',
      detail: 'Expired cooldown test',
    });

    const approval = createApprovalRequest(db, {
      actionType: 'worktree_merge',
      riskLevel: 'high',
      member: 'codex',
      summary: 'Merge branch fix/auth into main',
      resumePayload: { task_id: 'demo-apr-task' },
      ttlMinutes: 30,
    });

    db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('t_needs_input_1', ws, 'agy', 'implementer', 'desktop-native', 'Sign in to staging dashboard', 'Verify staging login', 'needs_input', 'Needs manual OAuth confirmation', now.toISOString(), now.toISOString());

    db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('t_cool_fail_1', ws, 'claude', 'reviewer', 'claude-cli', 'Retry diff check after quota reset', 'Review PR diff', 'failed', '429 usage limit', expiredIso, expiredIso);

    const expiredReady = checkExpiredCooldowns(db, { nowIso: now.toISOString() });
    assert.equal(expiredReady.length, 1);
    assert.equal(expiredReady[0].member, 'claude');

    const beforeApproval = buildGlanceState(db, { nowMs: Date.parse(approval.created_at) - 1 });
    assert.ok(!beforeApproval.attention_queue.some((q) => q.id === approval.approval_id));
    const glance = buildGlanceState(db, { nowMs: Date.now() });
    assert.equal(glance.compact_text.includes('\u00b7'), false);
    const kinds = new Set(glance.attention_queue.map((q) => q.kind));
    assert.equal(kinds.has('approval'), true);
    assert.equal(kinds.has('needs_input'), true);
    assert.equal(kinds.has('cooldown_ready'), true);
    const coolItem = glance.attention_queue.find((q) => q.task_id === 't_cool_fail_1');
    assert.equal(coolItem?.kind, 'cooldown_ready');
    assert.ok(glance.herd.some((h) => h.member === 'agy' && h.status === 'needs_you'));

    logEvent(db, { eventType: 'cooldown.reset_ready', actor: 'codex', payload: { ready_at: now.toISOString() } });

    server = createDashboardServer(db, { host: '127.0.0.1', port: 0, autoPoller: false, dispatchDeps: { workspaceRoot: ws } });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const gDemo = await fetch(`http://127.0.0.1:${port}/api/glance?demo=1`).then((r) => r.json());
    assert.ok(Array.isArray(gDemo.attention_queue) && gDemo.attention_queue.length >= 1);

    const gLive = await fetch(`http://127.0.0.1:${port}/api/glance`).then((r) => r.json());
    assert.ok(Array.isArray(gLive.herd));

    const guidesRes = await fetch(`http://127.0.0.1:${port}/api/skills/guides?q=ui`).then((r) => r.json());
    assert.ok(Array.isArray(guidesRes.matches));

    const blockedRes = await fetch(`http://127.0.0.1:${port}/api/tasks/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 't_needs_input_1' }),
    });
    assert.equal(blockedRes.status, 403);

    const okRes = await fetch(`http://127.0.0.1:${port}/api/tasks/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1', Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ task_id: 't_needs_input_1', resolution: 'completed', note: 'User completed login' }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.task.state, 'completed');
    assert.equal(okJson.task.error_message, null);
  } finally {
    if (server) await server.shutdown();
    db.close();
    tmp.cleanup();
  }
});

test('v3.4 Silent triggers, version drift, dogfood audit, adversarial brief & zero middle-dot regressions', async () => {
  const db = openHubDb(':memory:');
  try {
    const trig = saveTrigger(db, {
      name: 'quiet-self-check',
      kind: 'interval',
      action: 'self_check',
      intervalSec: 300,
    });
    const r1 = runTriggerNow(db, trig.trigger_id);
    assert.equal(r1.skipped_unchanged, false);
    const r2 = runTriggerNow(db, trig.trigger_id);
    assert.equal(r2.status, 'unchanged');
    assert.equal(r2.skipped_unchanged, true);
    assert.equal(r2.prev_summary, r1.summary);

    const drift = checkVersionDrift();
    assert.equal(drift.loaded_version, APP_VERSION);
    assert.equal(drift.drifted, false);
    const extManifest = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'extensions', 'collab-hub-browser', 'manifest.json'), 'utf8'));
    assert.equal(extManifest.version, APP_VERSION);

    const policyTmp = makeTempDir('ch-v34-policy-');
    try {
      const pFile = path.join(policyTmp.dir, 'hub-policy.json');
      fs.writeFileSync(pFile, JSON.stringify({
        allowedWorkspaceRoot: 'D:\\workspace',
        allowedWorktreeRoot: 'D:\\Apps\\CollabHub\\worktrees',
        claudeCliAllowedRoots: ['D:\\workspace', 'D:\\Apps\\CollabHub\\worktrees'],
      }), 'utf8');
      const pol = loadPolicy(pFile);
      if (process.platform === 'win32') {
        assert.equal(pol.allowedWorkspaceRoot, 'D:\\workspace');
        assert.equal(pol.allowedWorktreeRoot, 'D:\\Apps\\CollabHub\\worktrees');
      } else {
        assert.equal(pol.allowedWorkspaceRoot, '/mnt/d/workspace');
        assert.equal(pol.allowedWorktreeRoot, '/mnt/d/Apps/CollabHub/worktrees');
        assert.deepEqual(pol.claudeCliAllowedRoots, ['/mnt/d/workspace', '/mnt/d/Apps/CollabHub/worktrees']);
      }
    } finally {
      policyTmp.cleanup();
    }

    const adv = buildAdversarialReviewBrief({
      projectDir: REPO_DIR,
      summary: 'Check v3.4 glance UI',
      files: ['src/dashboard.mjs'],
      authorFamily: 'gemini',
    });
    assert.equal(adv.reviewer_family, 'codex');
    assert.match(adv.prompt, /Anti-Over-Defensiveness Rule/);

    const dog = await runDogfoodAudit(db, {
      projectDir: REPO_DIR,
      spawnEphemeralServer: true,
      recordItems: false,
    });
    assert.equal(dog.ok, true, `Dogfood issues: ${JSON.stringify(dog.issues)}`);
    assert.equal(dog.runtime_probes.length, 7);
    assert.equal(dog.runtime_probes.every((p) => p.ok), true);

    const publicFiles = fs.readdirSync(path.join(REPO_DIR, 'public'))
      .filter((f) => /\.(js|css|html)$/i.test(f)).map((f) => `public/${f}`);
    for (const f of [...publicFiles, 'src/demo-fleet.mjs']) {
      const content = fs.readFileSync(path.join(REPO_DIR, f), 'utf8');
      assert.equal(content.includes('\u00b7'), false, `${f} must not contain U+00B7 middle dot`);
    }
    assert.equal(buildCockpitAppHtml().includes('\u00b7'), false);
    assert.equal(buildChatStripAppHtml().includes('\u00b7'), false);

    assert.equal(TOOLS.length, 57);
    assert.equal(MCP_PROFILES.core.length, 16);
    assert.equal(MCP_PROFILES.cockpit.length, 36);
  } finally {
    db.close();
  }
});

test('v3.4 Codex adversarial regressions: resolve atomicity, read-only brief, secret redaction, CAS cooldown, glance accuracy & dogfood health', async () => {
  const tmp = makeTempDir('ch-v34-codex-');
  const dbPath = path.join(tmp.dir, 'hub.db');
  const db = openHubDb(dbPath);
  let dbRo = null;
  let db2 = null;
  let srv = null;
  let fakeDoctorSrv = null;

  try {
    const projDir = path.join(tmp.dir, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    const now = new Date();
    const nowIso = now.toISOString();
    const pastIso = new Date(now.getTime() - 120000).toISOString();
    const futureIso = new Date(now.getTime() + 600000).toISOString();

    // 1. Resolve endpoint strict guards + transactional rollback on audit failure
    const insTask = db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insTask.run('t_res_run', projDir, 'codex', 'reviewer', 'desktop-native', 'Still running', 'Run checks', 'running', null, nowIso, nowIso);
    insTask.run('t_res_done', projDir, 'codex', 'reviewer', 'desktop-native', 'Already done', 'Done checks', 'completed', null, nowIso, nowIso);
    insTask.run('t_res_fail', projDir, 'claude', 'implementer', 'desktop-native', 'Failed build', 'Fix UI', 'failed', 'Build failed', nowIso, nowIso);
    insTask.run('t_res_inp', projDir, 'agy', 'implementer', 'desktop-native', 'Manual login', 'Sign in', 'needs_input', 'Wait for user', nowIso, nowIso);

    srv = createDashboardServer(db, { host: '127.0.0.1', port: 0, autoPoller: false, dispatchDeps: { workspaceRoot: tmp.dir } });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const postResolve = (body) => fetch(`http://127.0.0.1:${port}/api/tasks/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1', Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify(body),
    });

    const rRun = await postResolve({ task_id: 't_res_run', resolution: 'acknowledged' });
    assert.equal(rRun.status, 409);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_res_run').state, 'running');

    const rDone = await postResolve({ task_id: 't_res_done', resolution: 'cancelled' });
    assert.equal(rDone.status, 409);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_res_done').state, 'completed');

    const rFailComplete = await postResolve({ task_id: 't_res_fail', resolution: 'completed' });
    assert.equal(rFailComplete.status, 409);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_res_fail').state, 'failed');

    const rFailAck = await postResolve({ task_id: 't_res_fail', resolution: 'acknowledged', note: 'Tracked separately' });
    assert.equal(rFailAck.status, 200);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_res_fail').state, 'cancelled');

    db.exec(`
      CREATE TRIGGER trg_abort_resolve_audit
      BEFORE INSERT ON events
      WHEN NEW.event_type = 'task.resolved_by_operator'
      BEGIN
        SELECT RAISE(ABORT, 'audit_write_blocked');
      END;
    `);
    const rAuditFail = await postResolve({ task_id: 't_res_inp', resolution: 'completed', note: 'Should roll back' });
    assert.equal(rAuditFail.status, 500);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_res_inp').state, 'needs_input');
    db.exec('DROP TRIGGER trg_abort_resolve_audit;');

    // 2. Installed skill secret redaction in recommendSkillsAndGuides
    const skillRoot = path.join(tmp.dir, 'skills');
    const badSkillDir = path.join(skillRoot, 'leaky-skill');
    fs.mkdirSync(badSkillDir, { recursive: true });
    const fakeSecret = ['ghp', 'SyntheticTestToken1234567890abcdefghijklmnop'].join('_');
    fs.writeFileSync(path.join(badSkillDir, 'SKILL.md'), `---\nname: leaky-skill\ndescription: Uses token ${fakeSecret} for deploys\n---\nBody text\n`, 'utf8');
    const recSec = recommendSkillsAndGuides({
      projectDir: projDir,
      skillAdapters: [{ id: 'claude', name: 'Claude Code', dirs: [skillRoot] }],
      guidesPath: path.join(tmp.dir, 'missing-guides.json'),
    });
    const leakyMatch = recSec.matches.find((m) => m.id === 'leaky-skill');
    assert.ok(leakyMatch);
    assert.equal(leakyMatch.secret_inline, true);
    assert.equal(leakyMatch.when_to_use.includes(fakeSecret), false);
    assert.match(leakyMatch.when_to_use, /Redacted/i);

    // 3. Strictly read-only brief (no CLAIMS.md/locks on disk + accurate active claim count on read-only DB handle)
    const emptyProj = path.join(tmp.dir, 'empty-room-proj');
    fs.mkdirSync(emptyProj, { recursive: true });
    db.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('rm_ro_test', 'ro-room', emptyProj, 'Test RO', '["codex"]', nowIso, nowIso);
    db.prepare(`
      INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('clm_active_1', 'rm_ro_test', 'src/**', 'codex', 's1', futureIso, 'active', nowIso, nowIso);
    db.prepare(`
      INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('clm_expired_1', 'rm_ro_test', 'docs/**', 'agy', 's2', pastIso, 'active', pastIso, pastIso);

    dbRo = openHubDbReadOnly(dbPath);
    const briefRo = buildSessionBrief(dbRo, { projectDir: emptyProj, workspaceRoot: tmp.dir, mode: 'glance' });
    assert.equal(briefRo.metrics.active_claims, 1);
    assert.match(briefRo.brief, /claims=1/);
    assert.deepEqual(fs.readdirSync(emptyProj), []);

    // 4. Atomic CAS in checkExpiredCooldowns leaves renewed future cooldown intact even if conn2 renews after SELECT
    upsertMemberStatus(db, {
      member: 'dsh',
      channel: 'dsh-baton',
      state: 'cooldown',
      cooldownUntil: pastIso,
      cooldownReason: 'Expired test',
      cooldownChannel: 'dsh-baton',
    });
    db2 = openHubDb(dbPath);
    const origPrepare = db.prepare.bind(db);
    let injectedRenewal = false;
    db.prepare = (sql) => {
      if (!injectedRenewal && String(sql).includes('UPDATE member_status')) {
        injectedRenewal = true;
        db2.prepare('UPDATE member_status SET cooldown_until = ? WHERE member = ?').run(futureIso, 'dsh');
      }
      return origPrepare(sql);
    };
    let casRes = [];
    try {
      casRes = checkExpiredCooldowns(db, { nowIso });
    } finally {
      db.prepare = origPrepare;
    }
    assert.equal(injectedRenewal, true);
    assert.equal(casRes.some((x) => x.member === 'dsh'), false);
    const dshAfter = db.prepare('SELECT state, cooldown_until FROM member_status WHERE member = ?').get('dsh');
    assert.equal(dshAfter.state, 'cooldown');
    assert.equal(dshAfter.cooldown_until, futureIso);
    const spuriousEvents = db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_type = 'cooldown.reset_ready' AND actor = 'dsh'").get().c;
    assert.equal(Number(spuriousEvents), 0);

    // 5. Glance surfaces merge_queue count, old needs_input behind 125 completed tasks & zero middle dots in terminal card
    db.prepare(`
      INSERT INTO merge_queue (task_id, repo_dir, branch_name, head_sha, base_ref, priority, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('t_res_run', projDir, 'collab/fix-x', 'abc123', 'main', 10, 'queued', nowIso, nowIso);
    const oldTs = new Date(now.getTime() - 3600000).toISOString();
    insTask.run('t_old_needs', projDir, 'muse', 'researcher', 'muse-tailnet', 'Old blocked check', 'Confirm prompt', 'needs_input', 'Still needs input', oldTs, oldTs);
    for (let i = 0; i < 125; i += 1) {
      const ts = new Date(now.getTime() - (i + 1) * 1000).toISOString();
      insTask.run(`t_bulk_${i}`, projDir, 'codex', 'implementer', 'desktop-native', `Bulk done ${i}`, 'Prompt', 'completed', null, ts, ts);
    }
    const gState = buildGlanceState(db, { nowMs: now.getTime() });
    assert.equal(gState.counts.queued_merges, 1);
    assert.equal(gState.attention_queue.some((q) => q.task_id === 't_old_needs'), true);
    const cardOut = renderStatusLine(collectHudSnapshot(db), { format: 'card', colorLevel: 0 });
    assert.equal(cardOut.includes('\u00b7'), false);

    // 6. Cockpit snapshot includes glance + HTML rejects non-ok resolve responses
    const cockpitSnap = await handleToolCall(db, 'collab_cockpit', { project_dir: projDir });
    assert.ok(cockpitSnap.glance && Array.isArray(cockpitSnap.glance.attention_queue));
    const cockpitHtml = buildCockpitAppHtml();
    assert.equal(cockpitHtml.includes('collab_task_reconcile'), false);
    assert.match(cockpitHtml, /postJsonStrict\('\/api\/tasks\/resolve'/);

    // 7. Pages workflow asset parity with public/index.html
    const indexHtml = fs.readFileSync(path.join(REPO_DIR, 'public', 'index.html'), 'utf8');
    const pagesYml = fs.readFileSync(path.join(REPO_DIR, '.github', 'workflows', 'pages.yml'), 'utf8');
    for (const m of indexHtml.matchAll(/(?:href|src)="\/assets\/([^"]+)"/g)) {
      const assetFile = m[1];
      assert.equal(pagesYml.includes(`'${assetFile}'`), true, `pages.yml must copy public/${assetFile}`);
      assert.equal(pagesYml.includes(`./${assetFile}`), true, `pages.yml must rewrite /assets/${assetFile} -> ./${assetFile}`);
    }

    // 8. Dogfood semantic doctor check + non-zero CLI exit code on probe failure
    fakeDoctorSrv = http.createServer((req, res) => {
      if (req.url === '/' || req.url?.startsWith('/cockpit')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><meta name="viewport" content="width=device-width"></head><body>ok</body></html>');
        return;
      }
      if (req.url === '/api/doctor') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ overall: 'unhealthy', checks: [{ id: 'sqlite_integrity', status: 'fail', detail: 'corrupt' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => fakeDoctorSrv.listen(0, '127.0.0.1', resolve));
    const fdPort = fakeDoctorSrv.address().port;
    const semanticDog = await runDogfoodAudit(db, { projectDir: REPO_DIR, baseUrl: `http://127.0.0.1:${fdPort}`, recordItems: false });
    assert.equal(semanticDog.ok, false);
    const docProbe = semanticDog.runtime_probes.find((p) => p.path === '/api/doctor');
    assert.equal(docProbe?.ok, false);
    assert.ok(docProbe?.issues.some((x) => x.startsWith('doctor_unhealthy:sqlite_integrity')));

    const cliFail = spawnSync(process.execPath, [path.join(REPO_DIR, 'bin', 'collab-hub.mjs'), 'dogfood', '--url', 'http://127.0.0.1:1', '--dir', REPO_DIR, '--no-record'], { encoding: 'utf8' });
    assert.notEqual(cliFail.status, 0);
    assert.equal(JSON.parse(cliFail.stdout).ok, false);
  } finally {
    if (fakeDoctorSrv) await new Promise((resolve) => fakeDoctorSrv.close(resolve));
    if (srv) await srv.shutdown();
    if (db2) db2.close();
    if (dbRo) dbRo.close();
    db.close();
    tmp.cleanup();
  }
});
