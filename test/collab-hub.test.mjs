import { STUDIO_ASSETS } from '../src/studio-assets.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { APP_VERSION, assertValidGitRef, assertValidTaskId, resolveProjectDir, toWslPath } from '../src/config.mjs';
import {
  clearMemberCooldown, getMemberStatuses, isProcessAlive, openHubDb, openHubDbReadOnly, parseTaskRow,
  pruneRetentionTables, setMemberCooldown, touchPassiveDesktopHeartbeat, upsertMemberStatus,
} from '../src/db.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from '../src/artifacts.mjs';
import { deleteBudgetPolicy, evaluateBudget, setBudgetPolicy } from '../src/budget.mjs';
import { createConsensusRound, recordConsensusVote, synthesizeConsensus } from '../src/consensus.mjs';
import { buildHandoffPack } from '../src/handoff-pack.mjs';
import { saveTrigger, listTriggers, runTriggerNow } from '../src/triggers.mjs';
import {
  appendRoomLog, claimRoomPath, createCollabRoom, getRoomStatus, promoteInboxFile,
  reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim,
} from '../src/workspace-room.mjs';
import { I18N } from '../public/i18n.js';
import { createDashboardServer } from '../src/dashboard.mjs';
import { discoverLocalAgents } from '../src/discovery.mjs';
import { createHotBackup, listWorkspaceProjects, runSystemDoctor } from '../src/doctor.mjs';
import {
  callBatonTool, cancelTask, canonicalGoJson, dispatchBackgroundTask, getTaskLogs,
  pollBackgroundTask, pollBatchTasks, reconcileTask, recordNativeHandoff, sweepOrphanTasks, uuidv5Url,
} from '../src/executors.mjs';
import { hubBus } from '../src/event-bus.mjs';
import { createSseParser, parseSseEvents } from '../src/mail-mcp-proxy.mjs';
import { mailNameForMember } from '../src/mail-sync.mjs';
import { searchMemoryNotes, writeMemoryNote } from '../src/memory.mjs';
import { COCKPIT_RESOURCE_URI, MCP_APP_MIME_TYPE, buildCockpitAppHtml, formatCyberHudCard } from '../src/mcp-app-ui.mjs';
import {
  assertSafeRemoteUrl, buildMcpHubSnapshot, callMcpServerTool, detectInlineSecret, findMcpTools,
  generateClientSnippet, importDiscoveredMcpServers, probeMcpServer,
  registerMcpServer, resolveSafePlaceholders, syncMcpToClient,
} from '../src/mcp-hub.mjs';
import { MCP_APP_RESOURCES, TOOLS, handleToolCall } from '../src/mcp-server.mjs';
import { collectHudSnapshot, detectColorSupport, renderStatusLine, sanitizeTerminalText } from '../src/hud.mjs';
import { TUI_TABS, collectTuiData, renderTuiFrame } from '../src/tui.mjs';
import {
  addWorktreeComment, dispatchWorktreeRework, enqueueMergeQueue, listMergeQueue,
  listWorktreeComments, processMergeQueue, removeMergeQueueItem, resolveWorktreeComment, validateMergeQueue,
} from '../src/merge-queue.mjs';
import { runPlaybook } from '../src/playbooks.mjs';
import { planDispatch, probeAllMembers } from '../src/prober.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from '../src/recipes.mjs';
import { listAgents, probeCustomAgent, registerAgent, removeAgent } from '../src/registry.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson } from '../src/self-improve.mjs';
import { buildSkillsRulesSnapshot, syncRuleAcrossTargets, syncSkillAcrossClients } from '../src/skills-hub.mjs';
import { computeAgentTelemetry } from '../src/telemetry.mjs';
import { convertDocToMd, getToolkitStatus, packRepoRepomix, runBeads, searchAstGrep } from '../src/toolkit.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from '../src/workflows.mjs';
import { createWorktree, mergeWorktree, reviewWorktree, verifyWorktree } from '../src/worktree.mjs';

function makeTempEnv() {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hub-test-'));
  const dir = (fs.realpathSync.native || fs.realpathSync)(rawDir);
  const ws = path.join(dir, 'workspace');
  const proj = path.join(ws, 'demo-proj');
  const mem = path.join(dir, 'memory');
  const wts = path.join(dir, 'worktrees');
  const payloads = path.join(dir, 'payloads');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(mem, { recursive: true });
  fs.mkdirSync(wts, { recursive: true });
  fs.mkdirSync(payloads, { recursive: true });
  const db = openHubDb(path.join(dir, 'hub.db'));
  return { dir, ws, proj, mem, wts, payloads, db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } };
}

function rawHttpRequest({ port, method = 'GET', pathName = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('C1: task_id path traversal and route injection are rejected everywhere', async () => {
  assert.throws(() => assertValidTaskId('x/../../../../Windows/Temp/p'), /Invalid task_id/);
  assert.throws(() => assertValidTaskId('../secret'), /Invalid task_id/);
  assert.throws(() => assertValidTaskId('a\\b'), /Invalid task_id/);
  const env = makeTempEnv();
  try {
    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'x/../../../evil', member: 'muse', role: 'reviewer', projectDir: env.proj, prompt: 'test',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], payloadDir: env.payloads }), /Invalid task_id/);
  } finally {
    env.cleanup();
  }
});

test('C2: Dashboard blocks DNS rebinding (421), cross-site POST/CSRF (403), invalid member (400), and >64KB body (413)', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, { host: '127.0.0.1', port: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    // 1. DNS rebinding Host mismatch -> 421
    const rebind = await rawHttpRequest({ port, pathName: '/api/overview', headers: { Host: 'attacker.example' } });
    assert.equal(rebind.status, 421);

    // 2. Simple-request CSRF POST without X-CollabHub-CSRF / JSON -> 403
    const csrf1 = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/cooldown/clear',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'text/plain' },
      body: '{"member":"claude"}',
    });
    assert.equal(csrf1.status, 403);

    // 3. Cross-origin POST with CSRF header -> 403
    const csrf2 = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/cooldown/clear',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example', 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: '{"member":"claude"}',
    });
    assert.equal(csrf2.status, 403);

    // 4. Legitimate local POST with invalid member -> 400
    const badMember = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/cooldown/clear',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: '{"member":"../../etc/passwd"}',
    });
    assert.equal(badMember.status, 400);

    // 5. Oversized POST body (>64KB) -> 413
    const huge = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/cooldown/clear',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ member: 'claude', pad: 'A'.repeat(70 * 1024) }),
    });
    assert.equal(huge.status, 413);

    // 6. Valid local GET + security headers
    const ok = await rawHttpRequest({ port, pathName: '/api/overview', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['x-frame-options'], 'DENY');
    assert.equal(ok.headers['cache-control'], 'no-store');
  } finally {
    server.close();
    env.cleanup();
  }
});

test('H1 + M1 + M4: Worktree path is dispatch-compatible, blocks base_ref injection, checks base branch on merge', async () => {
  assert.throws(() => assertValidGitRef('--output=/tmp/pwn'), /Unsafe or invalid git ref/);
  assert.throws(() => assertValidGitRef('main..evil'), /Unsafe or invalid git ref/);
  const env = makeTempEnv();
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: env.proj });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: env.proj });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: env.proj });
    fs.writeFileSync(path.join(env.proj, 'README.md'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: env.proj });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: env.proj });

    // Reject option-injection baseRef
    assert.throws(() => createWorktree(env.db, {
      repoDir: env.proj, taskId: 'wt-bad', member: 'codex', baseRef: '--output=/tmp/PWN', worktreeRoot: env.wts, workspaceRoot: env.ws,
    }), /Unsafe or invalid git ref/);

    const wt = createWorktree(env.db, {
      repoDir: env.proj, taskId: 'wt-1', member: 'dsh', worktreeRoot: env.wts, workspaceRoot: env.ws,
    });
    assert.equal(wt.branch_name, 'collab/dsh/wt-1');

    // H1 regression: dispatchBackgroundTask MUST accept worktree_path under worktreeRoot!
    const dispatched = await dispatchBackgroundTask(env.db, {
      taskId: 'dsh-in-wt-1',
      member: 'dsh',
      role: 'implementer',
      projectDir: env.proj,
      worktreePath: wt.worktree_path,
      branchName: wt.branch_name,
      prompt: 'Edit inside isolated worktree',
    }, {
      workspaceRoot: env.ws,
      extraRoots: [env.wts],
      callBaton: async () => ({ run_id: 'hrun-wt-1', session_id: 'sess-wt-1' }),
    });
    assert.equal(dispatched.state, 'running');
    assert.equal(dispatched.project_dir.toLowerCase(), fs.realpathSync(wt.worktree_path).toLowerCase());

    fs.writeFileSync(path.join(wt.worktree_path, 'feature.txt'), 'isolated work\n');
    execFileSync('git', ['add', '.'], { cwd: wt.worktree_path });
    execFileSync('git', ['commit', '-m', 'add feature'], { cwd: wt.worktree_path });

    const rev = reviewWorktree(env.db, { taskId: 'wt-1' });
    assert.equal(rev.commits.length, 1);
    assert.match(rev.diff_preview, /isolated work/);

    // Sneak an unreviewed commit after review -> merge MUST refuse until re-reviewed!
    fs.writeFileSync(path.join(wt.worktree_path, 'sneaky.txt'), 'unreviewed\n');
    execFileSync('git', ['add', '.'], { cwd: wt.worktree_path });
    execFileSync('git', ['commit', '-m', 'sneaky commit'], { cwd: wt.worktree_path });
    assert.throws(() => mergeWorktree(env.db, { taskId: 'wt-1', confirmed: true }), /HEAD changed after review/i);

    // Re-review updates reviewed_head_sha cleanly
    const rev2 = reviewWorktree(env.db, { taskId: 'wt-1' });
    assert.equal(rev2.commits.length, 2);

    // Switch main repo to another branch -> merge MUST refuse!
    execFileSync('git', ['checkout', '-b', 'other-branch'], { cwd: env.proj });
    assert.throws(() => mergeWorktree(env.db, { taskId: 'wt-1', confirmed: true }), /expected base_ref "main"/i);
    execFileSync('git', ['checkout', 'main'], { cwd: env.proj });

    assert.throws(() => mergeWorktree(env.db, { taskId: 'wt-1', confirmed: false }), /confirmed=true/i);
    const merged = mergeWorktree(env.db, { taskId: 'wt-1', confirmed: true, cleanup: true });
    assert.equal(merged.merged, true);
    assert.equal(merged.cleaned, true);
    assert.ok(fs.existsSync(path.join(env.proj, 'feature.txt')));
  } finally {
    env.cleanup();
  }
});

test('H2: Crash self-healing for Muse (/mappings) & Claude (uuidv5), plus explicit DSH reconcile', async () => {
  const env = makeTempEnv();
  try {
    const now = new Date().toISOString();
    // Simulate crash right after Muse publish before DB saved external_id
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('muse-crash-1', ?, 'muse', 'reviewer', 'muse-tailnet', 't', 'p', 'dispatching', NULL, ?, ?)
    `).run(env.proj, now, now);

    const recoveredMuse = await pollBackgroundTask(env.db, 'muse-crash-1', { waitSec: 0 }, {
      runMuseOperator: async (method, route) => {
        if (method === 'GET' && route === '/mappings/muse-crash-1') {
          return { ok: true, http_status: 200, result: { task_id: 'muse-crash-1', request_id: 'muse-rec-99' } };
        }
        return {
          ok: true, http_status: 200,
          result: {
            task_id: 'muse-crash-1', request_id: 'muse-rec-99',
            upstream: { status: 'claimed', request: { id: 'muse-rec-99', from: 'workswarm', to: 'muse' } },
          },
        };
      },
    });
    assert.equal(recoveredMuse.external_id, 'muse-rec-99');
    assert.equal(recoveredMuse.state, 'running');

    // Simulate DSH crash with missing run_id -> poll marks uncertain -> reconcile attaches real run_id
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('dsh-crash-1', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', NULL, ?, ?)
    `).run(env.proj, now, now);
    const uncertainDsh = await pollBackgroundTask(env.db, 'dsh-crash-1', { waitSec: 0 });
    assert.equal(uncertainDsh.state, 'uncertain');
    assert.equal(uncertainDsh.error_code, 'DSH_RECONCILE_REQUIRED');

    const attached = reconcileTask(env.db, { taskId: 'dsh-crash-1', externalId: 'hrun-recovered-1', state: 'running', note: 'Recovered from dsh_list_sessions' });
    assert.equal(attached.external_id, 'hrun-recovered-1');
    assert.equal(attached.state, 'running');
  } finally {
    env.cleanup();
  }
});

test('H3 + Codex terminal regression guard: no cross-member handoff hijacking and slow poll cannot regress completed', async () => {
  const env = makeTempEnv();
  try {
    // Reject non-native member in recordNativeHandoff
    assert.throws(() => recordNativeHandoff(env.db, {
      taskId: 'forged-muse', member: 'muse', role: 'reviewer', projectDir: env.proj, state: 'completed', resultText: 'FAKE',
    }), /Invalid member/);

    // Seed a DSH task; claude native handoff MUST NOT hijack it
    const dshTask = await dispatchBackgroundTask(env.db, {
      taskId: 'dsh-race-1', member: 'dsh', role: 'tester', projectDir: env.proj, prompt: 'test',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], callBaton: async () => ({ run_id: 'hrun-r1', session_id: 's1' }) });
    assert.equal(dshTask.state, 'running');

    assert.throws(() => recordNativeHandoff(env.db, {
      taskId: 'dsh-race-1', member: 'claude', role: 'reviewer', state: 'completed', resultText: 'HIJACK',
    }), /cross-member\/cross-channel/i);

    // Concurrent slow poll vs fast completion: slow poll MUST NOT overwrite completed -> running!
    let resolveSlow;
    const slowPoll = pollBackgroundTask(env.db, 'dsh-race-1', { waitSec: 0 }, {
      callBaton: () => new Promise((r) => { resolveSlow = r; }),
    });
    const fastDone = await pollBackgroundTask(env.db, 'dsh-race-1', { waitSec: 0 }, {
      callBaton: async () => ({ state: 'completed', session_id: 's1', final_text: 'REAL-VERIFIED' }),
    });
    assert.equal(fastDone.state, 'completed');
    resolveSlow({ state: 'running', session_id: 's1' });
    await slowPoll;

    const afterRace = env.db.prepare('SELECT state, result_text FROM tasks WHERE task_id = ?').get('dsh-race-1');
    assert.equal(afterRace.state, 'completed');
    assert.equal(afterRace.result_text, 'REAL-VERIFIED');

    // Completed native task cannot be regressed to dispatched
    recordNativeHandoff(env.db, {
      taskId: 'nat-done-1', member: 'codex', role: 'implementer', projectDir: env.proj, state: 'completed', resultText: 'DONE',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.throws(() => recordNativeHandoff(env.db, {
      taskId: 'nat-done-1', member: 'codex', role: 'implementer', state: 'dispatched',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] }), /terminal state=completed/i);
  } finally {
    env.cleanup();
  }
});

test('H4 + Per-channel Claude 429 cooldown + diagnostic shape detection', async () => {
  const env = makeTempEnv();
  try {
    // Unknown members are NEVER recommended
    const emptyPlan = planDispatch(env.db, { role: 'researcher' });
    assert.equal(emptyPlan.recommended, null);

    // Stale Desktop snapshot (20m old) is downgraded to stale and excluded
    const oldTime = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    env.db.prepare(`UPDATE member_status SET channel='desktop-native', state='online', checked_at=? WHERE member='codex'`).run(oldTime);
    const codexStatus = getMemberStatuses(env.db, { desktopTtlMs: 5 * 60 * 1000 }).find((m) => m.member === 'codex');
    assert.equal(codexStatus.state, 'stale');
    assert.equal(codexStatus.is_stale, true);

    // Claude CLI hits real-shape diagnostic rate limit -> sets claude-cli cooldown
    const reqId = uuidv5Url('collab-hub-claude-cli:cl-diag-1');
    const now = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('cl-diag-1', ?, 'claude', 'reviewer', 'claude-cli', 't', 'p', 'running', ?, ?, ?)
    `).run(env.proj, reqId, now, now);

    const failed = await pollBackgroundTask(env.db, 'cl-diag-1', { waitSec: 0 }, {
      callClaudeWorker: async () => ({
        requestId: reqId, agent: 'claude', surface: 'background-cli',
        status: 'failed', sent: true, deliveryState: 'sent', sessionId: 'real-s',
        output: '', outputTruncated: false,
        diagnostic: { code: 'CLAUDE_CLI_RATE_LIMIT', reason: 'Resource has been exhausted', retrySafe: false },
      }),
    });
    assert.equal(failed.error_code, 'CLAUDE_UPSTREAM_429');

    // Now simulate user opening Claude Desktop -> Desktop MUST remain usable despite claude-cli cooldown!
    upsertMemberStatus(env.db, { member: 'claude', channel: 'desktop-native', state: 'online', detail: 'Active Desktop session' });
    const clAfter = getMemberStatuses(env.db).find((m) => m.member === 'claude');
    assert.equal(clAfter.state, 'online');
    assert.equal(clAfter.in_cooldown, false);
    assert.equal(clAfter.cli_in_cooldown, true);

    const desktopPlan = planDispatch(env.db, { role: 'reviewer', prefer: ['claude'] });
    assert.equal(desktopPlan.recommended.member, 'claude');
    assert.equal(desktopPlan.recommended.execution_mode, 'desktop_native_bridge');

    const bgPlan = planDispatch(env.db, { role: 'reviewer', prefer: ['claude'], requireBackgroundAuto: true });
    assert.equal(bgPlan.recommended, null);
    assert.ok(bgPlan.skipped.some((s) => s.member === 'claude' && s.reason.includes('cooldown')));

    clearMemberCooldown(env.db, 'claude');
  } finally {
    env.cleanup();
  }
});

test('H5: callBatonTool rejects cleanly on spawn ENOENT without crashing process', async () => {
  await assert.rejects(() => callBatonTool('dsh_status', {}, {
    nodeExe: 'C:\\definitely-nonexistent-node-binary-99999.exe',
    launcher: 'D:\\nonexistent.cjs',
    timeoutMs: 2000,
  }), /Baton spawn error/i);
});

test('Muse outer identity verification, monotonic generation, ACK-only rejection, and payload cleanup', async () => {
  assert.equal(canonicalGoJson({ b: '<&>', a: 1 }), '{"a":1,"b":"\\u003c\\u0026\\u003e"}');
  const env = makeTempEnv();
  try {
    const task = await dispatchBackgroundTask(env.db, {
      taskId: 'muse-strict-1', member: 'muse', role: 'reviewer', projectDir: env.proj, prompt: 'Review',
    }, {
      workspaceRoot: env.ws, extraRoots: [env.wts], payloadDir: env.payloads,
      runMuseOperator: async (method, route) => {
        if (method === 'GET' && route === '/mappings/muse-strict-1') return { ok: false, http_status: 404, result: { error: 'mapping_not_found', task_id: 'muse-strict-1' } };
        return { ok: true, http_status: 201, result: { request_id: 'mreq-1', state: 'queued' } };
      },
    });
    assert.equal(task.external_id, 'mreq-1');
    // Plaintext payload file was cleaned up immediately after publish!
    assert.equal(fs.existsSync(path.join(env.payloads, 'muse-muse-strict-1.json')), false);

    // Mismatched outer request_id -> uncertain!
    const badOuter = await pollBackgroundTask(env.db, 'muse-strict-1', { waitSec: 0 }, {
      runMuseOperator: async () => ({
        ok: true, http_status: 200,
        result: { task_id: 'OTHER', request_id: 'WRONG', upstream: { status: 'answered' } },
      }),
    });
    assert.equal(badOuter.state, 'uncertain');
    assert.equal(badOuter.error_code, 'MUSE_IDENTITY_MISMATCH');

    // Valid completed reply clears error_code and records generation
    const okDone = await pollBackgroundTask(env.db, 'muse-strict-1', { waitSec: 0 }, {
      runMuseOperator: async () => ({
        ok: true, http_status: 200,
        result: {
          task_id: 'muse-strict-1', request_id: 'mreq-1',
          upstream: {
            status: 'answered',
            request: { id: 'mreq-1', from: 'workswarm', to: 'muse' },
            reply: {
              request_id: 'mreq-1', from: 'muse', generation: 1, status: 'answered', kept_open: false,
              body: JSON.stringify({ task_id: 'muse-strict-1', actor_id: 'muse', role: 'reviewer', status: 'completed', result: 'VERIFIED-CRITIQUE', evidence: ['e1'], blockers: [] }),
            },
          },
        },
      }),
    });
    assert.equal(okDone.state, 'completed');
    assert.equal(okDone.error_code, null);
    assert.equal(okDone.reply_generation, 1);
  } finally {
    env.cleanup();
  }
});

test('M6 + M8 + Batch poll: atomic Chinese memory, multi-line SSE framing, and 57 MCP tools', async () => {
  assert.equal(TOOLS.length, 57);
  const sse = parseSseEvents('event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":1}\n\ndata: {"id":2}\n\n');
  assert.equal(sse.length, 2);
  assert.deepEqual(JSON.parse(sse[0]), { jsonrpc: '2.0', id: 1 });

  const env = makeTempEnv();
  try {
    writeMemoryNote(env.db, {
      project: 'money-ops',
      title: '闲鱼客服防混售架构决策',
      tags: ['闲鱼', '429冷却'],
      content: '采用 Worktree 隔离和按通道冷却，避免多 Agent 并发冲突。',
      memoryDir: env.mem,
    });
    const cnHits = searchMemoryNotes(env.db, { query: '防混售', project: 'money-ops' });
    assert.equal(cnHits.length, 1);

    await dispatchBackgroundTask(env.db, {
      taskId: 'b-dsh-1', batchId: 'batch-alpha', member: 'dsh', role: 'tester', projectDir: env.proj, prompt: 't1',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], callBaton: async () => ({ run_id: 'hrun-b1', session_id: 's1' }) });

    const batchRes = await pollBatchTasks(env.db, { batchId: 'batch-alpha', waitSec: 0 }, {
      callBaton: async () => ({ state: 'completed', session_id: 's1', final_text: 'BATCH-OK' }),
    });
    assert.equal(batchRes.total, 1);
    assert.equal(batchRes.all_terminal, true);
    assert.equal(batchRes.counts.completed, 1);

    const statusRes = await handleToolCall(env.db, 'collab_cooldown', { action: 'status' });
    assert.equal(statusRes.members.length, 5);
  } finally {
    env.cleanup();
  }
});

test('resolveProjectDir rejects workspace root for DSH and maps WSL paths', () => {
  const env = makeTempEnv();
  try {
    assert.throws(() => resolveProjectDir(env.ws, { requireSubdir: true, workspaceRoot: env.ws, extraRoots: [env.wts] }), /subdirectory/i);
    const ok = resolveProjectDir(env.proj, { requireSubdir: true, workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(ok.windows.toLowerCase(), fs.realpathSync(env.proj).toLowerCase());
    assert.equal(toWslPath('D:\\workspace\\collab-hub'), '/mnt/d/workspace/collab-hub');
  } finally {
    env.cleanup();
  }
});

test('v3: Muse relay_note surfaces stalled state, DSH 3x harness_down surfaces stalled, and incremental SSE works', async () => {
  const streamed = [];
  const p = createSseParser((ev) => streamed.push(ev));
  p.push('data: {"a":');
  p.push('1}\n\ndata: {"b":2}\n');
  p.push('\n');
  p.end();
  assert.deepEqual(streamed.map((s) => JSON.parse(s)), [{ a: 1 }, { b: 2 }]);

  const env = makeTempEnv();
  try {
    const now = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('muse-stalled-1', ?, 'muse', 'reviewer', 'muse-tailnet', 't', 'p', 'running', 'mreq-st-1', ?, ?)
    `).run(env.proj, now, now);

    const stMuse = await pollBackgroundTask(env.db, 'muse-stalled-1', { waitSec: 0 }, {
      runMuseOperator: async () => ({
        ok: true, http_status: 200,
        result: {
          task_id: 'muse-stalled-1', request_id: 'mreq-st-1',
          upstream: {
            status: 'delivered',
            request: { id: 'mreq-st-1', from: 'workswarm', to: 'muse' },
            relay_note: { note: 'muse claimed this 30m ago and lease expired; requeued', by: 'relay' },
          },
        },
      }),
    });
    assert.equal(stMuse.state, 'stalled');
    assert.equal(stMuse.error_code, 'MUSE_LEASE_EXPIRED_REQUEUED');

    // DSH 3 consecutive harness_down -> stalled
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('dsh-down-1', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'running', 'hrun-d1', ?, ?)
    `).run(env.proj, now, now);
    const downBaton = async () => ({ harness_down: true, state: 'running' });
    assert.equal((await pollBackgroundTask(env.db, 'dsh-down-1', { waitSec: 0 }, { callBaton: downBaton })).state, 'running');
    assert.equal((await pollBackgroundTask(env.db, 'dsh-down-1', { waitSec: 0 }, { callBaton: downBaton })).state, 'running');
    const third = await pollBackgroundTask(env.db, 'dsh-down-1', { waitSec: 0 }, { callBaton: downBaton });
    assert.equal(third.state, 'stalled');
    assert.equal(third.error_code, 'DSH_HARNESS_DOWN');
  } finally {
    env.cleanup();
  }
});

test('v3: depends_on DAG gate, auto_inject_context, reservePaths conflict check, and dashboard reconcile', async () => {
  const env = makeTempEnv();
  try {
    // Seed an incomplete upstream task
    await dispatchBackgroundTask(env.db, {
      taskId: 'up-1', batchId: 'b-dag', member: 'dsh', role: 'researcher', projectDir: env.proj, title: 'Step 1', prompt: 'Gather facts',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], callBaton: async () => ({ run_id: 'hrun-up1', session_id: 's1' }) });

    // Downstream blocked until up-1 completes
    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'down-1', batchId: 'b-dag', dependsOn: ['up-1'], member: 'dsh', role: 'synthesizer', projectDir: env.proj, prompt: 'Synthesize',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], callBaton: async () => ({ run_id: 'hrun-d2', session_id: 's2' }) }), /Dependency gate blocked/i);

    // Complete up-1
    await pollBackgroundTask(env.db, 'up-1', { waitSec: 0 }, {
      callBaton: async () => ({ state: 'completed', session_id: 's1', final_text: 'UPSTREAM-FACT-42' }),
    });

    // Lease conflict check blocks dispatch unless allowLeaseConflict=true
    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'down-conflict', batchId: 'b-dag', dependsOn: ['up-1'], reservePaths: ['src/app.mjs'], member: 'dsh', role: 'implementer', projectDir: env.proj, prompt: 'Edit',
    }, {
      workspaceRoot: env.ws, extraRoots: [env.wts],
      reserveMailPaths: async () => ({ synced: true, has_conflicts: true, conflicts: [{ path: 'src/app.mjs', holder: 'CollabCodex' }] }),
      callBaton: async () => ({ run_id: 'hrun-never', session_id: 's' }),
    }), /File reservation conflict/i);

    // Dispatch down-1 with autoInjectContext=true -> receives UPSTREAM-FACT-42 in prompt!
    let sentMessage = '';
    const down = await dispatchBackgroundTask(env.db, {
      taskId: 'down-1', batchId: 'b-dag', dependsOn: ['up-1'], autoInjectContext: true, member: 'dsh', role: 'synthesizer', projectDir: env.proj, prompt: 'Final summary',
    }, {
      workspaceRoot: env.ws, extraRoots: [env.wts],
      callBaton: async (_tool, args) => { sentMessage = args.message; return { run_id: 'hrun-down1', session_id: 's2' }; },
    });
    assert.equal(down.state, 'running');
    assert.match(sentMessage, /UPSTREAM-FACT-42/);
    assert.deepEqual(down.depends_on, ['up-1']);

    // Test dashboard v3 batches + POST /api/tasks/reconcile
    const server = createDashboardServer(env.db, { host: '127.0.0.1', port: 0 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      const recRes = await rawHttpRequest({
        port, method: 'POST', pathName: '/api/tasks/reconcile',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
        body: JSON.stringify({ task_id: 'down-1', state: 'rerouted', note: 'Moved to Codex' }),
      });
      assert.equal(recRes.status, 200);
      assert.equal(JSON.parse(recRes.body).task.state, 'rerouted');

      const ov = JSON.parse((await rawHttpRequest({ port, pathName: '/api/overview', headers: { Host: `127.0.0.1:${port}` } })).body);
      const b = ov.batches.find((x) => x.batch_id === 'b-dag');
      assert.equal(b.total, 2);
      assert.equal(b.all_terminal, true);
      assert.equal(b.all_succeeded, false);
    } finally {
      server.close();
    }
  } finally {
    env.cleanup();
  }
});

test('v4: Dynamic Agent Registry security + real generic-cli & openai-http drivers (with 429 cooldown)', async () => {
  const env = makeTempEnv();
  // Local mock OpenAI-compatible HTTP server
  let return429 = false;
  const mockLlm = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-coder' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      if (return429) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
        return;
      }
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-mock-1',
        model: parsed.model,
        choices: [{ message: { content: `MOCK-HTTP-OK:${parsed.messages.at(-1).content}` } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const llmPort = mockLlm.address().port;

  try {
    // 1. Security rejections: plaintext api_key, shell metachars, hijacking built-in drivers
    assert.throws(() => registerAgent(env.db, {
      agentId: 'bad-http', name: 'Bad', driver: 'openai-http',
      config: { base_url: 'http://127.0.0.1:11434/v1', model: 'm', api_key: 'sk-secret-plaintext' },
    }), /never store plaintext api_key/i);

    assert.throws(() => registerAgent(env.db, {
      agentId: 'bad-cli', name: 'Bad', driver: 'generic-cli',
      config: { command: 'node; calc.exe' },
    }), /without shell metacharacters/i);

    assert.throws(() => registerAgent(env.db, {
      agentId: 'fake-dsh', name: 'Fake', driver: 'dsh-baton',
    }), /Custom agents must use/i);

    assert.throws(() => registerAgent(env.db, {
      agentId: 'dsh', name: 'Hijack', driver: 'generic-cli', config: { command: 'node' },
    }), /Cannot change driver of built-in/i);

    // 2. Register & run a real generic-cli agent (node reading prompt from arg)
    const cliAgent = registerAgent(env.db, {
      agentId: 'local-echo-cli',
      name: 'Local Echo CLI',
      driver: 'generic-cli',
      roles: ['reviewer', 'researcher'],
      config: {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("CLI-OK:" + process.argv[1])', '{{prompt}}'],
        prompt_mode: 'arg',
        timeout_s: 20,
      },
    });
    assert.equal(cliAgent.driver, 'generic-cli');
    assert.ok(listAgents(env.db).some((a) => a.id === 'local-echo-cli'));

    const cliTask = await dispatchBackgroundTask(env.db, {
      taskId: 'v4-cli-1', member: 'local-echo-cli', role: 'reviewer', projectDir: env.proj, prompt: 'hello-v4',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(cliTask.state, 'completed');
    assert.equal(cliTask.result_text, 'CLI-OK:hello-v4');

    // 3. Register & run a real openai-http agent against mock server
    registerAgent(env.db, {
      agentId: 'ollama-mock',
      name: 'Mock Ollama',
      driver: 'openai-http',
      roles: ['reviewer', 'synthesizer'],
      config: { base_url: `http://127.0.0.1:${llmPort}/v1`, model: 'mock-coder' },
    });
    const httpTask = await dispatchBackgroundTask(env.db, {
      taskId: 'v4-http-1', member: 'ollama-mock', role: 'reviewer', projectDir: env.proj, prompt: 'review-this',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(httpTask.state, 'completed');
    assert.equal(httpTask.result_text, 'MOCK-HTTP-OK:review-this');

    // 4. Trigger HTTP 429 on openai-http -> enters per-channel cooldown & blocks immediate re-dispatch
    return429 = true;
    const rateLimited = await dispatchBackgroundTask(env.db, {
      taskId: 'v4-http-429', member: 'ollama-mock', role: 'reviewer', projectDir: env.proj, prompt: 'hit-limit',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(rateLimited.state, 'failed');
    assert.equal(rateLimited.error_code, 'HTTP_AGENT_429');

    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'v4-http-blocked', member: 'ollama-mock', role: 'reviewer', projectDir: env.proj, prompt: 'should-block',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] }), /429 cooldown/i);

    // 5. Remove custom agent vs disable built-in agent
    const rmCustom = removeAgent(env.db, 'local-echo-cli');
    assert.equal(rmCustom.removed, true);
    assert.equal(listAgents(env.db).some((a) => a.id === 'local-echo-cli'), false);

    const rmBuiltin = removeAgent(env.db, 'muse');
    assert.equal(rmBuiltin.removed, false);
    assert.equal(rmBuiltin.disabled, true);
  } finally {
    mockLlm.close();
    env.cleanup();
  }
});

test('v4: Reused GitHub toolkit wrappers (ast-grep, repomix, markitdown, beads) + path jails + playbooks', async () => {
  const env = makeTempEnv();
  try {
    const tk = getToolkitStatus();
    fs.writeFileSync(path.join(env.proj, 'sample.js'), 'export function greetAgent(name) { return "hi " + name; }\n');
    fs.writeFileSync(path.join(env.proj, 'spec.html'), '<h1>CollabHub Spec</h1><p>Practical multi-agent ops.</p>\n');
    const outsideFile = path.resolve(env.dir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'secret\n');

    if (tk.ast_grep.installed) {
      const astRes = await searchAstGrep({
        projectDir: env.proj, pattern: 'export function $NAME($$$) { $$$ }', lang: 'js',
        workspaceRoot: env.ws, extraRoots: [env.wts],
      });
      assert.equal(astRes.ok, true);
      assert.equal(astRes.total_matches, 1);
      assert.match(astRes.matches[0].text, /greetAgent/);

      await assert.rejects(() => searchAstGrep({
        projectDir: path.join(env.ws, '..'), pattern: 'foo', workspaceRoot: env.ws, extraRoots: [env.wts],
      }), /inside allowed roots/i);
    }

    if (tk.repomix.installed) {
      const packRes = await packRepoRepomix({
        projectDir: env.proj, include: 'sample.js', compress: false,
        workspaceRoot: env.ws, extraRoots: [env.wts],
      });
      assert.equal(packRes.ok, true);
      assert.match(packRes.content, /greetAgent/);
    }

    if (tk.markitdown.installed) {
      const mdRes = await convertDocToMd({
        filePath: path.join(env.proj, 'spec.html'), workspaceRoot: env.ws, extraRoots: [env.wts],
      });
      assert.equal(mdRes.ok, true);
      assert.match(mdRes.markdown, /CollabHub Spec/);

      await assert.rejects(() => convertDocToMd({
        filePath: outsideFile, workspaceRoot: env.ws, extraRoots: [env.wts],
      }), /inside allowed roots/i);
    }

    if (tk.beads.installed) {
      await assert.rejects(() => runBeads({
        projectDir: env.proj, action: 'exec-shell', workspaceRoot: env.ws, extraRoots: [env.wts],
      }), /Invalid beads action/i);
    }

    // Playbooks work both with real installed tools or injected mock packers (portable across CI!)
    const mockDeps = {
      workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem,
      ...(tk.repomix.installed ? {} : { packRepoRepomix: async () => ({ ok: true, approx_tokens: 42, content: 'export function greetAgent() {}' }) }),
      ...(tk.markitdown.installed ? {} : { convertDocToMd: async () => ({ ok: true, file_path: 'spec.html', markdown: '# CollabHub Spec' }) }),
      ...(tk.ast_grep.installed ? {} : { searchAstGrep: async () => ({ ok: true, total_matches: 1, matches: [{ file: 'sample.js', line: 1, text: 'greetAgent' }] }) }),
    };
    const rp = await runPlaybook(env.db, {
      playbook: 'research-and-pack',
      projectDir: env.proj,
      goal: 'Pack sample project',
      docPath: path.join(env.proj, 'spec.html'),
      include: 'sample.js',
    }, mockDeps);
    assert.equal(rp.playbook, 'research-and-pack');
    assert.ok(rp.memory_note.slug.startsWith('research-pb_'));

    registerAgent(env.db, {
      agentId: 'squad-reviewer',
      name: 'Squad Reviewer',
      driver: 'generic-cli',
      roles: ['reviewer'],
      config: { command: process.execPath, args: ['-e', 'console.log("SQUAD-REVIEW-OK")'], timeout_s: 20 },
    });
    const squad = await runPlaybook(env.db, {
      playbook: 'code-review-squad',
      projectDir: env.proj,
      goal: 'Check sample.js',
      members: ['squad-reviewer'],
      include: 'sample.js',
      astPattern: 'export function $NAME($$$) { $$$ }',
      astLang: 'js',
    }, mockDeps);
    assert.equal(squad.dispatched_count, 1);
    assert.equal(squad.dispatched[0].state, 'completed');
  } finally {
    env.cleanup();
  }
});

test('v4: Dashboard /api/agents/register, /api/tasks/dispatch, /api/health v4, and CSRF protection on new endpoints', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    const health = JSON.parse((await rawHttpRequest({ port, pathName: '/api/health', headers: { Host: `127.0.0.1:${port}` } })).body);
    assert.equal(health.version, APP_VERSION);
    assert.equal(typeof health.toolkit.ast_grep.installed, 'boolean');

    // CSRF block on new register route
    const csrfReg = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/agents/register',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'x', name: 'X', driver: 'desktop-native' }),
    });
    assert.equal(csrfReg.status, 403);

    // Plaintext api_key returns 400 cleanly
    const badKey = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/agents/register', headers: hdrs,
      body: JSON.stringify({ agent_id: 'bad', name: 'Bad', driver: 'openai-http', config: { base_url: 'http://127.0.0.1:11434/v1', model: 'q', api_key: 'secret' } }),
    });
    assert.equal(badKey.status, 400);

    // Valid register + dispatch via UI API + remove
    const reg = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/agents/register', headers: hdrs,
      body: JSON.stringify({
        agent_id: 'ui-cli',
        name: 'UI CLI Agent',
        driver: 'generic-cli',
        roles: ['researcher'],
        config: { command: process.execPath, args: ['-e', 'console.log("UI-DISPATCH-OK")'], timeout_s: 20 },
      }),
    });
    assert.equal(reg.status, 200);

    const disp = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/dispatch', headers: hdrs,
      body: JSON.stringify({ member: 'ui-cli', role: 'researcher', project_dir: env.proj, title: 'UI Test', prompt: 'hi' }),
    });
    assert.equal(disp.status, 200);
    assert.equal(JSON.parse(disp.body).task.result_text, 'UI-DISPATCH-OK');

    const rm = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/agents/remove', headers: hdrs,
      body: JSON.stringify({ agent_id: 'ui-cli' }),
    });
    assert.equal(rm.status, 200);
    assert.equal(JSON.parse(rm.body).removed, true);

    // Verify new v4.1 cockpit routes: POST /api/memory/write, GET /api/memory/note, POST /api/tasks/poll, POST /api/playbooks/run
    const mw = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/memory/write', headers: hdrs,
      body: JSON.stringify({ project: 'demo', title: 'Cockpit Note', content: 'Full note body here', tags: ['ops'] }),
    });
    assert.equal(mw.status, 200);
    const savedNote = JSON.parse(mw.body).note;
    const mn = await rawHttpRequest({
      port, pathName: `/api/memory/note?project=${encodeURIComponent(savedNote.project)}&slug=${encodeURIComponent(savedNote.slug)}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(mn.status, 200);
    assert.equal(JSON.parse(mn.body).note.content, 'Full note body here');

    // Verify custom mail names don't collide + custom desktop-native agent accepts probeAllMembers desktopObservations & recordNativeHandoff
    assert.notEqual(mailNameForMember('ollama-qwen'), mailNameForMember('gemini-cli'));
    registerAgent(env.db, { agentId: 'cursor-ide', name: 'Cursor', driver: 'desktop-native', roles: ['implementer'] });
    const listed = await handleToolCall(env.db, 'collab_agent_list', {});
    assert.ok(listed.agents.some((a) => a.id === 'cursor-ide'));
    const handoff = recordNativeHandoff(env.db, {
      taskId: 'cur-1', member: 'cursor-ide', role: 'implementer', projectDir: env.proj, state: 'completed', resultText: 'CURSOR-DONE',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(handoff.state, 'completed');
  } finally {
    server.close();
    env.cleanup();
  }
});

test('v5: Local Agent Auto-Discovery never leaks secret env values and suggests clean registrations', async () => {
  const env = makeTempEnv();
  try {
    const found = await discoverLocalAgents(env.db, {
      probeLocalEndpoint: async (ep) => ep.id_prefix === 'ollama'
        ? { ...ep, reachable: true, models: ['qwen2.5-coder:14b'] }
        : { ...ep, reachable: false, models: [] },
      locateBinary: async (bin) => bin === 'gemini.exe' ? { path: 'D:\\tools\\gemini.exe', is_shim: false } : null,
      env: { DEEPSEEK_API_KEY: 'sk-SUPER-SECRET-NEVER-LEAK' },
    });
    const rawJson = JSON.stringify(found);
    assert.equal(rawJson.includes('sk-SUPER-SECRET-NEVER-LEAK'), false);
    assert.equal(found.local_models.length, 1);
    assert.equal(found.local_models[0].suggested_registration.agent_id, 'ollama-qwen2-5-coder-14b');
    assert.ok(found.cli_agents.some((c) => c.id === 'gemini-cli' && c.found === true));
    assert.ok(found.cloud_env_ready.some((p) => p.id === 'deepseek-r1' && p.env_present === true));
  } finally {
    env.cleanup();
  }
});

test('v5: Autonomous multi-stage DAG workflow, cycle rejection, upstream context injection & Markdown report', async () => {
  const env = makeTempEnv();
  try {
    registerAgent(env.db, {
      agentId: 'dag-a', name: 'DAG A', driver: 'generic-cli', roles: ['planner', 'synthesizer'],
      config: { command: process.execPath, args: ['-e', 'process.stdout.write("OUT-A:" + process.argv[1].slice(0, 120))', '{{prompt}}'], timeout_s: 20 },
    });
    registerAgent(env.db, {
      agentId: 'dag-b', name: 'DAG B', driver: 'generic-cli', roles: ['reviewer'],
      config: { command: process.execPath, args: ['-e', 'process.stdout.write("OUT-B:" + process.argv[1].slice(0, 120))', '{{prompt}}'], timeout_s: 20 },
    });

    // Reject cyclic DAG
    await assert.rejects(() => runDagWorkflow(env.db, {
      name: 'cyclic', projectDir: env.proj,
      steps: [
        { id: 's1', member: 'dag-a', prompt: 'p1', depends_on: ['s2'] },
        { id: 's2', member: 'dag-b', prompt: 'p2', depends_on: ['s1'] },
      ],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem }), /dependency cycle/i);

    // Real 3-step fan-out -> synthesizer DAG (s1 + s2 in parallel -> s3 receives both outputs!)
    const wf = await runDagWorkflow(env.db, {
      name: 'two-wave-test',
      batchId: 'wf-v5-demo',
      projectDir: env.proj,
      steps: [
        { id: 'plan', member: 'dag-a', role: 'planner', prompt: 'PROPOSAL-ALPHA' },
        { id: 'critique', member: 'dag-b', role: 'reviewer', prompt: 'REDTEAM-BETA' },
        { id: 'synth', member: 'dag-a', role: 'synthesizer', depends_on: ['plan', 'critique'], prompt: 'FINAL-VERDICT' },
      ],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });

    assert.equal(wf.all_completed, true);
    assert.equal(wf.dispatched_count, 3);
    assert.ok(wf.memory_note && wf.memory_note.slug === 'workflow-wf-v5-demo');

    const synthRow = env.db.prepare('SELECT prompt FROM tasks WHERE task_id = ?').get('wf-v5-demo_synth');
    assert.match(synthRow.prompt, /OUT-A:PROPOSAL-ALPHA/);
    assert.match(synthRow.prompt, /OUT-B:REDTEAM-BETA/);

    const rep = buildBatchMarkdownReport(env.db, 'wf-v5-demo');
    assert.equal(rep.task_count, 3);
    assert.match(rep.markdown, /# CollabHub Batch Report/);
    assert.match(rep.markdown, /OUT-B:REDTEAM-BETA/);
  } finally {
    env.cleanup();
  }
});

test('v5: adversarial-debate & multi-agent-build playbooks + v5 dashboard toolkit & batch report APIs', async () => {
  const env = makeTempEnv();
  execFileSync('git', ['init', '-b', 'main'], { cwd: env.proj });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: env.proj });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: env.proj });
  fs.writeFileSync(path.join(env.proj, 'app.js'), 'export function runCheck() { return 42; }\n');
  execFileSync('git', ['add', '.'], { cwd: env.proj });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: env.proj });

  registerAgent(env.db, {
    agentId: 'deb-1', name: 'Debater 1', driver: 'generic-cli', roles: ['planner', 'reviewer', 'synthesizer', 'implementer'],
    config: { command: process.execPath, args: ['-e', 'console.log("DEB1-OK")'], timeout_s: 20 },
  });
  registerAgent(env.db, {
    agentId: 'deb-2', name: 'Debater 2', driver: 'generic-cli', roles: ['reviewer'],
    config: { command: process.execPath, args: ['-e', 'console.log("DEB2-REDTEAM")'], timeout_s: 20 },
  });

  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: {
      workspaceRoot: env.ws, extraRoots: [env.wts], worktreeRoot: env.wts, memoryDir: env.mem,
      reserveMailPaths: async () => ({ synced: false, reason: 'mock' }),
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    // 1. adversarial-debate playbook
    const deb = await runPlaybook(env.db, {
      playbook: 'adversarial-debate', projectDir: env.proj, goal: 'Pick DB engine', members: ['deb-1', 'deb-2'],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });
    assert.equal(deb.all_completed, true);
    assert.equal(deb.dispatched_count, 3);

    // 2. multi-agent-build playbook creates isolated worktree + runs implementer inside it
    const bld = await runPlaybook(env.db, {
      playbook: 'multi-agent-build', projectDir: env.proj, goal: 'Add check', members: ['deb-1'],
    }, {
      workspaceRoot: env.ws, extraRoots: [env.wts], worktreeRoot: env.wts,
      reserveMailPaths: async () => ({ synced: false, reason: 'mock' }),
    });
    assert.equal(bld.task.state, 'completed');
    assert.ok(fs.existsSync(bld.worktree.worktree_path));

    // 3. Dashboard v5 endpoints: /api/toolkit/ast (when installed), /api/batches/:id/report, /api/worktrees/review, /api/overview metrics
    if (getToolkitStatus().ast_grep.installed) {
      const astApi = await rawHttpRequest({
        port, method: 'POST', pathName: '/api/toolkit/ast', headers: hdrs,
        body: JSON.stringify({ project_dir: env.proj, pattern: 'export function $NAME($$$) { $$$ }', lang: 'js' }),
      });
      assert.equal(astApi.status, 200);
      assert.equal(JSON.parse(astApi.body).total_matches, 1);
    }

    const repApi = await rawHttpRequest({
      port, pathName: `/api/batches/${encodeURIComponent(deb.batch_id)}/report`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(repApi.status, 200);
    assert.match(JSON.parse(repApi.body).markdown, /DEB2-REDTEAM/);

    const wtRevApi = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/worktrees/review', headers: hdrs,
      body: JSON.stringify({ task_id: bld.worktree.task_id }),
    });
    assert.equal(wtRevApi.status, 200);
    assert.equal(JSON.parse(wtRevApi.body).exists, true);

    const ov = JSON.parse((await rawHttpRequest({ port, pathName: '/api/overview', headers: { Host: `127.0.0.1:${port}` } })).body);
    assert.ok(ov.metrics && ov.metrics.tasks_completed >= 4);
  } finally {
    server.close();
    env.cleanup();
  }
});

test('v6: Telemetry-aware smart routing + member="auto" + pre-dispatch autoFallback on cooldown', async () => {
  const env = makeTempEnv();
  try {
    registerAgent(env.db, {
      agentId: 'fast-good', name: 'Fast Good', driver: 'generic-cli', roles: ['reviewer'],
      config: { command: process.execPath, args: ['-e', 'console.log("FAST-GOOD-OK")'], timeout_s: 20 },
    });
    registerAgent(env.db, {
      agentId: 'cool-agent', name: 'Cooled Agent', driver: 'generic-cli', roles: ['reviewer'],
      config: { command: process.execPath, args: ['-e', 'console.log("SHOULD-FALLBACK")'], timeout_s: 20 },
    });
    upsertMemberStatus(env.db, { member: 'fast-good', channel: 'generic-cli', state: 'online', detail: 'ready' });
    setMemberCooldown(env.db, 'cool-agent', 600, 'Simulated 429', 'generic-cli');

    // 1. member="auto" picks fast-good and records routed_from="auto"
    const autoTask = await dispatchBackgroundTask(env.db, {
      taskId: 'v6-auto-1', member: 'auto', role: 'reviewer', projectDir: env.proj, prompt: 'review',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(autoTask.member, 'fast-good');
    assert.equal(autoTask.state, 'completed');
    assert.equal(autoTask.meta.routed_from, 'auto');

    // 2. autoFallback reroutes pre-dispatch away from cooled agent
    const fbTask = await dispatchBackgroundTask(env.db, {
      taskId: 'v6-fb-1', member: 'cool-agent', role: 'reviewer', projectDir: env.proj, prompt: 'review', autoFallback: true,
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(fbTask.member, 'fast-good');
    assert.equal(fbTask.state, 'completed');
    assert.match(fbTask.meta.routed_from, /cool-agent\(cooldown\)/);

    // 3. Telemetry reflects 2/2 completed (100% success rate, positive reliability_delta)
    const tele = computeAgentTelemetry(env.db, { days: 7 });
    assert.equal(tele.agents['fast-good'].completed, 2);
    assert.equal(tele.agents['fast-good'].success_rate, 1);
    assert.ok(tele.agents['fast-good'].reliability_delta > 0);
  } finally {
    env.cleanup();
  }
});

test('v6: Built-in & custom Prompt Recipes CRUD + built-in deletion guard', () => {
  const env = makeTempEnv();
  try {
    const initial = listRecipes(env.db);
    assert.ok(initial.length >= 6);
    assert.ok(initial.some((r) => r.recipe_id === 'security-redteam' && r.builtin));

    // Built-in recipes cannot be deleted
    assert.throws(() => deleteRecipe(env.db, 'security-redteam'), /Cannot delete built-in/i);

    // Custom recipe CRUD
    const saved = saveRecipe(env.db, { recipeId: 'my-custom', title: 'My Check', role: 'tester', tags: 'unit', prompt: 'Run checks' });
    assert.equal(saved.recipe_id, 'my-custom');
    assert.equal(saved.builtin, false);

    const del = deleteRecipe(env.db, 'my-custom');
    assert.equal(del.deleted, true);
  } finally {
    env.cleanup();
  }
});

test('v6: Hot SQLite backup (VACUUM INTO), workspace project lister, and 8-point Doctor', async () => {
  const env = makeTempEnv();
  const backupDir = path.join(env.dir, 'backups');
  try {
    const projects = listWorkspaceProjects(env.ws);
    assert.ok(projects.some((p) => p.name === 'demo-proj'));

    const bk = createHotBackup(env.db, { backupDir, keepLast: 3 });
    assert.equal(bk.ok, true);
    assert.ok(fs.existsSync(bk.backup_path));
    assert.ok(bk.size_bytes > 0);

    const doc = await runSystemDoctor(env.db, { dbPath: path.join(env.dir, 'hub.db'), worktreeDir: env.wts });
    assert.ok(doc.total_checks >= 8);
    assert.ok(doc.checks.some((c) => c.id === 'sqlite_integrity' && c.status === 'pass'));
  } finally {
    env.cleanup();
  }
});

test('v6: Dashboard SSE /api/events/stream push, /api/events, /api/workspaces, /api/recipes, /api/doctor & backup', async () => {
  const env = makeTempEnv();
  const backupDir = path.join(env.dir, 'backups');
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem, backupDir },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    const [wsRes, rcRes, evRes, bkRes] = await Promise.all([
      rawHttpRequest({ port, pathName: '/api/workspaces', headers: { Host: `127.0.0.1:${port}` } }),
      rawHttpRequest({ port, pathName: '/api/recipes', headers: { Host: `127.0.0.1:${port}` } }),
      rawHttpRequest({ port, pathName: '/api/events?limit=10', headers: { Host: `127.0.0.1:${port}` } }),
      rawHttpRequest({ port, method: 'POST', pathName: '/api/system/backup', headers: hdrs, body: '{}' }),
    ]);
    assert.equal(wsRes.status, 200);
    assert.ok(JSON.parse(wsRes.body).projects.some((p) => p.name === 'demo-proj'));
    assert.equal(rcRes.status, 200);
    assert.ok(JSON.parse(rcRes.body).recipes.length >= 6);
    assert.equal(evRes.status, 200);
    assert.equal(bkRes.status, 200);
    assert.equal(JSON.parse(bkRes.body).ok, true);

    // Verify live SSE stream receives initial connected frame + live event push
    const sseChunk = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/events/stream', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/);
        let buf = '';
        res.on('data', (c) => {
          buf += c.toString('utf8');
          if (buf.includes('connected') && buf.includes('recipe.saved')) {
            req.destroy();
            resolve(buf);
          } else if (buf.includes('connected') && !buf.includes('__triggered')) {
            buf += '__triggered';
            saveRecipe(env.db, { recipeId: 'sse-test', title: 'SSE Test', prompt: 'ping' });
          }
        });
      });
      req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
      req.end();
      setTimeout(() => { req.destroy(); reject(new Error('SSE test timed out')); }, 3000);
    });
    assert.match(sseChunk, /recipe\.saved/);
  } finally {
    server.close();
    env.cleanup();
  }
});

test('v1.0: .worktreeinclude safe env sync (blocks traversal) + closed-loop verifyWorktree test gate', async () => {
  const env = makeTempEnv();
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: env.proj });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: env.proj });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: env.proj });
    fs.writeFileSync(path.join(env.proj, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }));
    fs.writeFileSync(path.join(env.proj, 'sample.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1+1, 2));\n");
    fs.writeFileSync(path.join(env.proj, '.worktreeinclude'), '# local files\n.env.local\n../escape.txt\n.git/config\n');
    execFileSync('git', ['add', 'package.json', 'sample.test.mjs', '.worktreeinclude'], { cwd: env.proj });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: env.proj });
    // Untracked local file & outside file
    fs.writeFileSync(path.join(env.proj, '.env.local'), 'PORT=9999\n');
    fs.writeFileSync(path.join(env.ws, 'escape.txt'), 'NOPE\n');

    const wt = createWorktree(env.db, {
      repoDir: env.proj, taskId: 'wt-verify-1', member: 'dsh', worktreeRoot: env.wts, workspaceRoot: env.ws,
    });
    // .env.local synced; traversal & .git entries safely ignored!
    assert.deepEqual(wt.synced_files, ['.env.local']);
    assert.equal(fs.readFileSync(path.join(wt.worktree_path, '.env.local'), 'utf8').trim(), 'PORT=9999');

    // Run real closed-loop allowlisted node-test gate inside worktree
    const ver = await verifyWorktree(env.db, { taskId: 'wt-verify-1', preset: 'auto' });
    assert.equal(ver.passed, true);
    assert.equal(ver.status, 'passed');
    assert.equal(ver.preset, 'node-test');

    // Reject unknown preset (no arbitrary shell!)
    await assert.rejects(() => verifyWorktree(env.db, { taskId: 'wt-verify-1', preset: 'rm -rf /' }), /Unsupported verify preset/i);

    const dbRow = env.db.prepare('SELECT verify_status, verified_head_sha FROM worktrees WHERE task_id = ?').get('wt-verify-1');
    assert.equal(dbRow.verify_status, 'passed');
    assert.equal(dbRow.verified_head_sha, ver.head_sha);
  } finally {
    env.cleanup();
  }
});

test('v1.0: Real token usage telemetry aggregation + Kanban board HTML & /api/worktrees/verify', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const now = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, evidence_json, created_at, updated_at, completed_at)
      VALUES ('tok-1', ?, 'codex', 'reviewer', 'openai-http', 'Tok Test', 'p', 'completed', ?, ?, ?, ?)
    `).run(env.proj, JSON.stringify({ model: 'm', usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } }), now, now, now);

    const tele = computeAgentTelemetry(env.db, { days: 30 });
    assert.equal(tele.total_tokens, 1500);
    assert.equal(tele.agents.codex.prompt_tokens, 1200);
    assert.equal(tele.agents.codex.completion_tokens, 300);

    const v4Res = await rawHttpRequest({ port, pathName: '/', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(v4Res.status, 200);
    assert.match(v4Res.body, /v4-assets/);
    const html = (await rawHttpRequest({ port, pathName: '/?legacy=1', headers: { Host: `127.0.0.1:${port}` } })).body;
    assert.match(html, /tasksKanbanWrap/);
    assert.match(html, /btnViewKanban/);
    assert.match(html, /<title>CollabHub[^<]*<\/title>/);
    assert.match(html, /id="brandVersion" hidden/);
  } finally {
    server.close();
    env.cleanup();
  }
});

test('v1.1: static assets served from jailed public allowlist with strict CSP', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = `127.0.0.1:${port}`;
  try {
    // Every allowlisted asset: exact MIME, strict CSP (no script-src unsafe-inline).
    for (const [pathName, expectedType] of [['/assets/styles.css', 'text/css'], ['/assets/app.js', 'text/javascript'], ['/assets/demo-fleet.js', 'text/javascript']]) {
      const res = await rawHttpRequest({ port, pathName, headers: { Host: host } });
      assert.equal(res.status, 200, `${pathName} must be served`);
      assert.match(String(res.headers['content-type']), new RegExp(expectedType));
      const csp = String(res.headers['content-security-policy']);
      assert.ok(csp.includes("script-src 'self'"), `${pathName} CSP must lock script-src to 'self'`);
      assert.ok(csp.includes("base-uri 'none'") && csp.includes("frame-ancestors 'none'"));
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
      assert.ok(res.body.length > 0);
      if (pathName === '/assets/demo-fleet.js') assert.match(res.body, /export function buildDemoFleet/);

      const headRes = await rawHttpRequest({ port, method: 'HEAD', pathName, headers: { Host: host } });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.body, '');
    }

    // Jail: traversal (plain + encoded), null byte, and non-allowlisted names all 404.
    for (const bad of [
      '/assets/../package.json',
      '/assets/app.js%00.txt',
      '/assets/nope.css',
      '/assets/%2e%2e%2fpackage.json',
      '/assets/..%2fapp.js',
      '/assets/%00index.html',
    ]) {
      const res = await rawHttpRequest({ port, pathName: bad, headers: { Host: host } });
      assert.equal(res.status, 404, `${bad} must be 404, got ${res.status}`);
    }
  } finally {
    server.close();
    env.cleanup();
  }
});

test('v1.1: read-only demo overview is anonymized with zero personal paths', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    // Seed a real DB canary note to prove ?demo=1 NEVER reads or leaks real DB data (Codex P0 audit)
    writeMemoryNote(env.db, {
      project: 'canary-private',
      title: 'CANARY-REAL-DB-SECRET-999',
      content: 'MUST_NEVER_APPEAR_IN_DEMO_MODE',
      memoryDir: env.mem,
    });

    const res = await rawHttpRequest({ port, pathName: '/api/overview?demo=1', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(res.status, 200);
    const body = res.body;
    assert.equal(body.includes('CANARY-REAL-DB-SECRET-999'), false);
    assert.equal(body.includes('MUST_NEVER_APPEAR_IN_DEMO_MODE'), false);
    const demo = JSON.parse(body);

    assert.equal(demo.demo, true);
    assert.equal(demo.members.length, 4);
    assert.equal(demo.tasks.length, 6);

    // At least one task in every Kanban column.
    const states = new Set(demo.tasks.map((t) => t.state));
    const groups = {
      queued: ['created', 'dispatching', 'dispatched'],
      running: ['running'],
      attention: ['stalled', 'uncertain', 'needs_input'],
      done: ['completed', 'failed', 'rerouted'],
    };
    for (const [group, allowed] of Object.entries(groups)) {
      assert.ok([...states].some((s) => allowed.includes(s)), `no demo task in Kanban group ${group} (states: ${[...states].join(',')})`);
    }

    assert.equal(demo.worktrees.length, 1);
    assert.equal(demo.worktrees[0].verify_status, 'passed');
    assert.equal(demo.notes.length, 2);
    assert.equal(Object.keys(demo.telemetry.agents).length, 4);
    assert.equal(demo.metrics.tasks_total, 6);

    // Privacy: no personal paths, no drive letters, no IPs, no localhost, no relative escapes.
    assert.doesNotMatch(body, /\/home\/|\/Users\/|\/mnt\/|[A-Za-z]:\\|\b127\.0\.0\.1\b|\blocalhost\b|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    assert.ok(!body.includes(os.homedir()), 'demo payload must not contain the real home directory');
    assert.ok(!body.includes('../'), 'demo payload must not contain a .. traversal segment');
  } finally {
    server.close();
    env.cleanup();
  }
});

test('v1.2: live CLI streaming logs (hubBus + getTaskLogs) and real cancelTask process abort', async () => {
  const env = makeTempEnv();
  const seenLogs = [];
  const onEvt = (evt) => { if (evt.type === 'task.log') seenLogs.push(evt); };
  hubBus.on('hub-event', onEvt);
  try {
    // 1. Streaming logs captured on normal CLI completion
    registerAgent(env.db, {
      agentId: 'log-cli', name: 'Log CLI', driver: 'generic-cli', roles: ['implementer'],
      config: { command: process.execPath, args: ['-e', 'console.log("STREAM-LINE-1"); console.error("STREAM-ERR-2");'], timeout_s: 20 },
    });
    const done = await dispatchBackgroundTask(env.db, {
      taskId: 'v12-log-ok', member: 'log-cli', role: 'implementer', projectDir: env.proj, title: 'Log stream test', prompt: 'run',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(done.state, 'completed');
    const logs = getTaskLogs('v12-log-ok');
    assert.equal(logs.active, false);
    assert.ok(logs.logs.some((e) => e.stream === 'stdout' && e.text.includes('STREAM-LINE-1')));
    assert.ok(logs.logs.some((e) => e.stream === 'stderr' && e.text.includes('STREAM-ERR-2')));
    assert.ok(seenLogs.some((e) => e.task_id === 'v12-log-ok' && e.text.includes('STREAM-LINE-1')));

    // 2. Live cancel aborts a long-running CLI process cleanly
    registerAgent(env.db, {
      agentId: 'slow-cli', name: 'Slow CLI', driver: 'generic-cli', roles: ['implementer'],
      config: { command: process.execPath, args: ['-e', 'console.log("SLOW-STARTED"); setTimeout(() => console.log("NEVER"), 20000);'], timeout_s: 30 },
    });
    const runPromise = dispatchBackgroundTask(env.db, {
      taskId: 'v12-slow-abort', member: 'slow-cli', role: 'implementer', projectDir: env.proj, title: 'Cancel target', prompt: 'wait',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });

    // Wait until the live process is active in ACTIVE_RUNS
    const deadline = Date.now() + 5000;
    while (!getTaskLogs('v12-slow-abort').active && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(getTaskLogs('v12-slow-abort').active, true);

    const cancelled = await cancelTask(env.db, 'v12-slow-abort', { reason: 'User clicked abort' });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.aborted_live_process, true);
    assert.equal(cancelled.task.state, 'cancelled');

    const settled = await runPromise;
    assert.equal(settled.state, 'cancelled');
    await assert.rejects(() => cancelTask(env.db, 'v12-slow-abort'), /terminal state=cancelled/i);
  } finally {
    hubBus.off('hub-event', onEvt);
    env.cleanup();
  }
});

test('v1.2: resumeDagWorkflow skips completed steps, retries failed + downstream with append-only IDs', async () => {
  const env = makeTempEnv();
  const flagFile = path.join(env.dir, 'allow-step-b.flag');
  try {
    registerAgent(env.db, {
      agentId: 'wf-ok', name: 'WF OK', driver: 'generic-cli', roles: ['planner', 'synthesizer'],
      config: { command: process.execPath, args: ['-e', 'process.stdout.write("OK:" + process.argv[1].slice(0, 140))', '{{prompt}}'], timeout_s: 20 },
    });
    registerAgent(env.db, {
      agentId: 'wf-flaky', name: 'WF Flaky', driver: 'generic-cli', roles: ['reviewer'],
      config: {
        command: process.execPath,
        args: ['-e', `const fs=require("fs"); if(!fs.existsSync(${JSON.stringify(flagFile)})){console.error("BOOM-ONCE"); process.exit(2);} process.stdout.write("RECOVERED-B");`],
        timeout_s: 20,
      },
    });

    const first = await runDagWorkflow(env.db, {
      name: 'checkpoint-test',
      batchId: 'wf-v12-resume',
      projectDir: env.proj,
      steps: [
        { id: 'plan', member: 'wf-ok', role: 'planner', prompt: 'STEP-A' },
        { id: 'check', member: 'wf-flaky', role: 'reviewer', prompt: 'STEP-B' },
        { id: 'synth', member: 'wf-ok', role: 'synthesizer', depends_on: ['plan', 'check'], prompt: 'FINAL-C' },
      ],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });

    assert.equal(first.all_completed, false);
    assert.equal(first.pending_steps.length, 1);
    assert.equal(first.pending_steps[0].step, 'synth');

    // Now unblock flaky step and also insert the blocked synth step? Wait: synth wasn't dispatched yet, let's test resuming failed step!
    fs.writeFileSync(flagFile, 'ok');
    const resumed = await resumeDagWorkflow(env.db, {
      batchId: 'wf-v12-resume',
      waitSec: 10,
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });

    assert.equal(resumed.resumed, true);
    assert.deepEqual(resumed.skipped_completed, ['wf-v12-resume_plan']);
    assert.equal(resumed.retried_steps.length, 2);
    assert.equal(resumed.retried_steps[0].previous_task_id, 'wf-v12-resume_check');
    assert.equal(resumed.retried_steps[0].task_id, 'wf-v12-resume_check_r2');
    assert.equal(resumed.retried_steps[0].state, 'completed');
    assert.equal(resumed.retried_steps[1].task_id, 'wf-v12-resume_synth');
    assert.equal(resumed.retried_steps[1].state, 'completed');
    assert.equal(resumed.all_completed, true);

    // Downstream synth step inherited BOTH original completed plan AND recovered check_r2!
    const synthRow = env.db.prepare('SELECT prompt FROM tasks WHERE task_id = ?').get('wf-v12-resume_synth');
    assert.match(synthRow.prompt, /OK:STEP-A/);
    assert.match(synthRow.prompt, /RECOVERED-B/);
  } finally {
    env.cleanup();
  }
});

test('v1.2: Dashboard /api/tasks/logs, /api/tasks/cancel, /api/workflows/resume & CSRF enforcement', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };
  try {
    // Seed a running task and a failed batch task
    const now = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('api-cancel-1', 'b-api', ?, 'dsh', 'implementer', 'dsh-baton', 'Running task', 'work', 'running', ?, ?)
    `).run(env.proj, now, now);

    // 1. GET /api/tasks/logs works without hitting /api/tasks/:id 404
    const logsRes = await rawHttpRequest({
      port, pathName: '/api/tasks/logs?task_id=api-cancel-1', headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(logsRes.status, 200);
    assert.equal(JSON.parse(logsRes.body).task_id, 'api-cancel-1');

    // 2. POST /api/tasks/cancel blocks missing CSRF header (403)
    const noCsrf = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/cancel',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 'api-cancel-1' }),
    });
    assert.equal(noCsrf.status, 403);

    // 3. POST /api/tasks/cancel refuses unconfirmed out-of-process cancel without force=true (Codex P1 #1)
    const cancelRefused = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/cancel', headers: hdrs,
      body: JSON.stringify({ task_id: 'api-cancel-1', reason: 'Dashboard stop' }),
    });
    assert.equal(cancelRefused.status, 400);

    // 4. POST /api/tasks/cancel with force=true cancels cleanly
    const cancelRes = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/cancel', headers: hdrs,
      body: JSON.stringify({ task_id: 'api-cancel-1', reason: 'Dashboard stop', force: true }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(JSON.parse(cancelRes.body).task.state, 'cancelled');

    // 5. POST /api/workflows/resume requires batch_id and refuses to retry uncertain tasks (Codex P1 #2)
    const resumeBad = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/workflows/resume', headers: hdrs,
      body: JSON.stringify({}),
    });
    assert.equal(resumeBad.status, 400);

    env.db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('uncertain-1', 'b-uncertain', ?, 'dsh', 'implementer', 'dsh-baton', 'Uncertain task', 'work', 'uncertain', ?, ?)
    `).run(env.proj, now, now);
    const resumeUncertain = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/workflows/resume', headers: hdrs,
      body: JSON.stringify({ batch_id: 'b-uncertain' }),
    });
    assert.equal(resumeUncertain.status, 200);
    const uBody = JSON.parse(resumeUncertain.body);
    assert.equal(uBody.resumed, false);
    assert.deepEqual(uBody.blocked_uncertain, ['uncertain-1']);

    // 6. Three-step workflow_plans persistence: step 1 completed, steps 2-3 undispatched -> resume advances them instead of false all_completed (Codex P1 #3 & #4)
    registerAgent(env.db, {
      agentId: 'step-cli', name: 'Step CLI', driver: 'generic-cli', roles: ['planner', 'implementer', 'synthesizer'],
      config: { command: process.execPath, args: ['-e', 'process.stdout.write("DONE:" + process.argv[1])', '{{prompt}}'], timeout_s: 20 },
    });
    env.db.prepare(`
      INSERT INTO workflow_plans (batch_id, name, project_dir, plan_json, created_at)
      VALUES ('b-partial', 'three-step', ?, ?, ?)
    `).run(env.proj, JSON.stringify({
      batch_id: 'b-partial',
      name: 'three-step',
      project_dir: env.proj,
      steps: [
        { stepId: 's1', taskId: 'b-partial_s1', member: 'step-cli', role: 'planner', title: 'S1', prompt: 'RAW-S1', dependsOnTaskIds: [], autoInjectContext: true, reservePaths: [] },
        { stepId: 's2', taskId: 'b-partial_s2', member: 'step-cli', role: 'implementer', title: 'S2', prompt: 'RAW-S2', dependsOnTaskIds: ['b-partial_s1'], autoInjectContext: false, reservePaths: [] },
      ],
    }), now);
    env.db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, result_text, created_at, updated_at, completed_at)
      VALUES ('b-partial_s1', 'b-partial', ?, 'step-cli', 'planner', 'generic-cli', 'S1', 'RAW-S1', 'completed', 'OUT-S1', ?, ?, ?)
    `).run(env.proj, now, now, now);
    const partialResumed = await resumeDagWorkflow(env.db, { batchId: 'b-partial', waitSec: 10 }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });
    assert.equal(partialResumed.resumed, true);
    assert.equal(partialResumed.all_completed, true);
    const s2Row = env.db.prepare('SELECT prompt FROM tasks WHERE task_id = ?').get('b-partial_s2');
    assert.equal(s2Row.prompt, 'RAW-S2', 'autoInjectContext=false must be preserved on resume');
  } finally {
    await server.shutdown();
    env.cleanup();
  }
});

test('v1.3: durable SQLite task_logs, dead-owner orphan recovery, DSH still_busy cancel refusal & immutable workflow_plans', async () => {
  const env = makeTempEnv();
  try {
    // 1. Durable SQLite task_logs survive across processes (queried via getTaskLogs(id, db))
    registerAgent(env.db, {
      agentId: 'dur-cli', name: 'Durable CLI', driver: 'generic-cli', roles: ['implementer'],
      config: { command: process.execPath, args: ['-e', 'console.log("DURABLE-SQLITE-LOG-42")'], timeout_s: 20 },
    });
    const done = await dispatchBackgroundTask(env.db, {
      taskId: 'v13-dur-1', member: 'dur-cli', role: 'implementer', projectDir: env.proj, title: 'Durable log', prompt: 'go',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(done.state, 'completed');
    const dbLogs = getTaskLogs('v13-dur-1', env.db);
    assert.ok(dbLogs.logs.some((l) => l.text.includes('DURABLE-SQLITE-LOG-42')));

    // 2. Dead-owner orphan sweeper detects dead owner_pid and transitions to failed(OWNER_PROCESS_DEAD)
    const now = new Date().toISOString();
    const deadPid = 999999;
    assert.equal(isProcessAlive(deadPid), false);
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, owner_pid, created_at, updated_at)
      VALUES ('v13-orphan-1', ?, 'dur-cli', 'implementer', 'generic-cli', 'Orphan', 'p', 'running', ?, ?, ?)
    `).run(env.proj, deadPid, now, now);
    const swept = sweepOrphanTasks(env.db);
    assert.ok(swept.recovered.includes('v13-orphan-1'));
    const orphanRow = env.db.prepare('SELECT state, error_code FROM tasks WHERE task_id = ?').get('v13-orphan-1');
    assert.equal(orphanRow.state, 'uncertain');
    assert.equal(orphanRow.error_code, 'OWNER_PROCESS_DEAD');

    // 3. DSH cancel returning still_busy=true MUST NOT mark cancelled (records cancel_requested_at instead)
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('v13-dsh-busy', ?, 'dsh', 'implementer', 'dsh-baton', 'Busy DSH', 'p', 'running', 'hrun-busy', ?, ?)
    `).run(env.proj, now, now);
    await assert.rejects(() => cancelTask(env.db, 'v13-dsh-busy', { reason: 'Stop' }, {
      callBaton: async () => ({ ok: true, still_busy: true }),
    }), /still_busy=true/i);
    const busyRow = env.db.prepare('SELECT state, cancel_requested_at FROM tasks WHERE task_id = ?').get('v13-dsh-busy');
    assert.equal(busyRow.state, 'running');
    assert.ok(busyRow.cancel_requested_at);

    // 4. Immutable workflow_plans rejects conflicting plan digest under same batch_id
    await runDagWorkflow(env.db, {
      name: 'immut-a', batchId: 'wf-immut', projectDir: env.proj,
      steps: [{ id: 's1', member: 'dur-cli', role: 'implementer', prompt: 'PROMPT-ONE' }],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });
    await assert.rejects(() => runDagWorkflow(env.db, {
      name: 'immut-b', batchId: 'wf-immut', projectDir: env.proj,
      steps: [{ id: 's1', member: 'dur-cli', role: 'implementer', prompt: 'PROMPT-TWO-MUTATED' }],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem }), /immutable plan digest/i);

    // 5. FTS5 search handles URLs, colons, hyphens & boolean keywords cleanly without crashing
    writeMemoryNote(env.db, {
      project: 'demo', title: 'Loopback http://127.0.0.1:5290 error:429', content: 'Handle error:429 AND OR NOT cleanly.', memoryDir: env.mem,
    });
    const hits = searchMemoryNotes(env.db, { query: 'http://127.0.0.1:5290 error:429 NOT', project: 'demo' });
    assert.ok(hits.length >= 1);

    // 6. Retention pruning caps events/task_logs cleanly
    const pruned = pruneRetentionTables(env.db, { maxEvents: 2, maxLogs: 1 });
    assert.equal(typeof pruned.pruned_events, 'number');
    assert.equal(typeof pruned.pruned_logs, 'number');
  } finally {
    env.cleanup();
  }
});

test('v1.3: async HTTP dispatch (202 + task_id idempotency), cross-process SSE DB tail, graceful shutdown & stale lock recovery', async () => {
  const env = makeTempEnv();
  execFileSync('git', ['init', '-b', 'main'], { cwd: env.proj });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: env.proj });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: env.proj });
  fs.writeFileSync(path.join(env.proj, 'f.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: env.proj });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: env.proj });

  registerAgent(env.db, {
    agentId: 'async-cli', name: 'Async CLI', driver: 'generic-cli', roles: ['implementer'],
    config: { command: process.execPath, args: ['-e', 'console.log("ASYNC-OK"); setTimeout(() => process.exit(0), 120);'], timeout_s: 20 },
  });

  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    // 1. Async dispatch returns 202 immediately with client-supplied task_id
    const disp = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/dispatch', headers: hdrs,
      body: JSON.stringify({ task_id: 'v13-async-1', async: true, member: 'async-cli', role: 'implementer', project_dir: env.proj, title: 'Async run', prompt: 'go' }),
    });
    assert.equal(disp.status, 202);
    assert.equal(JSON.parse(disp.body).task.task_id, 'v13-async-1');

    // 2. Duplicate client task_id is rejected atomically (400)
    const dup = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/dispatch', headers: hdrs,
      body: JSON.stringify({ task_id: 'v13-async-1', async: true, member: 'async-cli', role: 'implementer', project_dir: env.proj, title: 'Dup', prompt: 'go' }),
    });
    assert.equal(dup.status, 400);

    // Wait for async child to finish cleanly
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const st = env.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('v13-async-1')?.state;
      if (st === 'completed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(env.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('v13-async-1')?.state, 'completed');

    // 3. Stale worktree merge lock held by dead PID is safely auto-reclaimed
    const wt = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-stale-lock', member: 'async-cli', worktreeRoot: env.wts, workspaceRoot: env.ws });
    fs.writeFileSync(path.join(wt.worktree_path, 'f.txt'), 'v2\n');
    execFileSync('git', ['add', '.'], { cwd: wt.worktree_path });
    execFileSync('git', ['commit', '-m', 'v2'], { cwd: wt.worktree_path });
    reviewWorktree(env.db, { taskId: 'wt-stale-lock' });
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: env.proj, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(commonDir, 'collabhub-merge.lock'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    const merged = mergeWorktree(env.db, { taskId: 'wt-stale-lock', confirmed: true, cleanup: true });
    assert.equal(merged.merged, true);

    // 4. Graceful shutdown closes active SSE subscribers immediately without hanging
    const sseReq = http.request({ host: '127.0.0.1', port, path: '/api/events/stream', headers: { Host: `127.0.0.1:${port}` } });
    await new Promise((resolve) => {
      sseReq.on('response', (res) => { res.once('data', () => resolve()); });
      sseReq.end();
    });
    const t0 = Date.now();
    await server.shutdown();
    assert.ok(Date.now() - t0 < 2000, 'server.shutdown() must close active SSE clients immediately');
  } finally {
    try { await server.shutdown(); } catch {}
    env.cleanup();
  }
});

test('v1.3: FTS5 rebuild on existing rows, openai-http env/HTTPS guard, probe timeout offline, LIKE 50KB safety, slugId uniqueness & SSE log-N replay', async () => {
  const env = makeTempEnv();
  const dbPath = path.join(env.dir, 'fts-upgrade.db');
  let upDb = null;
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    // 1. FTS5 rebuild when opening DB where memory_notes pre-existed without memory_notes_fts
    upDb = openHubDb(dbPath);
    upDb.exec('DROP TABLE IF EXISTS memory_notes_fts; DROP TRIGGER IF EXISTS memory_notes_ai; DROP TRIGGER IF EXISTS memory_notes_ad; DROP TRIGGER IF EXISTS memory_notes_au;');
    const now = new Date().toISOString();
    upDb.prepare(`
      INSERT INTO memory_notes (project, slug, title, tags, author, file_path, content, updated_at)
      VALUES ('legacy', 'pre-fts', 'PreFTS Alpha', '', 'codex', ?, 'RebuiltFTS5Token9988 survives upgrade', ?)
    `).run(path.join(env.mem, 'legacy', 'pre-fts.md'), now);
    upDb.close();
    upDb = openHubDb(dbPath);
    const rebuiltHits = searchMemoryNotes(upDb, { query: 'RebuiltFTS5Token9988', project: 'legacy' });
    assert.equal(rebuiltHits.length, 1);
    assert.equal(rebuiltHits[0].slug, 'pre-fts');
    // Deleting the pre-existing row must NOT throw "database disk image is malformed"
    upDb.prepare("DELETE FROM memory_notes WHERE slug = 'pre-fts'").run();

    // 2. openai-http rejects non-loopback http:// and non-secret api_key_env names
    assert.throws(() => registerAgent(env.db, {
      agentId: 'insecure-http', name: 'Insecure', driver: 'openai-http',
      config: { base_url: 'http://evil.example.com/v1', model: 'm' },
    }), /must use https:\/\//i);

    assert.throws(() => registerAgent(env.db, {
      agentId: 'exfil-env', name: 'Exfil', driver: 'openai-http',
      config: { base_url: 'https://api.example.com/v1', model: 'm', api_key_env: 'USERPROFILE' },
    }), /must match \*_API_KEY, \*_KEY, or \*_TOKEN/i);

    // Bound provider credentials cannot be sent to arbitrary third-party HTTPS hosts
    assert.throws(() => registerAgent(env.db, {
      agentId: 'exfil-provider', name: 'Exfil Provider', driver: 'openai-http',
      config: { base_url: 'https://evil.example.com/v1', model: 'm', api_key_env: 'DEEPSEEK_API_KEY' },
    }), /is bound to api\.deepseek\.com/i);

    const safeRemote = registerAgent(env.db, {
      agentId: 'safe-remote', name: 'Safe Remote', driver: 'openai-http',
      config: { base_url: 'https://api.deepseek.com/v1', model: 'm', api_key_env: 'DEEPSEEK_API_KEY' },
    });
    assert.equal(safeRemote.id, 'safe-remote');

    // 3. probeCustomAgent timeout reports offline (not idle)
    const hungAgent = registerAgent(env.db, {
      agentId: 'hung-probe', name: 'Hung Probe', driver: 'generic-cli',
      config: { command: process.execPath },
    });
    const probeRes = await probeCustomAgent(hungAgent, { timeoutMs: 250, probeArgs: ['-e', 'setTimeout(() => {}, 15000)'] });
    assert.equal(probeRes.state, 'offline');

    // 4. 50KB LIKE fallback query does not crash SQLite
    writeMemoryNote(env.db, { project: 'demo', title: 'Short Note', content: 'normal body', memoryDir: env.mem });
    const hugeQuery = '!!!' + 'a'.repeat(55000);
    const hugeRes = searchMemoryNotes(env.db, { query: hugeQuery, project: 'demo' });
    assert.ok(Array.isArray(hugeRes));

    // 5. discoverLocalAgents produces distinct agent IDs for long model names sharing a 32-char prefix
    const found = await discoverLocalAgents(env.db, {
      probeLocalEndpoint: async (ep) => ep.id_prefix === 'ollama'
        ? {
          ...ep,
          reachable: true,
          models: [
            'namespace/super-long-model-prefix-variant-alpha-70b-instruct',
            'namespace/super-long-model-prefix-variant-beta-70b-instruct',
          ],
        }
        : { ...ep, reachable: false, models: [] },
      locateBinary: async () => null,
      env: {},
    });
    assert.equal(found.local_models.length, 2);
    assert.notEqual(
      found.local_models[0].suggested_registration.agent_id,
      found.local_models[1].suggested_registration.agent_id,
    );

    // 6. SSE Last-Event-ID: log-N replays missed task.log entries cleanly
    const ins1 = env.db.prepare("INSERT INTO task_logs (task_id, stream, text, created_at) VALUES ('sse-log-t', 'stdout', 'BEFORE-RECONNECT', ?)").run(now);
    const ins2 = env.db.prepare("INSERT INTO task_logs (task_id, stream, text, created_at) VALUES ('sse-log-t', 'stdout', 'AFTER-RECONNECT-MISS', ?)").run(now);
    assert.ok(Number(ins2.lastInsertRowid) > Number(ins1.lastInsertRowid));
    const replay = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${port}`, 'Last-Event-ID': `log-${Number(ins1.lastInsertRowid)}` },
      }, (res) => {
        let buf = '';
        res.on('data', (c) => {
          buf += c.toString('utf8');
          if (buf.includes('AFTER-RECONNECT-MISS')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
      req.end();
      setTimeout(() => { req.destroy(); reject(new Error('SSE log-N replay timed out')); }, 3000);
    });
    assert.match(replay, /AFTER-RECONNECT-MISS/);
    assert.equal(replay.includes('BEFORE-RECONNECT'), false);
  } finally {
    if (upDb) try { upDb.close(); } catch {}
    try { await server.shutdown(); } catch {}
    env.cleanup();
  }
});

test('v1.3: Codex P1 fixes — dispatch-token race guard, DSH ok:false cancel refusal, lossless SSE >55 replay, workflow project_dir digest & async DSH 202', async () => {
  const env = makeTempEnv();
  const subProj = path.join(env.proj, 'sub');
  fs.mkdirSync(subProj, { recursive: true });
  let slowDshResolve = null;
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: {
      workspaceRoot: env.ws,
      extraRoots: [env.wts],
      memoryDir: env.mem,
      callBaton: async () => new Promise((resolve) => {
        slowDshResolve = () => resolve({ run_id: 'hrun-slow-async', session_id: 's-slow' });
      }),
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    // 1. PRAGMA user_version migrated atomically to 320
    assert.equal(Number(env.db.prepare('PRAGMA user_version').get().user_version), 320);

    // 2. Dispatch-token race: if task is failed/cancelled while awaiting reserveMailPaths, external bridge MUST NOT be called!
    let dshCalled = false;
    let releasedPaths = null;
    const raced = await dispatchBackgroundTask(env.db, {
      taskId: 'v13-race-1', member: 'dsh', role: 'implementer', projectDir: env.proj,
      prompt: 'should not send', reservePaths: ['src/x.mjs'],
    }, {
      workspaceRoot: env.ws, extraRoots: [env.wts],
      reserveMailPaths: async () => {
        env.db.prepare("UPDATE tasks SET state = 'failed', error_code = 'EXT_ABORT' WHERE task_id = 'v13-race-1'").run();
        return { synced: true, has_conflicts: false };
      },
      releaseMailPaths: async (arg) => { releasedPaths = arg.paths; return { ok: true }; },
      callBaton: async () => { dshCalled = true; return { run_id: 'hrun-should-never' }; },
    });
    assert.equal(dshCalled, false);
    assert.deepEqual(releasedPaths, ['src/x.mjs']);
    assert.equal(raced.state, 'failed');

    // 3. DSH cancel returning { ok: false } MUST refuse marking cancelled
    const now = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, external_id, created_at, updated_at)
      VALUES ('v13-dsh-okfalse', ?, 'dsh', 'implementer', 'dsh-baton', 'DSH ok:false', 'p', 'running', 'hrun-okfalse', ?, ?)
    `).run(env.proj, now, now);
    await assert.rejects(() => cancelTask(env.db, 'v13-dsh-okfalse', { reason: 'Stop' }, {
      callBaton: async () => ({ ok: false, reason: 'busy' }),
    }), /ok=false/i);
    assert.equal(env.db.prepare("SELECT state FROM tasks WHERE task_id = 'v13-dsh-okfalse'").get().state, 'running');

    // 4. Workflow plan digest covers canonical project_dir & rejects re-submission under different directory
    registerAgent(env.db, {
      agentId: 'dir-cli', name: 'Dir CLI', driver: 'generic-cli', roles: ['implementer'],
      config: { command: process.execPath, args: ['-e', 'console.log("DIR-OK")'], timeout_s: 20 },
    });
    await runDagWorkflow(env.db, {
      name: 'dir-lock', batchId: 'wf-dir-lock', projectDir: env.proj,
      steps: [{ id: 's1', member: 'dir-cli', role: 'implementer', prompt: 'SAME' }],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });
    await assert.rejects(() => runDagWorkflow(env.db, {
      name: 'dir-lock', batchId: 'wf-dir-lock', projectDir: subProj,
      steps: [{ id: 's1', member: 'dir-cli', role: 'implementer', prompt: 'SAME' }],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem }), /immutable plan digest/i);

    // 5. Lossless SSE reconnect across >55 missed events + logs (zero gaps!)
    const firstEv = env.db.prepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, 'test.anchor', 'sys', '{}', ?)").run(now);
    const anchorId = Number(firstEv.lastInsertRowid);
    for (let i = 1; i <= 60; i++) {
      env.db.prepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, 'sys', '{}', ?)").run(`test.seq.${i}`, now);
    }
    env.db.prepare("INSERT INTO task_logs (task_id, stream, text, created_at) VALUES ('sse-gap-t', 'stdout', 'LOG-DURING-DISCONNECT', ?)").run(now);
    const sseReplay = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${port}`, 'Last-Event-ID': `ev-${anchorId}` },
      }, (res) => {
        let buf = '';
        res.on('data', (c) => {
          buf += c.toString('utf8');
          if (buf.includes('test.seq.60') && buf.includes('LOG-DURING-DISCONNECT')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
      req.end();
      setTimeout(() => { req.destroy(); reject(new Error('Lossless SSE >55 replay timed out')); }, 3000);
    });
    assert.match(sseReplay, /test\.seq\.52/);
    assert.match(sseReplay, /test\.seq\.60/);
    assert.match(sseReplay, /LOG-DURING-DISCONNECT/);

    // 6. True non-blocking async:true HTTP 202 for slow DSH bridge (returns immediately before bridge resolves!)
    const t0 = Date.now();
    const asyncDsh = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/dispatch', headers: hdrs,
      body: JSON.stringify({ task_id: 'v13-dsh-async-1', async: true, member: 'dsh', role: 'implementer', project_dir: env.proj, title: 'Slow DSH', prompt: 'go' }),
    });
    assert.equal(asyncDsh.status, 202);
    assert.ok(Date.now() - t0 < 1500, 'async:true DSH dispatch must return 202 immediately without blocking on bridge');
    slowDshResolve?.();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(env.db.prepare("SELECT external_id FROM tasks WHERE task_id = 'v13-dsh-async-1'").get().external_id, 'hrun-slow-async');
  } finally {
    slowDshResolve?.();
    try { await server.shutdown({ drainMs: 500 }); } catch {}
    env.cleanup();
  }
});

test('v1.4: per-channel telemetry isolation, stalled denominator fix, self-diagnosis, safe auto-heal & learned guardrail injection', async () => {
  const env = makeTempEnv();
  try {
    const now = new Date().toISOString();
    // 1. Per-channel isolation: Claude Desktop success MUST NOT be penalized by Claude CLI 429s!
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at, completed_at)
      VALUES ('cl-desk-1', ?, 'claude', 'reviewer', 'desktop-native', 'Desktop OK', 'p', 'completed', ?, ?, ?)
    `).run(env.proj, now, now, now);
    for (let i = 1; i <= 2; i++) {
      env.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_code, created_at, updated_at)
        VALUES (?, ?, 'claude', 'reviewer', 'claude-cli', 'CLI 429', 'p', 'failed', 'CLAUDE_UPSTREAM_429', ?, ?)
      `).run(`cl-cli-429-${i}`, env.proj, now, now);
    }

    // 2. Stalled denominator fix: Muse 1 completed + 3 stalled => success_rate 0.25 (NOT 1.0!) and circuit_state === 'open'
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at, completed_at)
      VALUES ('muse-ok-1', ?, 'muse', 'researcher', 'muse-tailnet', 'OK', 'p', 'completed', '2026-11-25T00:00:00.000Z', '2026-11-25T00:01:00.000Z', '2026-11-25T00:01:00.000Z')
    `).run(env.proj);
    for (let i = 1; i <= 3; i++) {
      env.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
        VALUES (?, ?, 'muse', 'researcher', 'muse-tailnet', 'Stalled', 'p', 'stalled', ?, ?)
      `).run(`muse-stall-${i}`, env.proj, now, now);
    }

    const tele = computeAgentTelemetry(env.db, { days: 30 });
    assert.equal(tele.channels['claude::desktop-native'].success_rate, 1);
    assert.ok(tele.channels['claude::desktop-native'].reliability_delta >= 0, 'CLI 429 must never penalize Desktop reliability');
    assert.equal(tele.agents.muse.success_rate, 0.25);
    assert.equal(tele.agents.muse.circuit_state, 'open');

    // 3. Seed runtime anomalies: dead-owner orphan + expired cooldown + missing worktree + repeating errors
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, owner_pid, created_at, updated_at)
      VALUES ('v14-orphan-1', ?, 'dsh', 'implementer', 'generic-cli', 'Orphan', 'p', 'running', 999999, ?, ?)
    `).run(env.proj, now, now);
    env.db.prepare(`
      UPDATE member_status SET state = 'cooldown', cooldown_until = '2020-01-01T00:00:00.000Z', cooldown_reason = 'old', cooldown_channel = 'claude-cli'
      WHERE member = 'claude'
    `).run();
    env.db.prepare(`
      INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, base_ref, member, state, created_at, updated_at)
      VALUES ('wt-gone', ?, ?, '/mnt/d/gone', 'collab/dsh/wt-gone', 'main', 'dsh', 'active', ?, ?)
    `).run(env.proj, path.join(env.wts, 'does-not-exist'), now, now);

    const diagBefore = diagnoseSystem(env.db, { worktreeDir: env.wts });
    assert.ok(diagBefore.findings.some((f) => f.id === 'dead_owner_orphans'));
    assert.ok(diagBefore.findings.some((f) => f.id === 'expired_cooldowns'));
    assert.ok(diagBefore.findings.some((f) => f.id === 'missing_worktrees'));
    assert.ok(diagBefore.findings.some((f) => f.id === 'repeating_error_clusters'));

    // Dry-run MUST NOT mutate DB or write to self_improve_runs
    const runsBeforeDry = env.db.prepare('SELECT COUNT(*) AS c FROM self_improve_runs').get().c;
    const preview = applySelfHeal(env.db, { apply: false, worktreeDir: env.wts, memoryDir: env.mem });
    assert.equal(preview.applied, false);
    assert.equal(preview.run_id, null);
    assert.equal(env.db.prepare('SELECT COUNT(*) AS c FROM self_improve_runs').get().c, runsBeforeDry);
    assert.equal(env.db.prepare("SELECT state FROM tasks WHERE task_id = 'v14-orphan-1'").get().state, 'running');

    // Non-terminal (needs_input) task worktree MUST NOT be marked missing
    const openWtPath = path.join(env.wts, 'needs-input-wt');
    env.db.prepare(`
      INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, base_ref, member, state, created_at, updated_at)
      VALUES ('wt-open-ni', ?, ?, '/mnt/d/ni', 'collab/dsh/wt-open-ni', 'main', 'dsh', 'active', ?, ?)
    `).run(env.proj, openWtPath, now, now);
    env.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, worktree_path, created_at, updated_at)
      VALUES ('t-open-ni', ?, 'dsh', 'implementer', 'dsh-baton', 'Needs input', 'p', 'needs_input', ?, ?, ?)
    `).run(env.proj, openWtPath, now, now);

    // Apply safe auto-heal -> improves score, marks orphan uncertain, clears expired cooldown, marks missing worktree, protects needs_input worktree, extracts lessons
    const healed = applySelfHeal(env.db, { apply: true, recordLessons: true, worktreeDir: env.wts, memoryDir: env.mem });
    assert.equal(healed.applied, true);
    assert.ok(healed.after_score > healed.before_score);
    assert.equal(env.db.prepare("SELECT state FROM tasks WHERE task_id = 'v14-orphan-1'").get().state, 'uncertain');
    assert.equal(env.db.prepare("SELECT cooldown_until FROM member_status WHERE member = 'claude'").get().cooldown_until, null);
    assert.equal(env.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt-gone'").get().state, 'missing');
    assert.equal(env.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt-open-ni'").get().state, 'active');
    assert.ok(healed.recorded_lessons >= 1);

    // 4. Learned guardrail injection into dispatch prompt + toggle pause
    registerAgent(env.db, {
      agentId: 'guard-cli', name: 'Guard CLI', driver: 'generic-cli', roles: ['implementer'],
      config: { command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', '{{prompt}}'], prompt_mode: 'arg', timeout_s: 20 },
    });
    const lesson = saveIncidentLesson(env.db, {
      project: 'demo-proj', member: 'guard-cli', role: 'implementer', errorCode: 'GUARD_TEST',
      pattern: 'Guard test pattern', guardrail: 'ALWAYS_VERIFY_CONTRACT_V14',
    });
    const tWithGuard = await dispatchBackgroundTask(env.db, {
      taskId: 'v14-guard-on', member: 'guard-cli', role: 'implementer', projectDir: env.proj, prompt: 'BASE-PROMPT',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.match(tWithGuard.result_text, /ALWAYS_VERIFY_CONTRACT_V14/);
    assert.deepEqual(tWithGuard.meta.applied_lesson_ids, [lesson.id]);

    toggleIncidentLesson(env.db, lesson.id, false);
    const tWithPaused = await dispatchBackgroundTask(env.db, {
      taskId: 'v14-guard-off', member: 'guard-cli', role: 'implementer', projectDir: env.proj, prompt: 'BASE-PROMPT-2',
    }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(tWithPaused.result_text.includes('ALWAYS_VERIFY_CONTRACT_V14'), false);
  } finally {
    env.cleanup();
  }
});

test('v1.4: opt-in closed-loop auto_repair DAG (redacts secrets, stops on duplicate fingerprint) + dashboard self-check/self-heal/lessons APIs', async () => {
  const env = makeTempEnv();
  const flagFile = path.join(env.dir, 'repair-pass.flag');
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], worktreeRoot: env.wts, memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    // 1. Flaky agent fails once (emitting a fake sk- secret in stderr), succeeds when diagnostic block is present
    registerAgent(env.db, {
      agentId: 'repair-cli', name: 'Repair CLI', driver: 'generic-cli', roles: ['implementer', 'synthesizer'],
      config: {
        command: process.execPath,
        args: [
          '-e',
          `const p = process.argv[1] || ''; if (!p.includes('CLOSED-LOOP REPAIR DIAGNOSTIC')) { console.error('FAIL token sk-SECRET1234567890ABCDEF'); process.exit(2); } process.stdout.write('REPAIRED-OK:' + (p.includes('sk-SECRET') ? 'LEAKED' : 'REDACTED'));`,
          '{{prompt}}',
        ],
        prompt_mode: 'arg',
        timeout_s: 20,
      },
    });
    // Always-same-error agent to prove duplicate fingerprint halts repair loop immediately
    registerAgent(env.db, {
      agentId: 'stuck-fail-cli', name: 'Stuck Fail CLI', driver: 'generic-cli', roles: ['implementer'],
      config: { command: process.execPath, args: ['-e', 'console.error("IDENTICAL-ERR-42"); process.exit(3);'], timeout_s: 20 },
    });

    const wfOk = await runDagWorkflow(env.db, {
      name: 'auto-repair-demo',
      batchId: 'wf-v14-rep',
      projectDir: env.proj,
      steps: [
        { id: 'build', member: 'repair-cli', role: 'implementer', prompt: 'BUILD-STEP', auto_repair: { enabled: true, max_repairs: 2 } },
        { id: 'synth', member: 'repair-cli', role: 'synthesizer', depends_on: ['build'], prompt: 'SYNTH-STEP [CLOSED-LOOP REPAIR DIAGNOSTIC]' },
      ],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });
    assert.equal(wfOk.all_completed, true);
    assert.equal(wfOk.repairs.length, 1);
    assert.equal(wfOk.repairs[0].repair_task_id, 'wf-v14-rep_build_r2');
    const r2Row = env.db.prepare("SELECT result_text FROM tasks WHERE task_id = 'wf-v14-rep_build_r2'").get();
    assert.equal(r2Row.result_text, 'REPAIRED-OK:REDACTED');
    assert.ok(listIncidentLessons(env.db).some((l) => l.auto_learned));

    // Duplicate failure fingerprint stops after 1 repair attempt (does NOT waste max_repairs=2!)
    const wfLoop = await runDagWorkflow(env.db, {
      name: 'anti-loop',
      batchId: 'wf-v14-loop',
      projectDir: env.proj,
      steps: [
        { id: 'broken', member: 'stuck-fail-cli', role: 'implementer', prompt: 'LOOP', auto_repair: { enabled: true, max_repairs: 2 } },
      ],
    }, { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem });
    assert.equal(wfLoop.all_completed, false);
    assert.equal(wfLoop.repairs.length, 1, 'Identical repeating error fingerprint must stop auto-repair loop');

    // 2. Dashboard v1.4.0 APIs + CSRF guard + MCP tools #35-37
    const sc = await rawHttpRequest({ port, pathName: '/api/system/self-check', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(sc.status, 200);
    assert.equal(typeof JSON.parse(sc.body).health_score, 'number');

    const noCsrf = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/system/self-heal',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: '{"apply":true}',
    });
    assert.equal(noCsrf.status, 403);

    const badBool = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/system/self-heal', headers: hdrs,
      body: JSON.stringify({ apply: 'false' }),
    });
    assert.equal(badBool.status, 400, 'string "false" must be rejected instead of coerced to true');

    const sh = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/system/self-heal', headers: hdrs,
      body: JSON.stringify({ apply: false }),
    });
    assert.equal(sh.status, 200);
    assert.equal(JSON.parse(sh.body).applied, false);

    // Dashboard dispatch honors inject_guardrails: false
    saveIncidentLesson(env.db, {
      project: 'demo-proj', member: 'repair-cli', role: 'implementer', errorCode: 'NO_INJ',
      pattern: 'Suppress test', guardrail: 'MUST_NOT_APPEAR_WHEN_DISABLED',
    });
    const noGuardDisp = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/tasks/dispatch', headers: hdrs,
      body: JSON.stringify({
        task_id: 'v14-noguard-http', member: 'repair-cli', role: 'implementer', project_dir: env.proj,
        title: 'No guard', prompt: 'CLOSED-LOOP REPAIR DIAGNOSTIC', inject_guardrails: false,
      }),
    });
    assert.equal(noGuardDisp.status, 200);
    const storedPrompt = env.db.prepare("SELECT prompt FROM tasks WHERE task_id = 'v14-noguard-http'").get().prompt;
    assert.equal(storedPrompt.includes('MUST_NOT_APPEAR_WHEN_DISABLED'), false);

    const lsSave = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/lessons/save', headers: hdrs,
      body: JSON.stringify({ project: 'demo-proj', member: 'dsh', role: 'tester', error_code: 'E_UI', pattern: 'UI pattern', guardrail: 'Check CSP' }),
    });
    assert.equal(lsSave.status, 200);
    const savedId = JSON.parse(lsSave.body).lesson.id;

    const lsTog = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/lessons/toggle', headers: hdrs,
      body: JSON.stringify({ id: savedId, active: false }),
    });
    assert.equal(lsTog.status, 200);
    assert.equal(JSON.parse(lsTog.body).lesson.active, false);

    const ov = JSON.parse((await rawHttpRequest({ port, pathName: '/api/overview', headers: { Host: `127.0.0.1:${port}` } })).body);
    assert.equal(typeof ov.self_improve.health_score, 'number');

    const mcpSelf = await handleToolCall(env.db, 'collab_self_check', {});
    assert.equal(typeof mcpSelf.health_score, 'number');
    assert.equal(TOOLS.length, 57);
  } finally {
    try { await server.shutdown({ drainMs: 500 }); } catch {}
    if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile);
    env.cleanup();
  }
});

test('v1.5: All-Agent MCP Hub zero-secret scan, live stdio probe, Meta-MCP lazy tool proxy & Dry-Run .bak client sync', async () => {
  const env = makeTempEnv();
  const cfgDir = path.join(env.dir, 'clients');
  fs.mkdirSync(cfgDir, { recursive: true });
  const agyJson = path.join(cfgDir, 'mcp_config.json');
  const codexToml = path.join(cfgDir, 'config.toml');

  // Minimal real stdio MCP server script for live probe + Meta-MCP tools/call test
  const mockMcpPath = path.join(env.dir, 'mock-mcp.mjs');
  fs.writeFileSync(mockMcpPath, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'mock-echo', version: '1.0.0' } } }) + '\\n');
  } else if (m.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo_upper', description: 'Uppercase any input text', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } }] } }) + '\\n');
  } else if (m.method === 'tools/call') {
    const out = String(m.params?.arguments?.text || '').toUpperCase();
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: out }] } }) + '\\n');
  }
});
`, 'utf8');

  fs.writeFileSync(agyJson, JSON.stringify({
    mcpServers: {
      'mock-echo': { command: process.execPath, args: [mockMcpPath], env: { MY_KEY: '${MY_KEY}' } },
      'leaked-srv': { command: 'node', args: ['s.js'], env: { OPENAI_API_KEY: 'sk-proj-1234567890abcdefghijklmnop' } },
    },
  }, null, 2), 'utf8');
  fs.writeFileSync(codexToml, 'model = "gpt-5"\n\n[mcp_servers.old_srv]\ncommand = "node"\nargs = ["old.js"]\n', 'utf8');

  const clientSpecs = [
    { id: 'antigravity', name: 'Antigravity', format: 'json', rootKey: 'mcpServers', paths: [agyJson] },
    { id: 'codex', name: 'Codex', format: 'toml', rootKey: 'mcp_servers', paths: [codexToml] },
  ];

  try {
    // 1. Security rules: reject plaintext env, inline secrets, and ${cmd:...}
    assert.throws(() => registerMcpServer(env.db, {
      id: 'bad-env', transport: 'stdio', command: 'node', env: { SECRET: 'raw' },
    }), /never store plaintext env/i);
    assert.equal(detectInlineSecret('sk-proj-1234567890abcdefghijklmnop'), true);
    assert.equal(detectInlineSecret('${OPENAI_API_KEY}'), false);
    assert.throws(() => resolveSafePlaceholders('${cmd:whoami}'), /disallowed/i);

    // 2. Scan detects drift & inline secrets without echoing secret values
    const snap = buildMcpHubSnapshot(env.db, { clientSpecs });
    assert.equal(snap.summary.clients_detected, 2);
    const leaked = snap.servers.find((s) => s.id === 'leaked-srv');
    assert.equal(leaked.secret_inline, true);

    // 3. Register canonical server + live stdio JSON-RPC probe + Meta-MCP lazy tool discovery & proxy call
    registerMcpServer(env.db, {
      id: 'mock-echo', name: 'Mock Echo', transport: 'stdio', command: process.execPath, args: [mockMcpPath], env_keys: ['MY_KEY'], group_name: 'test',
    });
    const probe = await probeMcpServer(env.db, 'mock-echo', { clientSpecs, timeoutMs: 8000 });
    assert.equal(probe.ok, true);
    assert.equal(probe.tools_count, 1);
    assert.equal(probe.tools[0].name, 'echo_upper');

    const found = findMcpTools(env.db, { query: 'uppercase' });
    assert.equal(found.matched_count, 1);
    assert.equal(found.matches[0].server_id, 'mock-echo');

    const proxied = await callMcpServerTool(env.db, {
      serverId: 'mock-echo', toolName: 'echo_upper', toolArgs: { text: 'collabhub' }, clientSpecs,
    });
    assert.equal(proxied.is_error, false);
    assert.equal(proxied.result.content[0].text, 'COLLABHUB');

    // 4. Dry-Run + .bak Confirmed sync to Codex TOML preserves unrelated `model = "gpt-5"` and blocks secret_inline
    const dry = syncMcpToClient(env.db, { clientId: 'codex', serverIds: ['mock-echo', 'leaked-srv'], confirmed: false, clientSpecs });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.added, ['mock-echo']);
    assert.equal(dry.blocked_secrets.length, 1);

    const applied = syncMcpToClient(env.db, { clientId: 'codex', serverIds: ['mock-echo'], confirmed: true, clientSpecs });
    assert.equal(applied.applied, true);
    assert.equal(applied.backup_created, true);
    const updatedToml = fs.readFileSync(codexToml, 'utf8');
    assert.ok(updatedToml.includes('model = "gpt-5"'));
    assert.ok(updatedToml.includes('[mcp_servers.mock-echo]'));
    assert.ok(fs.readdirSync(cfgDir).some((f) => f.startsWith('config.toml.bak.')));

    const snip = generateClientSnippet(env.db, { clientId: 'codex', serverIds: ['mock-echo'], clientSpecs });
    assert.equal(snip.format, 'toml');
    assert.ok(snip.snippet.includes('[mcp_servers.mock-echo]'));

    const imp = importDiscoveredMcpServers(env.db, { clientId: 'antigravity', clientSpecs });
    assert.ok(imp.imported_count >= 1);
  } finally {
    env.cleanup();
  }
});

test('v1.5: Cross-Agent Skills & Rules Sync Hub with dialect adaptation, Dry-Run diff & .bak backup', () => {
  const env = makeTempEnv();
  const agySkills = path.join(env.dir, 'agy-skills');
  const claudeSkills = path.join(env.dir, 'claude-skills');
  const codexSkills = path.join(env.dir, 'codex-skills');
  fs.mkdirSync(path.join(agySkills, 'review-gate'), { recursive: true });
  fs.mkdirSync(path.join(claudeSkills, 'review-gate'), { recursive: true });
  fs.mkdirSync(codexSkills, { recursive: true });

  fs.writeFileSync(path.join(agySkills, 'review-gate', 'SKILL.md'), '---\nname: review-gate\ndescription: Canonical review skill\n---\n\nAlways run tests.\n', 'utf8');
  fs.writeFileSync(path.join(claudeSkills, 'review-gate', 'SKILL.md'), '---\nname: review-gate\ndescription: Old version\n---\n\nOutdated.\n', 'utf8');
  fs.writeFileSync(path.join(env.proj, 'AGENTS.md'), '# Project Rules\n\nUse zero dependencies.\n', 'utf8');
  fs.writeFileSync(path.join(env.proj, 'CLAUDE.md'), '# Old Claude Rules\n', 'utf8');

  const skillAdapters = [
    { id: 'antigravity', name: 'Antigravity', dirs: [agySkills] },
    { id: 'claude', name: 'Claude Code', dirs: [claudeSkills] },
    { id: 'codex', name: 'Codex', dirs: [codexSkills] },
  ];

  try {
    const snap = buildSkillsRulesSnapshot({ projectDir: env.proj, skillAdapters, workspaceRoot: env.ws });
    assert.equal(snap.summary.skills_total, 1);
    assert.equal(snap.summary.skill_drift_count, 1);
    assert.equal(snap.skills[0].client_presence.claude, 'drifted');
    assert.equal(snap.skills[0].client_presence.codex, 'missing');
    assert.equal(snap.summary.rules_detected, 2);
    assert.equal(snap.summary.rules_drifted, 1);

    // Dry-run skill sync does not mutate files
    const skDry = syncSkillAcrossClients(env.db, {
      skillName: 'review-gate', sourceClient: 'antigravity', targetClients: ['claude', 'codex'], confirmed: false, skillAdapters,
    });
    assert.equal(skDry.applied, false);
    assert.equal(fs.existsSync(path.join(codexSkills, 'review-gate', 'SKILL.md')), false);

    // Confirmed skill sync copies & creates .bak for existing claude skill
    const skApp = syncSkillAcrossClients(env.db, {
      skillName: 'review-gate', sourceClient: 'antigravity', targetClients: ['claude', 'codex'], confirmed: true, skillAdapters,
    });
    assert.equal(skApp.applied, true);
    assert.ok(fs.readFileSync(path.join(codexSkills, 'review-gate', 'SKILL.md'), 'utf8').includes('Always run tests.'));
    assert.ok(fs.readdirSync(claudeSkills).some((f) => f.startsWith('review-gate.bak.')));

    // Rule sync adapts `.mdc` frontmatter for Cursor & creates `.bak` for CLAUDE.md
    const rApp = syncRuleAcrossTargets(env.db, {
      projectDir: env.proj, sourceRuleId: 'agents-md', targetRuleIds: ['claude-md', 'cursor-rules'], confirmed: true, workspaceRoot: env.ws,
    });
    assert.equal(rApp.applied, true);
    assert.ok(fs.readFileSync(path.join(env.proj, 'CLAUDE.md'), 'utf8').includes('Use zero dependencies.'));
    assert.ok(fs.readFileSync(path.join(env.proj, '.cursor', 'rules', 'project.mdc'), 'utf8').includes('alwaysApply: true'));
    assert.ok(fs.readdirSync(env.proj).some((f) => f.startsWith('CLAUDE.md.bak.')));
  } finally {
    env.cleanup();
  }
});

test('v1.5: Worktree inline diff comments, rework dispatch, speculative Merge Queue conflict detection & HTTP APIs', async () => {
  const env = makeTempEnv();
  execFileSync('git', ['init', '-b', 'main'], { cwd: env.proj });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: env.proj });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: env.proj });
  fs.writeFileSync(path.join(env.proj, 'shared.txt'), 'line1\nline2\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: env.proj });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: env.proj });

  registerAgent(env.db, {
    agentId: 'mq-cli', name: 'MQ CLI', driver: 'generic-cli', roles: ['implementer'],
    config: { command: process.execPath, args: ['-e', 'console.log("REWORK_DONE:" + process.argv[1].slice(0, 60))', '{{prompt}}'], timeout_s: 20 },
  });

  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hdrs = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };

  try {
    // 1. Two concurrent worktrees editing the SAME line of shared.txt -> semantic/textual collision!
    const wt1 = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-q1', member: 'mq-cli', worktreeRoot: env.wts, workspaceRoot: env.ws });
    const wt2 = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-q2', member: 'mq-cli', worktreeRoot: env.wts, workspaceRoot: env.ws });

    fs.writeFileSync(path.join(wt1.worktree_path, 'shared.txt'), 'line1-from-wt1\nline2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wt1.worktree_path });
    execFileSync('git', ['commit', '-m', 'wt1 change'], { cwd: wt1.worktree_path });

    fs.writeFileSync(path.join(wt2.worktree_path, 'shared.txt'), 'line1-from-wt2\nline2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wt2.worktree_path });
    execFileSync('git', ['commit', '-m', 'wt2 conflicting change'], { cwd: wt2.worktree_path });

    // 2. Inline diff comments + targeted rework dispatch
    const c1 = addWorktreeComment(env.db, { taskId: 'wt-q1', filePath: 'shared.txt', lineNo: 1, side: 'new', body: 'Rename line1 token' });
    const c2 = addWorktreeComment(env.db, { taskId: 'wt-q1', filePath: 'shared.txt', lineNo: 2, side: 'new', body: 'Keep trailing newline' });
    assert.equal(listWorktreeComments(env.db, 'wt-q1').length, 2);
    resolveWorktreeComment(env.db, { commentId: c2.id, status: 'resolved' });

    const rework = await dispatchWorktreeRework(env.db, { taskId: 'wt-q1', member: 'mq-cli', asyncRun: false }, { workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.equal(rework.comments_sent, 1);
    assert.equal(rework.rework_task.state, 'completed');
    assert.equal(listWorktreeComments(env.db, 'wt-q1').find((c) => c.id === c1.id).status, 'sent');

    // 3. Enqueue both -> speculative git merge-tree marks wt-q1 READY and wt-q2 CONFLICT before touching main!
    enqueueMergeQueue(env.db, { taskId: 'wt-q1', priority: 10 });
    enqueueMergeQueue(env.db, { taskId: 'wt-q2', priority: 20 });
    const preflight = validateMergeQueue(env.db);
    assert.equal(preflight.results.find((r) => r.task_id === 'wt-q1').status, 'ready');
    assert.equal(preflight.results.find((r) => r.task_id === 'wt-q2').status, 'conflict');
    assert.ok(preflight.results.find((r) => r.task_id === 'wt-q2').conflict_files.includes('shared.txt'));
    assert.equal(fs.readFileSync(path.join(env.proj, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2\n', 'speculative validation must NOT mutate main');

    // 4. Serialized confirmed process merges ready wt-q1 cleanly into main
    const proc = processMergeQueue(env.db, { confirmed: true, cleanup: true });
    assert.equal(proc.merged.length, 1);
    assert.equal(proc.merged[0].task_id, 'wt-q1');
    assert.equal(fs.readFileSync(path.join(env.proj, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1-from-wt1\nline2\n');
    assert.equal(listMergeQueue(env.db).find((q) => q.task_id === 'wt-q1').status, 'merged');

    // 5. Dashboard serves the studio entry and all its imports on the legacy asset path.
    for (const asset of ['studios.js', ...STUDIO_ASSETS]) {
      const response = await rawHttpRequest({ port, pathName: '/assets/' + asset, headers: { Host: '127.0.0.1:' + port } });
      assert.equal(response.status, 200, asset);
    }
    const badConfirm = await rawHttpRequest({
      port, method: 'POST', pathName: '/api/merge-queue/process', headers: hdrs,
      body: JSON.stringify({ confirmed: 'true' }),
    });
    assert.equal(badConfirm.status, 400);
  } finally {
    try { await server.shutdown({ drainMs: 500 }); } catch {}
    env.cleanup();
  }
});


test('v2.0: SEP-1865 MCP App Cockpit, DSH audit security fixes (IPv6 SSRF, sub-file skill drift, MQ TOCTOU), /api/statusline, /cockpit, HUD & 24-bit TUI', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1', port: 0,
    dispatchDeps: { workspaceRoot: env.ws, extraRoots: [env.wts], memoryDir: env.mem },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    // 1. SEP-1865 MCP Apps metadata, resources, and self-contained HTML cockpit
    assert.equal(TOOLS.length, 57);
    const cockpitTool = TOOLS.find((t) => t.name === 'collab_cockpit');
    assert.equal(cockpitTool._meta.ui.resourceUri, COCKPIT_RESOURCE_URI);
    assert.ok(cockpitTool._meta['com.google.antigravity/ui'].entrypoints.some((e) => e.type === 'aux_pane'));
    assert.ok(cockpitTool._meta['com.google.antigravity/ui'].entrypoints.some((e) => e.type === 'global'));
    const appOnly = TOOLS.find((t) => t.name === 'collab_cockpit_state');
    assert.deepEqual(appOnly._meta.ui.visibility, ['app']);
    assert.equal(MCP_APP_RESOURCES[0].mimeType, MCP_APP_MIME_TYPE);
    const appHtml = buildCockpitAppHtml();
    assert.ok(appHtml.includes('ui/initialize') && appHtml.includes('2026-01-26') && appHtml.includes('fleetCanvas'));
    const { Script } = await import('node:vm');
    const inlineScripts = [...appHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    assert.ok(inlineScripts.length >= 1, 'Cockpit HTML must include inline script');
    for (const sc of inlineScripts) new Script(sc, { filename: 'cockpit-inline.js' });
    const cockpitSnap = await handleToolCall(env.db, 'collab_cockpit', { tab: 'mcp' });
    assert.equal(cockpitSnap.initial_tab, 'mcp');
    const card = formatCyberHudCard(cockpitSnap);
    assert.ok(card.includes('CollabHub') && card.includes('Fleet'));

    // 2. DSH Audit #3: IPv6 bracket & IPv4-mapped IPv6 SSRF bypasses are blocked fail-closed
    await assert.rejects(() => assertSafeRemoteUrl('https://[::ffff:169.254.169.254]/mcp'), /SSRF guard/i);
    await assert.rejects(() => assertSafeRemoteUrl('https://[fd00::1]/mcp'), /SSRF guard/i);
    await assert.rejects(() => assertSafeRemoteUrl('https://[fe80::1]/mcp'), /SSRF guard/i);

    // 3. DSH Audit #5: Skills sub-file drift & sub-file secret detection
    const sA = path.join(env.dir, 'sk-a');
    const sB = path.join(env.dir, 'sk-b');
    fs.mkdirSync(path.join(sA, 'my-skill', 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(sB, 'my-skill', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(sA, 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nSame\n');
    fs.writeFileSync(path.join(sB, 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nSame\n');
    fs.writeFileSync(path.join(sA, 'my-skill', 'scripts', 'run.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(sB, 'my-skill', 'scripts', 'run.js'), 'console.log(2);\n');
    const skSnap = buildSkillsRulesSnapshot({
      projectDir: env.proj, workspaceRoot: env.ws,
      skillAdapters: [{ id: 'a', name: 'A', dirs: [sA] }, { id: 'b', name: 'B', dirs: [sB] }],
    });
    assert.equal(skSnap.skills[0].client_presence.b, 'drifted', 'Sub-file divergence must mark skill drifted');
    fs.writeFileSync(path.join(sA, 'my-skill', 'scripts', 'leak.txt'), 'token=sk-proj-1234567890abcdefghijklmnop\n');
    assert.throws(() => syncSkillAcrossClients(env.db, {
      skillName: 'my-skill', sourceClient: 'a', targetClients: ['b'], confirmed: false,
      skillAdapters: [{ id: 'a', name: 'A', dirs: [sA] }, { id: 'b', name: 'B', dirs: [sB] }],
    }), /inline secret/i);

    // 4. Dashboard compact /api/statusline & standalone /cockpit preview
    const sl = await rawHttpRequest({ port, pathName: '/api/statusline', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(sl.status, 200);
    assert.equal(sl.body.includes('\n'), false, '/api/statusline must return compact single-line JSON');
    const slJson = JSON.parse(sl.body);
    assert.equal(typeof slJson.health, 'number');
    const ck = await rawHttpRequest({ port, pathName: '/cockpit', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(ck.status, 200);
    assert.match(ck.body, /CollabHub/);

    // 5. Sub-100ms HUD (src/hud.mjs) & 24-bit Animated TUI (src/tui.mjs)
    assert.equal(detectColorSupport({ stream: { isTTY: true }, env: { NO_COLOR: '1', COLORTERM: 'truecolor' } }).level, 0);
    assert.equal(detectColorSupport({ stream: { isTTY: true }, env: { TERM: 'dumb' } }).level, 0);
    assert.equal(detectColorSupport({ stream: { isTTY: true }, env: { COLORTERM: 'truecolor' } }).level, 3);
    const t0 = performance.now();
    const hudSnap = collectHudSnapshot(env.db, { worktreeDir: env.wts });
    assert.ok(performance.now() - t0 < 200);
    const lineWide = renderStatusLine(hudSnap, { width: 120, colorLevel: 0, frame: 0, format: 'statusline' });
    const lineNarrow = renderStatusLine(hudSnap, { width: 60, colorLevel: 0, frame: 1, format: 'statusline' });
    assert.equal(lineWide.includes('\x1b['), false, 'colorLevel=0 must emit zero ANSI escapes');
    assert.ok(lineNarrow.length <= 65);
    const hudCard = renderStatusLine(hudSnap, { width: 72, colorLevel: 0, frame: 0, format: 'card' });
    assert.ok(hudCard.includes('COLLAB HUB') || hudCard.includes('CollabHub'));

    const tuiData = collectTuiData(env.db, { demo: true, projectDir: env.proj });
    assert.equal(TUI_TABS.length, 5);
    for (let tab = 0; tab < 5; tab += 1) {
      const frame = renderTuiFrame(tuiData, { tab, width: 100, height: 26, colorLevel: 0, frame: tab, selectedIndex: 0 });
      assert.equal(frame.split('\n').length, 26);
      assert.equal(frame.includes('\x1b['), false);
    }
  } finally {
    try { await server.shutdown({ drainMs: 500 }); } catch {}
    env.cleanup();
  }
});

test('v2.0.1: Codex P1 fixes (Meta-MCP app-only visibility guard, MQ CAS validator ownership, Skills bounded manifest, WSL RO DB & Shared Collab Room)', async () => {
  const env = makeTempEnv();
  const { openHubDbReadOnly } = await import('../src/db.mjs');
  const { createCollabRoom } = await import('../src/workspace-room.mjs');
  try {
    // 1. Meta-MCP hides visibility:["app"] from findMcpTools and blocks model callers via callMcpServerTool
    registerMcpServer(env.db, { id: 'vis-srv', name: 'Vis Server', transport: 'stdio', command: 'node', args: ['-v'] });
    const now = new Date().toISOString();
    env.db.prepare('UPDATE mcp_servers SET last_probe_ok = 1, last_probe_tools_count = 2, last_probe_tools_json = ?, updated_at = ? WHERE server_id = ?').run(
      JSON.stringify([
        { name: 'public_tool', description: 'Model callable', _meta: { ui: { resourceUri: 'ui://x/a.html', visibility: ['model', 'app'] } } },
        { name: 'secret_app_tool', description: 'App UI only', _meta: { ui: { visibility: ['app'] } } },
      ]),
      now,
      'vis-srv',
    );
    const modelHits = findMcpTools(env.db, { query: 'tool', serverId: 'vis-srv' });
    assert.deepEqual(modelHits.matches.map((m) => m.tool_name), ['public_tool']);
    const allHits = findMcpTools(env.db, { query: 'tool', serverId: 'vis-srv', includeAppOnly: true });
    assert.equal(allHits.matches.length, 2);
    await assert.rejects(() => callMcpServerTool(env.db, { serverId: 'vis-srv', toolName: 'secret_app_tool' }), /APP_ONLY_TOOL_FORBIDDEN/);

    // 2. Merge Queue CAS: stale validator cannot overwrite an in-flight 'validating' row
    env.db.prepare(`
      INSERT INTO worktrees (task_id, member, repo_dir, worktree_path, wsl_path, branch_name, base_ref, state, created_at, updated_at)
      VALUES ('t-cas', 'dsh', ?, ?, ?, 'collab/t-cas', 'main', 'active', ?, ?)
    `).run(env.proj, env.proj, env.proj, now, now);
    env.db.prepare(`
      INSERT INTO merge_queue (task_id, repo_dir, branch_name, base_ref, head_sha, priority, status, updated_at, created_at)
      VALUES ('t-cas', ?, 'collab/t-cas', 'main', 'deadbeef', 100, 'validating', ?, ?)
    `).run(env.proj, now, now);
    const mqVal = validateMergeQueue(env.db);
    assert.equal(mqVal.queue.find((q) => q.task_id === 't-cas')?.status, 'validating', 'Validator must never touch in-flight validating claim');

    // 3. Skills sync refuses directories exceeding MAX_SKILL_FILES (60) fail-closed
    const sOver = path.join(env.dir, 'sk-over');
    const sDst = path.join(env.dir, 'sk-dst');
    fs.mkdirSync(path.join(sOver, 'huge-skill'), { recursive: true });
    fs.writeFileSync(path.join(sOver, 'huge-skill', 'SKILL.md'), '---\nname: huge-skill\n---\nHi\n');
    for (let i = 0; i < 65; i += 1) {
      fs.writeFileSync(path.join(sOver, 'huge-skill', `f${i}.txt`), `ok ${i}\n`);
    }
    assert.throws(() => syncSkillAcrossClients(env.db, {
      skillName: 'huge-skill', sourceClient: 'a', targetClients: ['b'], confirmed: false,
      skillAdapters: [{ id: 'a', name: 'A', dirs: [sOver] }, { id: 'b', name: 'B', dirs: [sDst] }],
    }), /MAX_SKILL_FILES/);

    // 4. openHubDbReadOnly opens existing SQLite DB cleanly without write pragmas
    const roDb = openHubDbReadOnly(path.join(env.dir, 'hub.db'));
    assert.ok(roDb.prepare('SELECT COUNT(*) AS c FROM mcp_servers').get().c >= 1);
    roDb.close();

    // 5. Shared Collab Room: dry-run preview, path-jail validation, and confirmed creation
    await assert.rejects(() => createCollabRoom(env.db, { name: '../escape', workspaceRoot: env.ws }), /Invalid room name/);
    const dry = await createCollabRoom(env.db, {
      name: 'sprint-alpha', goal: 'Joint audit', workspaceRoot: env.ws, confirmed: false,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    assert.equal(dry.dry_run, true);
    assert.equal(fs.existsSync(dry.room_dir), false);
    const created = await createCollabRoom(env.db, {
      name: 'sprint-alpha', goal: 'Joint audit', workspaceRoot: env.ws, confirmed: true,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    assert.equal(created.dry_run, false);
    assert.equal(created.git_initialized, true);
    assert.ok(fs.existsSync(path.join(created.room_dir, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(created.room_dir, 'CLAUDE.md')));
    assert.ok(fs.existsSync(path.join(created.room_dir, 'COLLAB-ROOM.md')));
    assert.ok(fs.existsSync(path.join(created.room_dir, 'CLAIMS.md')));
    assert.ok(fs.existsSync(path.join(created.room_dir, 'ROOM-LOG.md')));
    assert.ok(fs.existsSync(path.join(created.room_dir, 'inbox')));
    assert.match(fs.readFileSync(path.join(created.room_dir, 'CLAUDE.md'), 'utf8'), /@AGENTS\.md/);
  } finally {
    env.cleanup();
  }
});

test('v2.1.0: 5-agent adversarial fixes (DNS loopback SSRF, Meta-MCP cache-miss visibility, MQ MERGE_IN_FLIGHT, UTF-16 secret scan, AbortSignal, RO null DB, piped ANSI HUD & Cockpit picker)', async () => {
  const env = makeTempEnv();
  const { openHubDbReadOnly } = await import('../src/db.mjs');
  const { createCollabRoom } = await import('../src/workspace-room.mjs');
  try {
    // 1. Remote hostname cannot bypass via IPv4-mapped loopback or CGNAT; explicit loopback stays allowed
    await assert.rejects(() => assertSafeRemoteUrl('https://[::ffff:127.0.0.1]/mcp'), /SSRF guard/i);
    await assert.rejects(() => assertSafeRemoteUrl('https://100.64.0.1/mcp'), /SSRF guard/i);
    const localOk = await assertSafeRemoteUrl('http://127.0.0.1:5291/mail');
    assert.equal(localOk.host, '127.0.0.1');

    // 2. Meta-MCP fails closed when tool cache is missing/empty (live probes and rejects missing/app-only tools)
    const fakeMcpScript = path.join(env.dir, 'fake-app-mcp.mjs');
    fs.writeFileSync(fakeMcpScript, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'fake' } } }) + '\\n');
        else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ui_secret', _meta: { ui: { visibility: ['app'] } } }] } }) + '\\n');
      });
    `);
    registerMcpServer(env.db, { id: 'uncached-srv', name: 'Uncached Server', transport: 'stdio', command: process.execPath, args: [fakeMcpScript] });
    await assert.rejects(() => callMcpServerTool(env.db, { serverId: 'uncached-srv', toolName: 'ui_secret' }), /APP_ONLY_TOOL_FORBIDDEN/);
    await assert.rejects(() => callMcpServerTool(env.db, { serverId: 'uncached-srv', toolName: 'nonexistent' }), /TOOL_NOT_FOUND/);

    // 3. Merge Queue blocks re-enqueue & removal while status === 'validating'
    const now = new Date().toISOString();
    env.db.prepare(`
      INSERT INTO worktrees (task_id, member, repo_dir, worktree_path, wsl_path, branch_name, base_ref, state, created_at, updated_at)
      VALUES ('t-lock', 'dsh', ?, ?, ?, 'collab/t-lock', 'main', 'active', ?, ?)
    `).run(env.proj, env.proj, env.proj, now, now);
    env.db.prepare(`
      INSERT INTO merge_queue (task_id, repo_dir, branch_name, base_ref, head_sha, priority, status, updated_at, created_at)
      VALUES ('t-lock', ?, 'collab/t-lock', 'main', 'deadbeef', 100, 'validating', ?, ?)
    `).run(env.proj, now, now);
    assert.throws(() => enqueueMergeQueue(env.db, { taskId: 't-lock' }), /MERGE_IN_FLIGHT/);
    assert.throws(() => removeMergeQueueItem(env.db, { taskId: 't-lock' }), /MERGE_IN_FLIGHT/);

    // 4. UTF-16LE secret in skill sub-file is caught despite NUL bytes
    const sUtf16 = path.join(env.dir, 'sk-u16');
    const sUtf16Dst = path.join(env.dir, 'sk-u16-dst');
    fs.mkdirSync(path.join(sUtf16, 'u16-skill'), { recursive: true });
    fs.writeFileSync(path.join(sUtf16, 'u16-skill', 'SKILL.md'), '---\nname: u16-skill\n---\nClean\n');
    const u16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('token=sk-proj-1234567890abcdefghijklmnop', 'utf16le')]);
    fs.writeFileSync(path.join(sUtf16, 'u16-skill', 'secret.txt'), u16Buf);
    assert.throws(() => syncSkillAcrossClients(env.db, {
      skillName: 'u16-skill', sourceClient: 'a', targetClients: ['b'], confirmed: false,
      skillAdapters: [{ id: 'a', name: 'A', dirs: [sUtf16] }, { id: 'b', name: 'B', dirs: [sUtf16Dst] }],
    }), /inline secret/i);

    // 5. handleToolCall honors AbortSignal immediately
    await assert.rejects(() => handleToolCall(env.db, 'collab_roster', {}, { signal: AbortSignal.abort(new Error('CANCELLED_TEST')) }), /CANCELLED_TEST/);

    // 6. openHubDbReadOnly returns null on missing DB without creating files
    const missingDbPath = path.join(env.dir, 'never-created', 'hub.db');
    assert.equal(openHubDbReadOnly(missingDbPath), null);
    assert.equal(fs.existsSync(path.dirname(missingDbPath)), false);

    // 7. Piped Claude Code statusLine keeps ANSI colors unless NO_COLOR is set
    assert.ok(detectColorSupport({ stream: { isTTY: false }, env: {}, allowPipedAnsi: true }).level >= 1);
    assert.equal(detectColorSupport({ stream: { isTTY: false }, env: { NO_COLOR: '1' }, allowPipedAnsi: true }).level, 0);

    // 8. Cockpit HTML includes project picker, double-click guard, standalone Poll/Cancel/Skill routes & valid JS
    const cockpitHtml = buildCockpitAppHtml();
    assert.ok(cockpitHtml.includes('id="qdProject"') && cockpitHtml.includes('dispatchInFlight') && cockpitHtml.includes('/api/tasks/poll'));
    const { Script } = await import('node:vm');
    for (const m of cockpitHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) new Script(m[1]);

    // 9. Shared Room rejects symlink/directory outside jail & returns per-file dry-run plan
    const dryPlan = await createCollabRoom(env.db, {
      name: 'sprint-alpha', workspaceRoot: env.ws, confirmed: false,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    assert.ok(Array.isArray(dryPlan.files_plan) && dryPlan.files_plan.some((f) => f.file === 'CLAIMS.md' && f.action === 'write'));
  } finally {
    env.cleanup();
  }
});

test('v2.2.0: Living Shared Rooms dual-layer leases, Artifact Vault, Handoff Pack, Consensus veto, Budgets, Triggers, Heartbeat, Stale Reconcile, i18n.js & 6-Tab Cockpit', async () => {
  const env = makeTempEnv();
  const server = createDashboardServer(env.db, {
    host: '127.0.0.1',
    port: 0,
    worktreeRoot: env.wts,
    memoryDir: env.mem,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1. Living Shared Room dual-layer leases + inbox promotion
    const roomRes = await createCollabRoom(env.db, {
      name: 'room-v22',
      goal: 'Ship v2.2.0 safely',
      createGitRepo: false,
      workspaceRoot: env.ws,
      confirmed: true,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    assert.equal(roomRes.ok, true);
    assert.ok(fs.existsSync(path.join(roomRes.room_dir, 'CLAIMS.md')));
    assert.ok(fs.existsSync(path.join(roomRes.room_dir, 'ROOM-LOG.md')));

    const claim1 = claimRoomPath(env.db, { roomId: roomRes.room_id, pathGlob: 'src/api/*', ownerAgent: 'codex', ttlMinutes: 20 });
    assert.equal(claim1.status, 'active');
    assert.throws(() => claimRoomPath(env.db, { roomId: roomRes.room_id, pathGlob: 'src/api/routes.mjs', ownerAgent: 'claude' }), /CLAIM_CONFLICT/);
    const renewed = renewRoomClaim(env.db, { claimId: claim1.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
    assert.equal(renewed.status, 'active');
    const claimsMd = fs.readFileSync(path.join(roomRes.room_dir, 'CLAIMS.md'), 'utf8');
    assert.match(claimsMd, /src\/api\/\*/);
    assert.match(claimsMd, /codex/);

    // Stage file into inbox/codex and reject secret, reject conflict for claude, allow confirmed codex promote
    const codexInbox = path.join(roomRes.room_dir, 'inbox', 'codex');
    fs.mkdirSync(codexInbox, { recursive: true });
    fs.writeFileSync(path.join(codexInbox, 'clean.md'), '# Clean Deliverable\nReady for merge.\n');
    fs.writeFileSync(path.join(codexInbox, 'leak.md'), 'token=sk-proj-1234567890abcdefghijklmnop\n');
    assert.throws(() => promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'codex', relPath: 'leak.md', destRelPath: 'src/api/leak.md', confirmed: true }), /inline secret/i);

    const claudeInbox = path.join(roomRes.room_dir, 'inbox', 'claude');
    fs.mkdirSync(claudeInbox, { recursive: true });
    fs.writeFileSync(path.join(claudeInbox, 'overlap.md'), 'blocked by codex claim');
    assert.throws(() => promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'claude', relPath: 'overlap.md', destRelPath: 'src/api/overlap.md', confirmed: true }), /CLAIM_CONFLICT/);

    const dryProm = promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'codex', relPath: 'clean.md', destRelPath: 'src/api/clean.md', confirmed: false });
    assert.equal(dryProm.dry_run, true);
    const liveProm = promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'codex', relPath: 'clean.md', destRelPath: 'src/api/clean.md', confirmed: true });
    assert.equal(liveProm.dry_run, false);
    assert.ok(fs.existsSync(path.join(roomRes.room_dir, 'src', 'api', 'clean.md')));
    // Missing/wrong owner_agent rejected on renew/release
    assert.throws(() => renewRoomClaim(env.db, { claimId: claim1.claim_id }), /owner_agent is required/i);
    assert.throws(() => releaseRoomClaim(env.db, { claimId: claim1.claim_id, ownerAgent: 'claude' }), /CLAIM_CONFLICT/);
    releaseRoomClaim(env.db, { claimId: claim1.claim_id, ownerAgent: 'codex' });
    env.db.prepare("UPDATE room_claims SET lease_expires_at = '2020-01-01T00:00:00.000Z', status = 'active' WHERE claim_id = ?").run(claim1.claim_id);
    const recClaims = reconcileStaleClaimsInAllRooms(env.db);
    assert.equal(recClaims.expired, 1);

    // 2. Shared Artifact Vault (redaction of API keys + PEM private keys)
    const art = putArtifact(env.db, {
      roomId: roomRes.room_id,
      name: 'audit.md',
      content: 'Key sk-proj-1234567890abcdefghijklmnop ok\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----\n',
      author: 'muse',
    });
    assert.equal(art.secrets_redacted, true);
    const gotArt = getArtifact(env.db, art.artifact_id);
    assert.match(gotArt.content, /\[REDACTED_KEY\]/);
    assert.match(gotArt.content, /\[REDACTED_PRIVATE_KEY\]/);
    assert.equal(gotArt.content.includes('sk-proj-'), false);
    assert.equal(gotArt.content.includes('BEGIN RSA PRIVATE KEY'), false);
    assert.equal(listArtifacts(env.db, { roomId: roomRes.room_id }).length, 1);

    // 3. Context Handoff Pack & project jail enforcement
    assert.throws(() => buildHandoffPack(env.db, { projectDir: path.join(env.dir, 'outside-jail'), workspaceRoot: env.ws, extraRoots: [env.wts] }));
    const pack = buildHandoffPack(env.db, { projectDir: env.proj, roomId: roomRes.room_id, targetMember: 'claude', saveArtifact: true, workspaceRoot: env.ws, extraRoots: [env.wts] });
    assert.ok(pack.bytes > 80 && pack.artifact?.artifact_id);
    assert.match(pack.markdown, /room-v22/);

    // 4. Multi-Agent Consensus with P0 blocker veto & string auto_dispatch rejection
    await assert.rejects(() => handleToolCall(env.db, 'collab_consensus', { action: 'create', topic: 'bad bool', auto_dispatch: 'false' }), /strict boolean/i);
    const { round } = await createConsensusRound(env.db, { roomId: roomRes.room_id, topic: 'Approve v2.2 release?', members: ['agy', 'codex', 'claude', 'muse'] });
    recordConsensusVote(env.db, { roundId: round.round_id, member: 'agy', stance: 'approve', confidence: 0.95 });
    recordConsensusVote(env.db, { roundId: round.round_id, member: 'codex', stance: 'approve', confidence: 0.9, blockers: ['P0: fix leak'] });
    const synth = synthesizeConsensus(env.db, round.round_id);
    assert.equal(synth.status, 'synthesized');
    assert.equal(synth.verdict.decision, 'needs_modification');
    assert.equal(synth.verdict.hard_blockers.length, 1);

    // 5. Budget Guardrail blocks over-quota call limit AND total_tokens usage
    setBudgetPolicy(env.db, { policyId: 'bud_tok', scopeType: 'agent', scopeId: 'dsh', dailyTokenLimit: 100, onExceed: 'block' });
    const oldIso = new Date().toISOString();
    env.db.prepare(`INSERT INTO tasks (task_id, member, role, channel, project_dir, title, prompt, state, evidence_json, created_at, updated_at, completed_at) VALUES ('bud_t1', 'dsh', 'reviewer', 'dsh-baton', ?, 't', 'p', 'completed', ?, ?, ?, ?)`).run(
      env.proj, JSON.stringify({ model: 'm', usage: { total_tokens: 500 } }), oldIso, oldIso, oldIso,
    );
    const bEval = evaluateBudget(env.db, { member: 'dsh', projectDir: env.proj });
    assert.equal(bEval.action, 'block');
    await assert.rejects(
      () => dispatchBackgroundTask(env.db, { member: 'dsh', role: 'reviewer', projectDir: env.proj, title: 'blocked', prompt: 'blocked' }, { workspaceRoot: env.ws, extraRoots: [env.wts] }),
      /BUDGET_EXCEEDED/,
    );
    deleteBudgetPolicy(env.db, 'bud_tok');

    // 6. Safe Triggers allowlist + 60s min clamp + runTriggerNow
    assert.throws(() => saveTrigger(env.db, { name: 'bad', action: 'shell_exec' }), /Disallowed trigger action/);
    const trg = saveTrigger(env.db, { name: 'Health Check', action: 'self_check', intervalSec: 5 });
    assert.equal(trg.interval_sec, 60);
    const trgRun = runTriggerNow(env.db, trg.trigger_id);
    assert.equal(trgRun.status, 'ok');
    assert.ok(listTriggers(env.db).length >= 1);

    // 7. Passive Desktop Heartbeat + Batch Stale Task Reconcile (age cutoff + empty taskIds safety)
    assert.equal(touchPassiveDesktopHeartbeat(env.db, 'codex', 'Codex Desktop'), true);
    assert.equal(touchPassiveDesktopHeartbeat(env.db, 'codex', 'Codex Desktop'), false); // throttled 60s
    const staleAt = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const freshAt = new Date().toISOString();
    env.db.prepare(`INSERT INTO tasks (task_id, member, role, channel, project_dir, title, prompt, state, created_at, updated_at) VALUES ('stale_t1', 'muse', 'reviewer', 'muse-tailnet', ?, 'old', 'old', 'needs_input', ?, ?)`).run(env.proj, staleAt, staleAt);
    env.db.prepare(`INSERT INTO tasks (task_id, member, role, channel, project_dir, title, prompt, state, created_at, updated_at) VALUES ('fresh_t1', 'muse', 'reviewer', 'muse-tailnet', ?, 'live', 'live', 'needs_input', ?, ?)`).run(env.proj, freshAt, freshAt);
    const emptyStale = reconcileStaleTasks(env.db, { taskIds: [], confirmed: true });
    assert.equal(emptyStale.reconciled_count, 0);
    const dryStale = reconcileStaleTasks(env.db, { confirmed: false });
    assert.ok(dryStale.count === 1 && dryStale.candidates[0].task_id === 'stale_t1');
    const doneStale = reconcileStaleTasks(env.db, { taskIds: ['stale_t1'], resolution: 'cancelled', confirmed: true });
    assert.equal(doneStale.reconciled_count, 1);
    assert.equal(env.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('fresh_t1').state, 'needs_input');

    // 8. Modular public/i18n.js + HTTP allowlist + 6-Tab Cockpit HTML & vm.Script + terminal escape sanitizer
    assert.equal(sanitizeTerminalText('ok\x1b]52;c;AAAA\x07\x1b[2J!'), 'ok!');
    assert.equal(env.db.prepare('PRAGMA user_version').get().user_version, 320);
    assert.ok(I18N.en && I18N.zh && I18N.en['brand.upgrade'].includes('MCP tools'));
    assert.equal(typeof collectHudSnapshot(env.db).rooms?.active_claims, 'number');
    const tuiSnap = collectTuiData(env.db);
    assert.ok(Array.isArray(tuiSnap.agents) && tuiSnap.rooms?.available === true);
    const i18nResp = await fetch(`${baseUrl}/assets/i18n.js`);
    assert.equal(i18nResp.status, 200);
    const roomsResp = await fetch(`${baseUrl}/api/rooms`);
    assert.equal(roomsResp.status, 200);
    const cockpitHtml = buildCockpitAppHtml();
    assert.ok(
      cockpitHtml.includes('data-tab="rooms"')
      && cockpitHtml.includes('id="btnMcpImportAll"')
      && cockpitHtml.includes('id="btnTdLogs"')
      && cockpitHtml.includes('id="btnMqProcess"')
      && cockpitHtml.includes('qdProj.options')
      && cockpitHtml.includes('Confirm Room?')
      && cockpitHtml.includes('task_ids: idsToClean'),
    );
    const { Script } = await import('node:vm');
    for (const m of cockpitHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) new Script(m[1]);
    deleteArtifact(env.db, art.artifact_id);
    assert.ok(pruneExpiredArtifacts(env.db).checked_at);
  } finally {
    await server.shutdown();
    env.cleanup();
  }
});
