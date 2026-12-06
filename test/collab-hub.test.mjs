import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { APP_VERSION, assertValidGitRef, assertValidTaskId, resolveProjectDir, toWslPath } from '../src/config.mjs';
import {
  clearMemberCooldown, getMemberStatuses, isProcessAlive, openHubDb, openHubDbReadOnly,
  pruneRetentionTables, setMemberCooldown, touchPassiveDesktopHeartbeat, upsertMemberStatus,
} from '../src/db.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from '../src/artifacts.mjs';
import { deleteBudgetPolicy, evaluateBudget, setBudgetPolicy } from '../src/budget.mjs';
import { createConsensusRound, recordConsensusVote, synthesizeConsensus } from '../src/consensus.mjs';
import { buildHandoffPack } from '../src/handoff-pack.mjs';
import { saveTrigger, listTriggers, runTriggerNow } from '../src/triggers.mjs';
import {
  claimRoomPath, createCollabRoom, promoteInboxFile,
  reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim,
} from '../src/workspace-room.mjs';
import { I18N } from '../public/i18n.js';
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
import { planDispatch } from '../src/prober.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from '../src/recipes.mjs';
import { listAgents, probeCustomAgent, registerAgent, removeAgent } from '../src/registry.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson } from '../src/self-improve.mjs';
import { buildSkillsRulesSnapshot, syncRuleAcrossTargets, syncSkillAcrossClients } from '../src/skills-hub.mjs';
import { computeAgentTelemetry } from '../src/telemetry.mjs';
import { convertDocToMd, getToolkitStatus, packRepoRepomix, runBeads, searchAstGrep } from '../src/toolkit.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from '../src/workflows.mjs';
import { createWorktree, mergeWorktree, reviewWorktree, verifyWorktree } from '../src/worktree.mjs';
import {
  NOOP_DISCOVER_DEPS, gitCommitFiles, gitExec, initGitRepo, insertTask, insertWorktree,
  readSseUntil, registerNodeCli, withDashboard, withTempEnv, writeFiles,
} from './shared-test-kit.mjs';

const withEnvDashboard = (optsOrFn, maybeFn) => withTempEnv(async (env) => {
  const [optsFn, fn] = typeof optsOrFn === 'function' ? [() => ({}), optsOrFn] : [optsOrFn, maybeFn];
  const extra = typeof optsFn === 'function' ? optsFn(env) : optsFn;
  return withDashboard(env.db, { dispatchDeps: env.deps, ...extra }, (api) => fn(env, api));
});

function insertValidatingMq(db, taskId, proj) {
  const now = new Date().toISOString();
  insertWorktree(db, { taskId, repoDir: proj, branchName: `collab/${taskId}`, member: 'dsh', now });
  db.prepare(`
    INSERT INTO merge_queue (task_id, repo_dir, branch_name, base_ref, head_sha, priority, status, updated_at, created_at)
    VALUES (?, ?, ?, 'main', 'deadbeef', 100, 'validating', ?, ?)
  `).run(taskId, proj, `collab/${taskId}`, now, now);
}

function writeMockMcpScript(filePath, toolsJson, onCallBody = '') {
  fs.writeFileSync(filePath, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');
  else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: ${toolsJson} } }) + '\\n');
  ${onCallBody}
});
`, 'utf8');
}

function assertInlineScriptsValid(html, filename = 'cockpit-inline.js') {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length >= 1, 'Cockpit HTML must include inline script');
  for (const sc of scripts) new vm.Script(sc, { filename });
}

test('C1: task_id path traversal and route injection are rejected everywhere', async () => {
  for (const bad of ['x/../../../../Windows/Temp/p', '../secret', 'a\\b']) {
    assert.throws(() => assertValidTaskId(bad), /Invalid task_id/);
  }
  await withTempEnv(async (env) => {
    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'x/../../../evil', member: 'muse', role: 'reviewer', projectDir: env.proj, prompt: 'test',
    }, { ...env.wsDeps, payloadDir: env.payloads }), /Invalid task_id/);
  });
});

test('C2: Dashboard blocks DNS rebinding (421), cross-site POST/CSRF (403), invalid member (400), and >64KB body (413)', () =>
  withEnvDashboard({}, async (_env, { req, get, post }) => {
    assert.equal((await req({ pathName: '/api/overview', headers: { Host: 'attacker.example' } })).status, 421);
    assert.equal((await req({ method: 'POST', pathName: '/api/cooldown/clear', headers: { 'Content-Type': 'text/plain' }, body: '{"member":"claude"}' })).status, 403);
    assert.equal((await post('/api/cooldown/clear', { member: 'claude' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('/api/cooldown/clear', { member: '../../etc/passwd' })).status, 400);
    assert.equal((await post('/api/cooldown/clear', { member: 'claude', pad: 'A'.repeat(70 * 1024) })).status, 413);

    const ok = await get('/api/overview');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['x-frame-options'], 'DENY');
    assert.equal(ok.headers['cache-control'], 'no-store');
  }));

test('H1 + M1 + M4: Worktree path is dispatch-compatible, blocks base_ref injection, checks base branch on merge', () => withTempEnv(async (env) => {
  for (const badRef of ['--output=/tmp/pwn', 'main..evil']) assert.throws(() => assertValidGitRef(badRef), /Unsafe or invalid git ref/);
  initGitRepo(env.proj, { 'README.md': 'hello\n' });

  assert.throws(() => createWorktree(env.db, {
    repoDir: env.proj, taskId: 'wt-bad', member: 'codex', baseRef: '--output=/tmp/PWN', worktreeRoot: env.wts, workspaceRoot: env.ws,
  }), /Unsafe or invalid git ref/);

  const wt = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-1', member: 'dsh', worktreeRoot: env.wts, workspaceRoot: env.ws });
  assert.equal(wt.branch_name, 'collab/dsh/wt-1');

  const dispatched = await dispatchBackgroundTask(env.db, {
    taskId: 'dsh-in-wt-1', member: 'dsh', role: 'implementer', projectDir: env.proj,
    worktreePath: wt.worktree_path, branchName: wt.branch_name, prompt: 'Edit inside isolated worktree',
  }, { ...env.wsDeps, callBaton: async () => ({ run_id: 'hrun-wt-1', session_id: 'sess-wt-1' }) });
  assert.equal(dispatched.state, 'running');
  assert.equal(dispatched.project_dir.toLowerCase(), fs.realpathSync(wt.worktree_path).toLowerCase());

  gitCommitFiles(wt.worktree_path, { 'feature.txt': 'isolated work\n' }, 'add feature');
  const rev = reviewWorktree(env.db, { taskId: 'wt-1' });
  assert.equal(rev.commits.length, 1);
  assert.match(rev.diff_preview, /isolated work/);

  // Sneak an unreviewed commit after review -> merge MUST refuse until re-reviewed.
  gitCommitFiles(wt.worktree_path, { 'sneaky.txt': 'unreviewed\n' }, 'sneaky commit');
  assert.throws(() => mergeWorktree(env.db, { taskId: 'wt-1', confirmed: true }), /HEAD changed after review/i);
  assert.equal(reviewWorktree(env.db, { taskId: 'wt-1' }).commits.length, 2);

  gitExec(env.proj, ['checkout', '-b', 'other-branch']);
  assert.throws(() => mergeWorktree(env.db, { taskId: 'wt-1', confirmed: true }), /expected base_ref "main"/i);
  gitExec(env.proj, ['checkout', 'main']);

  assert.throws(() => mergeWorktree(env.db, { taskId: 'wt-1', confirmed: false }), /confirmed=true/i);
  const merged = mergeWorktree(env.db, { taskId: 'wt-1', confirmed: true, cleanup: true });
  assert.equal(merged.merged, true);
  assert.equal(merged.cleaned, true);
  assert.ok(fs.existsSync(path.join(env.proj, 'feature.txt')));
}));

test('H2: Crash self-healing for Muse (/mappings) & Claude (uuidv5), plus explicit DSH reconcile', () => withTempEnv(async (env) => {
  insertTask(env.db, { taskId: 'muse-crash-1', projectDir: env.proj, member: 'muse', role: 'reviewer', channel: 'muse-tailnet', state: 'dispatching' });
  const recoveredMuse = await pollBackgroundTask(env.db, 'muse-crash-1', { waitSec: 0 }, {
    runMuseOperator: async (method, route) => (method === 'GET' && route === '/mappings/muse-crash-1'
      ? { ok: true, http_status: 200, result: { task_id: 'muse-crash-1', request_id: 'muse-rec-99' } }
      : { ok: true, http_status: 200, result: { task_id: 'muse-crash-1', request_id: 'muse-rec-99', upstream: { status: 'claimed', request: { id: 'muse-rec-99', from: 'workswarm', to: 'muse' } } } }),
  });
  assert.equal(recoveredMuse.external_id, 'muse-rec-99');
  assert.equal(recoveredMuse.state, 'running');

  insertTask(env.db, { taskId: 'dsh-crash-1', projectDir: env.proj, member: 'dsh', role: 'tester', channel: 'dsh-baton', state: 'dispatching' });
  const uncertainDsh = await pollBackgroundTask(env.db, 'dsh-crash-1', { waitSec: 0 });
  assert.equal(uncertainDsh.state, 'uncertain');
  assert.equal(uncertainDsh.error_code, 'DSH_RECONCILE_REQUIRED');

  const attached = reconcileTask(env.db, { taskId: 'dsh-crash-1', externalId: 'hrun-recovered-1', state: 'running', note: 'Recovered from dsh_list_sessions' });
  assert.equal(attached.external_id, 'hrun-recovered-1');
  assert.equal(attached.state, 'running');
}));

test('H3 + Codex terminal regression guard: no cross-member handoff hijacking and slow poll cannot regress completed', () => withTempEnv(async (env) => {
  assert.throws(() => recordNativeHandoff(env.db, {
    taskId: 'forged-muse', member: 'muse', role: 'reviewer', projectDir: env.proj, state: 'completed', resultText: 'FAKE',
  }), /Invalid member/);

  const dshTask = await dispatchBackgroundTask(env.db, {
    taskId: 'dsh-race-1', member: 'dsh', role: 'tester', projectDir: env.proj, prompt: 'test',
  }, { ...env.wsDeps, callBaton: async () => ({ run_id: 'hrun-r1', session_id: 's1' }) });
  assert.equal(dshTask.state, 'running');
  assert.throws(() => recordNativeHandoff(env.db, { taskId: 'dsh-race-1', member: 'claude', role: 'reviewer', state: 'completed', resultText: 'HIJACK' }), /cross-member\/cross-channel/i);

  let resolveSlow;
  const slowPoll = pollBackgroundTask(env.db, 'dsh-race-1', { waitSec: 0 }, { callBaton: () => new Promise((r) => { resolveSlow = r; }) });
  const fastDone = await pollBackgroundTask(env.db, 'dsh-race-1', { waitSec: 0 }, { callBaton: async () => ({ state: 'completed', session_id: 's1', final_text: 'REAL-VERIFIED' }) });
  assert.equal(fastDone.state, 'completed');
  resolveSlow({ state: 'running', session_id: 's1' });
  await slowPoll;

  const afterRace = env.db.prepare('SELECT state, result_text FROM tasks WHERE task_id = ?').get('dsh-race-1');
  assert.equal(afterRace.state, 'completed');
  assert.equal(afterRace.result_text, 'REAL-VERIFIED');

  recordNativeHandoff(env.db, { taskId: 'nat-done-1', member: 'codex', role: 'implementer', projectDir: env.proj, state: 'completed', resultText: 'DONE' }, env.wsDeps);
  assert.throws(() => recordNativeHandoff(env.db, { taskId: 'nat-done-1', member: 'codex', role: 'implementer', state: 'dispatched' }, env.wsDeps), /terminal state=completed/i);
}));

test('H4 + Per-channel Claude 429 cooldown + diagnostic shape detection', () => withTempEnv(async (env) => {
  assert.equal(planDispatch(env.db, { role: 'researcher' }).recommended, null);

  const oldTime = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  env.db.prepare("UPDATE member_status SET channel='desktop-native', state='online', checked_at=? WHERE member='codex'").run(oldTime);
  const codexStatus = getMemberStatuses(env.db, { desktopTtlMs: 5 * 60 * 1000 }).find((m) => m.member === 'codex');
  assert.equal(codexStatus.state, 'stale');
  assert.equal(codexStatus.is_stale, true);

  const reqId = uuidv5Url('collab-hub-claude-cli:cl-diag-1');
  insertTask(env.db, { taskId: 'cl-diag-1', projectDir: env.proj, member: 'claude', role: 'reviewer', channel: 'claude-cli', state: 'running', externalId: reqId });
  const failed = await pollBackgroundTask(env.db, 'cl-diag-1', { waitSec: 0 }, {
    callClaudeWorker: async () => ({
      requestId: reqId, agent: 'claude', surface: 'background-cli', status: 'failed', sent: true, deliveryState: 'sent',
      sessionId: 'real-s', output: '', outputTruncated: false,
      diagnostic: { code: 'CLAUDE_CLI_RATE_LIMIT', reason: 'Resource has been exhausted', retrySafe: false },
    }),
  });
  assert.equal(failed.error_code, 'CLAUDE_UPSTREAM_429');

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
}));

test('H5: callBatonTool rejects cleanly on spawn ENOENT without crashing process', async () => {
  await assert.rejects(() => callBatonTool('dsh_status', {}, {
    nodeExe: 'C:\\definitely-nonexistent-node-binary-99999.exe', launcher: 'D:\\nonexistent.cjs', timeoutMs: 2000,
  }), /Baton spawn error/i);
});

test('Muse outer identity verification, monotonic generation, ACK-only rejection, and payload cleanup', async () => {
  assert.equal(canonicalGoJson({ b: '<&>', a: 1 }), '{"a":1,"b":"\\u003c\\u0026\\u003e"}');
  await withTempEnv(async (env) => {
    const task = await dispatchBackgroundTask(env.db, {
      taskId: 'muse-strict-1', member: 'muse', role: 'reviewer', projectDir: env.proj, prompt: 'Review',
    }, {
      ...env.wsDeps, payloadDir: env.payloads,
      runMuseOperator: async (method, route) => (method === 'GET' && route === '/mappings/muse-strict-1'
        ? { ok: false, http_status: 404, result: { error: 'mapping_not_found', task_id: 'muse-strict-1' } }
        : { ok: true, http_status: 201, result: { request_id: 'mreq-1', state: 'queued' } }),
    });
    assert.equal(task.external_id, 'mreq-1');
    assert.equal(fs.existsSync(path.join(env.payloads, 'muse-muse-strict-1.json')), false);

    const badOuter = await pollBackgroundTask(env.db, 'muse-strict-1', { waitSec: 0 }, {
      runMuseOperator: async () => ({ ok: true, http_status: 200, result: { task_id: 'OTHER', request_id: 'WRONG', upstream: { status: 'answered' } } }),
    });
    assert.equal(badOuter.state, 'uncertain');
    assert.equal(badOuter.error_code, 'MUSE_IDENTITY_MISMATCH');

    const okDone = await pollBackgroundTask(env.db, 'muse-strict-1', { waitSec: 0 }, {
      runMuseOperator: async () => ({
        ok: true, http_status: 200,
        result: {
          task_id: 'muse-strict-1', request_id: 'mreq-1',
          upstream: {
            status: 'answered', request: { id: 'mreq-1', from: 'workswarm', to: 'muse' },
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
  });
});

test('M6 + M8 + Batch poll: atomic Chinese memory, multi-line SSE framing, and 57 MCP tools', async () => {
  assert.equal(TOOLS.length, 57);
  const sse = parseSseEvents('event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":1}\n\ndata: {"id":2}\n\n');
  assert.equal(sse.length, 2);
  assert.deepEqual(JSON.parse(sse[0]), { jsonrpc: '2.0', id: 1 });

  await withTempEnv(async (env) => {
    writeMemoryNote(env.db, {
      project: 'money-ops', title: '闲鱼客服防混售架构决策', tags: ['闲鱼', '429冷却'],
      content: '采用 Worktree 隔离和按通道冷却，避免多 Agent 并发冲突。', memoryDir: env.mem,
    });
    assert.equal(searchMemoryNotes(env.db, { query: '防混售', project: 'money-ops' }).length, 1);

    await dispatchBackgroundTask(env.db, {
      taskId: 'b-dsh-1', batchId: 'batch-alpha', member: 'dsh', role: 'tester', projectDir: env.proj, prompt: 't1',
    }, { ...env.wsDeps, callBaton: async () => ({ run_id: 'hrun-b1', session_id: 's1' }) });
    const batchRes = await pollBatchTasks(env.db, { batchId: 'batch-alpha', waitSec: 0 }, {
      callBaton: async () => ({ state: 'completed', session_id: 's1', final_text: 'BATCH-OK' }),
    });
    assert.equal(batchRes.total, 1);
    assert.equal(batchRes.all_terminal, true);
    assert.equal(batchRes.counts.completed, 1);
    assert.equal((await handleToolCall(env.db, 'collab_cooldown', { action: 'status' })).members.length, 5);
  });
});

test('resolveProjectDir rejects workspace root for DSH and maps WSL paths', () => withTempEnv((env) => {
  assert.throws(() => resolveProjectDir(env.ws, { requireSubdir: true, ...env.wsDeps }), /subdirectory/i);
  const ok = resolveProjectDir(env.proj, { requireSubdir: true, ...env.wsDeps });
  assert.equal(ok.windows.toLowerCase(), fs.realpathSync(env.proj).toLowerCase());
  assert.equal(toWslPath('D:\\workspace\\collab-hub'), '/mnt/d/workspace/collab-hub');
}));

test('v3: Muse relay_note surfaces stalled state, DSH 3x harness_down surfaces stalled, and incremental SSE works', async () => {
  const streamed = [];
  const p = createSseParser((ev) => streamed.push(ev));
  p.push('data: {"a":'); p.push('1}\n\ndata: {"b":2}\n'); p.push('\n'); p.end();
  assert.deepEqual(streamed.map((s) => JSON.parse(s)), [{ a: 1 }, { b: 2 }]);

  await withTempEnv(async (env) => {
    insertTask(env.db, { taskId: 'muse-stalled-1', projectDir: env.proj, member: 'muse', role: 'reviewer', channel: 'muse-tailnet', state: 'running', externalId: 'mreq-st-1' });
    const stMuse = await pollBackgroundTask(env.db, 'muse-stalled-1', { waitSec: 0 }, {
      runMuseOperator: async () => ({
        ok: true, http_status: 200,
        result: {
          task_id: 'muse-stalled-1', request_id: 'mreq-st-1',
          upstream: { status: 'delivered', request: { id: 'mreq-st-1', from: 'workswarm', to: 'muse' }, relay_note: { note: 'muse claimed this 30m ago and lease expired; requeued', by: 'relay' } },
        },
      }),
    });
    assert.equal(stMuse.state, 'stalled');
    assert.equal(stMuse.error_code, 'MUSE_LEASE_EXPIRED_REQUEUED');

    insertTask(env.db, { taskId: 'dsh-down-1', projectDir: env.proj, member: 'dsh', role: 'tester', channel: 'dsh-baton', state: 'running', externalId: 'hrun-d1' });
    const downBaton = async () => ({ harness_down: true, state: 'running' });
    assert.equal((await pollBackgroundTask(env.db, 'dsh-down-1', { waitSec: 0 }, { callBaton: downBaton })).state, 'running');
    assert.equal((await pollBackgroundTask(env.db, 'dsh-down-1', { waitSec: 0 }, { callBaton: downBaton })).state, 'running');
    const third = await pollBackgroundTask(env.db, 'dsh-down-1', { waitSec: 0 }, { callBaton: downBaton });
    assert.equal(third.state, 'stalled');
    assert.equal(third.error_code, 'DSH_HARNESS_DOWN');
  });
});

test('v3: depends_on DAG gate, auto_inject_context, reservePaths conflict check, and dashboard reconcile', () =>
  withEnvDashboard({}, async (env, { get, post }) => {
    await dispatchBackgroundTask(env.db, {
      taskId: 'up-1', batchId: 'b-dag', member: 'dsh', role: 'researcher', projectDir: env.proj, title: 'Step 1', prompt: 'Gather facts',
    }, { ...env.wsDeps, callBaton: async () => ({ run_id: 'hrun-up1', session_id: 's1' }) });

    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'down-1', batchId: 'b-dag', dependsOn: ['up-1'], member: 'dsh', role: 'synthesizer', projectDir: env.proj, prompt: 'Synthesize',
    }, { ...env.wsDeps, callBaton: async () => ({ run_id: 'hrun-d2', session_id: 's2' }) }), /Dependency gate blocked/i);

    await pollBackgroundTask(env.db, 'up-1', { waitSec: 0 }, { callBaton: async () => ({ state: 'completed', session_id: 's1', final_text: 'UPSTREAM-FACT-42' }) });

    await assert.rejects(() => dispatchBackgroundTask(env.db, {
      taskId: 'down-conflict', batchId: 'b-dag', dependsOn: ['up-1'], reservePaths: ['src/app.mjs'], member: 'dsh', role: 'implementer', projectDir: env.proj, prompt: 'Edit',
    }, {
      ...env.wsDeps,
      reserveMailPaths: async () => ({ synced: true, has_conflicts: true, conflicts: [{ path: 'src/app.mjs', holder: 'CollabCodex' }] }),
      callBaton: async () => ({ run_id: 'hrun-never', session_id: 's' }),
    }), /File reservation conflict/i);

    let sentMessage = '';
    const down = await dispatchBackgroundTask(env.db, {
      taskId: 'down-1', batchId: 'b-dag', dependsOn: ['up-1'], autoInjectContext: true, member: 'dsh', role: 'synthesizer', projectDir: env.proj, prompt: 'Final summary',
    }, { ...env.wsDeps, callBaton: async (_tool, args) => { sentMessage = args.message; return { run_id: 'hrun-down1', session_id: 's2' }; } });
    assert.equal(down.state, 'running');
    assert.match(sentMessage, /UPSTREAM-FACT-42/);
    assert.deepEqual(down.depends_on, ['up-1']);

    const recRes = await post('/api/tasks/reconcile', { task_id: 'down-1', state: 'rerouted', note: 'Moved to Codex' });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.json.task.state, 'rerouted');
    const b = (await get('/api/overview')).json.batches.find((x) => x.batch_id === 'b-dag');
    assert.equal(b.total, 2);
    assert.equal(b.all_terminal, true);
    assert.equal(b.all_succeeded, false);
  }));

test('v4: Dynamic Agent Registry security + real generic-cli & openai-http drivers (with 429 cooldown)', () => withTempEnv(async (env) => {
  let return429 = false;
  const mockLlm = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-coder' }] })); return; }
    if (req.url === '/v1/chat/completions') {
      if (return429) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } })); return; }
      let body = ''; for await (const c of req) body += c;
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl-mock-1', model: parsed.model, choices: [{ message: { content: `MOCK-HTTP-OK:${parsed.messages.at(-1).content}` } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const llmPort = mockLlm.address().port;

  try {
    const badRegs = [
      [{ agentId: 'bad-http', name: 'Bad', driver: 'openai-http', config: { base_url: 'http://127.0.0.1:11434/v1', model: 'm', api_key: 'sk-secret-plaintext' } }, /never store plaintext api_key/i],
      [{ agentId: 'bad-cli', name: 'Bad', driver: 'generic-cli', config: { command: 'node; calc.exe' } }, /without shell metacharacters/i],
      [{ agentId: 'fake-dsh', name: 'Fake', driver: 'dsh-baton' }, /Custom agents must use/i],
      [{ agentId: 'dsh', name: 'Hijack', driver: 'generic-cli', config: { command: 'node' } }, /Cannot change driver of built-in/i],
    ];
    for (const [args, re] of badRegs) assert.throws(() => registerAgent(env.db, args), re);

    const cliAgent = registerNodeCli(env.db, 'local-echo-cli', 'process.stdout.write("CLI-OK:" + process.argv[1])', {
      name: 'Local Echo CLI', roles: ['reviewer', 'researcher'], passPrompt: true, promptMode: 'arg',
    });
    assert.equal(cliAgent.driver, 'generic-cli');
    assert.ok(listAgents(env.db).some((a) => a.id === 'local-echo-cli'));

    const cliTask = await dispatchBackgroundTask(env.db, { taskId: 'v4-cli-1', member: 'local-echo-cli', role: 'reviewer', projectDir: env.proj, prompt: 'hello-v4' }, env.wsDeps);
    assert.equal(cliTask.state, 'completed');
    assert.equal(cliTask.result_text, 'CLI-OK:hello-v4');

    registerAgent(env.db, { agentId: 'ollama-mock', name: 'Mock Ollama', driver: 'openai-http', roles: ['reviewer', 'synthesizer'], config: { base_url: `http://127.0.0.1:${llmPort}/v1`, model: 'mock-coder' } });
    const httpTask = await dispatchBackgroundTask(env.db, { taskId: 'v4-http-1', member: 'ollama-mock', role: 'reviewer', projectDir: env.proj, prompt: 'review-this' }, env.wsDeps);
    assert.equal(httpTask.state, 'completed');
    assert.equal(httpTask.result_text, 'MOCK-HTTP-OK:review-this');

    return429 = true;
    const rateLimited = await dispatchBackgroundTask(env.db, { taskId: 'v4-http-429', member: 'ollama-mock', role: 'reviewer', projectDir: env.proj, prompt: 'hit-limit' }, env.wsDeps);
    assert.equal(rateLimited.state, 'failed');
    assert.equal(rateLimited.error_code, 'HTTP_AGENT_429');
    await assert.rejects(() => dispatchBackgroundTask(env.db, { taskId: 'v4-http-blocked', member: 'ollama-mock', role: 'reviewer', projectDir: env.proj, prompt: 'should-block' }, env.wsDeps), /429 cooldown/i);

    assert.equal(removeAgent(env.db, 'local-echo-cli').removed, true);
    assert.equal(listAgents(env.db).some((a) => a.id === 'local-echo-cli'), false);
    const rmBuiltin = removeAgent(env.db, 'muse');
    assert.equal(rmBuiltin.removed, false);
    assert.equal(rmBuiltin.disabled, true);
  } finally {
    mockLlm.close();
  }
}));

test('v4: Reused GitHub toolkit wrappers (ast-grep, repomix, markitdown, beads) + path jails + playbooks', () => withTempEnv(async (env) => {
  const tk = getToolkitStatus();
  writeFiles(env.proj, {
    'sample.js': 'export function greetAgent(name) { return "hi " + name; }\n',
    'spec.html': '<h1>CollabHub Spec</h1><p>Practical multi-agent ops.</p>\n',
  });
  const outsideFile = path.resolve(env.dir, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'secret\n');

  if (tk.ast_grep.installed) {
    const astRes = await searchAstGrep({ projectDir: env.proj, pattern: 'export function $NAME($$$) { $$$ }', lang: 'js', ...env.wsDeps });
    assert.equal(astRes.ok, true);
    assert.equal(astRes.total_matches, 1);
    assert.match(astRes.matches[0].text, /greetAgent/);
    await assert.rejects(() => searchAstGrep({ projectDir: path.join(env.ws, '..'), pattern: 'foo', ...env.wsDeps }), /inside allowed roots/i);
  }
  if (tk.repomix.installed) {
    const packRes = await packRepoRepomix({ projectDir: env.proj, include: 'sample.js', compress: false, ...env.wsDeps });
    assert.equal(packRes.ok, true);
    assert.match(packRes.content, /greetAgent/);
  }
  if (tk.markitdown.installed) {
    const mdRes = await convertDocToMd({ filePath: path.join(env.proj, 'spec.html'), ...env.wsDeps });
    assert.equal(mdRes.ok, true);
    assert.match(mdRes.markdown, /CollabHub Spec/);
    await assert.rejects(() => convertDocToMd({ filePath: outsideFile, ...env.wsDeps }), /inside allowed roots/i);
  }
  if (tk.beads.installed) {
    await assert.rejects(() => runBeads({ projectDir: env.proj, action: 'exec-shell', ...env.wsDeps }), /Invalid beads action/i);
  }

  const mockDeps = {
    ...env.deps,
    ...(tk.repomix.installed ? {} : { packRepoRepomix: async () => ({ ok: true, approx_tokens: 42, content: 'export function greetAgent() {}' }) }),
    ...(tk.markitdown.installed ? {} : { convertDocToMd: async () => ({ ok: true, file_path: 'spec.html', markdown: '# CollabHub Spec' }) }),
    ...(tk.ast_grep.installed ? {} : { searchAstGrep: async () => ({ ok: true, total_matches: 1, matches: [{ file: 'sample.js', line: 1, text: 'greetAgent' }] }) }),
  };
  const rp = await runPlaybook(env.db, { playbook: 'research-and-pack', projectDir: env.proj, goal: 'Pack sample project', docPath: path.join(env.proj, 'spec.html'), include: 'sample.js' }, mockDeps);
  assert.equal(rp.playbook, 'research-and-pack');
  assert.ok(rp.memory_note.slug.startsWith('research-pb_'));

  registerNodeCli(env.db, 'squad-reviewer', 'console.log("SQUAD-REVIEW-OK")', { name: 'Squad Reviewer', roles: ['reviewer'] });
  const squad = await runPlaybook(env.db, {
    playbook: 'code-review-squad', projectDir: env.proj, goal: 'Check sample.js', members: ['squad-reviewer'],
    include: 'sample.js', astPattern: 'export function $NAME($$$) { $$$ }', astLang: 'js',
  }, mockDeps);
  assert.equal(squad.dispatched_count, 1);
  assert.equal(squad.dispatched[0].state, 'completed');
}));

test('v4: Dashboard /api/agents/register, /api/tasks/dispatch, /api/health v4, and CSRF protection on new endpoints', () =>
  withEnvDashboard({}, async (env, { req, get, post }) => {
    const health = (await get('/api/health')).json;
    assert.equal(health.version, APP_VERSION);
    assert.equal(typeof health.toolkit.ast_grep.installed, 'boolean');

    const noCsrfReg = await req({
      method: 'POST', pathName: '/api/agents/register', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'x', name: 'X', driver: 'desktop-native' }),
    });
    assert.equal(noCsrfReg.status, 403);
    assert.equal((await post('/api/agents/register', { agent_id: 'bad', name: 'Bad', driver: 'openai-http', config: { base_url: 'http://127.0.0.1:11434/v1', model: 'q', api_key: 'secret' } })).status, 400);

    const reg = await post('/api/agents/register', {
      agent_id: 'ui-cli', name: 'UI CLI Agent', driver: 'generic-cli', roles: ['researcher'],
      config: { command: process.execPath, args: ['-e', 'console.log("UI-DISPATCH-OK")'], timeout_s: 20 },
    });
    assert.equal(reg.status, 200);
    const disp = await post('/api/tasks/dispatch', { member: 'ui-cli', role: 'researcher', project_dir: env.proj, title: 'UI Test', prompt: 'hi' });
    assert.equal(disp.status, 200);
    assert.equal(disp.json.task.result_text, 'UI-DISPATCH-OK');
    const rm = await post('/api/agents/remove', { agent_id: 'ui-cli' });
    assert.equal(rm.status, 200);
    assert.equal(rm.json.removed, true);

    const mw = await post('/api/memory/write', { project: 'demo', title: 'Cockpit Note', content: 'Full note body here', tags: ['ops'] });
    assert.equal(mw.status, 200);
    const savedNote = mw.json.note;
    const mn = await get(`/api/memory/note?project=${encodeURIComponent(savedNote.project)}&slug=${encodeURIComponent(savedNote.slug)}`);
    assert.equal(mn.status, 200);
    assert.equal(mn.json.note.content, 'Full note body here');

    assert.notEqual(mailNameForMember('ollama-qwen'), mailNameForMember('gemini-cli'));
    registerAgent(env.db, { agentId: 'cursor-ide', name: 'Cursor', driver: 'desktop-native', roles: ['implementer'] });
    assert.ok((await handleToolCall(env.db, 'collab_agent_list', {})).agents.some((a) => a.id === 'cursor-ide'));
    assert.equal(recordNativeHandoff(env.db, { taskId: 'cur-1', member: 'cursor-ide', role: 'implementer', projectDir: env.proj, state: 'completed', resultText: 'CURSOR-DONE' }, env.wsDeps).state, 'completed');
  }));

test('v5: Local Agent Auto-Discovery never leaks secret env values and suggests clean registrations', () => withTempEnv(async (env) => {
  const found = await discoverLocalAgents(env.db, {
    probeLocalEndpoint: async (ep) => (ep.id_prefix === 'ollama' ? { ...ep, reachable: true, models: ['qwen2.5-coder:14b'] } : { ...ep, reachable: false, models: [] }),
    locateBinary: async (bin) => (bin === 'gemini.exe' ? { path: 'D:\\tools\\gemini.exe', is_shim: false } : null),
    env: { DEEPSEEK_API_KEY: 'sk-SUPER-SECRET-NEVER-LEAK' },
  });
  assert.equal(JSON.stringify(found).includes('sk-SUPER-SECRET-NEVER-LEAK'), false);
  assert.equal(found.local_models.length, 1);
  assert.equal(found.local_models[0].suggested_registration.agent_id, 'ollama-qwen2-5-coder-14b');
  assert.ok(found.cli_agents.some((c) => c.id === 'gemini-cli' && c.found === true));
  assert.ok(found.cloud_env_ready.some((p) => p.id === 'deepseek-r1' && p.env_present === true));
}));

test('v5: Autonomous multi-stage DAG workflow, cycle rejection, upstream context injection & Markdown report', () => withTempEnv(async (env) => {
  registerNodeCli(env.db, 'dag-a', 'process.stdout.write("OUT-A:" + process.argv[1].slice(0, 120))', { name: 'DAG A', roles: ['planner', 'synthesizer'], passPrompt: true });
  registerNodeCli(env.db, 'dag-b', 'process.stdout.write("OUT-B:" + process.argv[1].slice(0, 120))', { name: 'DAG B', roles: ['reviewer'], passPrompt: true });

  await assert.rejects(() => runDagWorkflow(env.db, {
    name: 'cyclic', projectDir: env.proj,
    steps: [{ id: 's1', member: 'dag-a', prompt: 'p1', depends_on: ['s2'] }, { id: 's2', member: 'dag-b', prompt: 'p2', depends_on: ['s1'] }],
  }, env.deps), /dependency cycle/i);

  const wf = await runDagWorkflow(env.db, {
    name: 'two-wave-test', batchId: 'wf-v5-demo', projectDir: env.proj,
    steps: [
      { id: 'plan', member: 'dag-a', role: 'planner', prompt: 'PROPOSAL-ALPHA' },
      { id: 'critique', member: 'dag-b', role: 'reviewer', prompt: 'REDTEAM-BETA' },
      { id: 'synth', member: 'dag-a', role: 'synthesizer', depends_on: ['plan', 'critique'], prompt: 'FINAL-VERDICT' },
    ],
  }, env.deps);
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
}));

test('v5: adversarial-debate & multi-agent-build playbooks + v5 dashboard toolkit & batch report APIs', () =>
  withEnvDashboard((env) => ({ dispatchDeps: { ...env.deps, worktreeRoot: env.wts, reserveMailPaths: async () => ({ synced: false, reason: 'mock' }) } }), async (env, { get, post }) => {
    initGitRepo(env.proj, { 'app.js': 'export function runCheck() { return 42; }\n' });
    registerNodeCli(env.db, 'deb-1', 'console.log("DEB1-OK")', { name: 'Debater 1', roles: ['planner', 'reviewer', 'synthesizer', 'implementer'] });
    registerNodeCli(env.db, 'deb-2', 'console.log("DEB2-REDTEAM")', { name: 'Debater 2', roles: ['reviewer'] });

    const deb = await runPlaybook(env.db, { playbook: 'adversarial-debate', projectDir: env.proj, goal: 'Pick DB engine', members: ['deb-1', 'deb-2'] }, env.deps);
    assert.equal(deb.all_completed, true);
    assert.equal(deb.dispatched_count, 3);

    const bld = await runPlaybook(env.db, { playbook: 'multi-agent-build', projectDir: env.proj, goal: 'Add check', members: ['deb-1'] },
      { ...env.wsDeps, worktreeRoot: env.wts, reserveMailPaths: async () => ({ synced: false, reason: 'mock' }) });
    assert.equal(bld.task.state, 'completed');
    assert.ok(fs.existsSync(bld.worktree.worktree_path));

    if (getToolkitStatus().ast_grep.installed) {
      const astApi = await post('/api/toolkit/ast', { project_dir: env.proj, pattern: 'export function $NAME($$$) { $$$ }', lang: 'js' });
      assert.equal(astApi.status, 200);
      assert.equal(astApi.json.total_matches, 1);
    }
    const repApi = await get(`/api/batches/${encodeURIComponent(deb.batch_id)}/report`);
    assert.equal(repApi.status, 200);
    assert.match(repApi.json.markdown, /DEB2-REDTEAM/);
    const wtRevApi = await post('/api/worktrees/review', { task_id: bld.worktree.task_id });
    assert.equal(wtRevApi.status, 200);
    assert.equal(wtRevApi.json.exists, true);
    const ov = (await get('/api/overview')).json;
    assert.ok(ov.metrics && ov.metrics.tasks_completed >= 4);
  }));

test('v6: Telemetry-aware smart routing + member="auto" + pre-dispatch autoFallback on cooldown', () => withTempEnv(async (env) => {
  registerNodeCli(env.db, 'fast-good', 'console.log("FAST-GOOD-OK")', { name: 'Fast Good', roles: ['reviewer'] });
  registerNodeCli(env.db, 'cool-agent', 'console.log("SHOULD-FALLBACK")', { name: 'Cooled Agent', roles: ['reviewer'] });
  upsertMemberStatus(env.db, { member: 'fast-good', channel: 'generic-cli', state: 'online', detail: 'ready' });
  setMemberCooldown(env.db, 'cool-agent', 600, 'Simulated 429', 'generic-cli');

  const autoTask = await dispatchBackgroundTask(env.db, { taskId: 'v6-auto-1', member: 'auto', role: 'reviewer', projectDir: env.proj, prompt: 'review' }, env.wsDeps);
  assert.equal(autoTask.member, 'fast-good');
  assert.equal(autoTask.state, 'completed');
  assert.equal(autoTask.meta.routed_from, 'auto');

  const fbTask = await dispatchBackgroundTask(env.db, { taskId: 'v6-fb-1', member: 'cool-agent', role: 'reviewer', projectDir: env.proj, prompt: 'review', autoFallback: true }, env.wsDeps);
  assert.equal(fbTask.member, 'fast-good');
  assert.equal(fbTask.state, 'completed');
  assert.match(fbTask.meta.routed_from, /cool-agent\(cooldown\)/);

  const tele = computeAgentTelemetry(env.db, { days: 7 });
  assert.equal(tele.agents['fast-good'].completed, 2);
  assert.equal(tele.agents['fast-good'].success_rate, 1);
  assert.ok(tele.agents['fast-good'].reliability_delta > 0);
}));

test('v6: Built-in & custom Prompt Recipes CRUD + built-in deletion guard', () => withTempEnv((env) => {
  const initial = listRecipes(env.db);
  assert.ok(initial.length >= 6);
  assert.ok(initial.some((r) => r.recipe_id === 'security-redteam' && r.builtin));
  assert.throws(() => deleteRecipe(env.db, 'security-redteam'), /Cannot delete built-in/i);
  const saved = saveRecipe(env.db, { recipeId: 'my-custom', title: 'My Check', role: 'tester', tags: 'unit', prompt: 'Run checks' });
  assert.equal(saved.recipe_id, 'my-custom');
  assert.equal(saved.builtin, false);
  assert.equal(deleteRecipe(env.db, 'my-custom').deleted, true);
}));

test('v6: Hot SQLite backup (VACUUM INTO), workspace project lister, and 8-point Doctor', () => withTempEnv(async (env) => {
  assert.ok(listWorkspaceProjects(env.ws).some((p) => p.name === 'demo-proj'));
  const bk = createHotBackup(env.db, { backupDir: path.join(env.dir, 'backups'), keepLast: 3 });
  assert.equal(bk.ok, true);
  assert.ok(fs.existsSync(bk.backup_path) && bk.size_bytes > 0);
  const doc = await runSystemDoctor(env.db, { dbPath: env.dbPath, worktreeDir: env.wts });
  assert.ok(doc.total_checks >= 8);
  assert.ok(doc.checks.some((c) => c.id === 'sqlite_integrity' && c.status === 'pass'));
}));

test('v6: Dashboard SSE /api/events/stream push, /api/events, /api/workspaces, /api/recipes, /api/doctor & backup', () =>
  withEnvDashboard((env) => ({ dispatchDeps: { ...env.deps, backupDir: path.join(env.dir, 'backups') } }), async (env, { port, get, post }) => {
    const [wsRes, rcRes, evRes, bkRes] = await Promise.all([get('/api/workspaces'), get('/api/recipes'), get('/api/events?limit=10'), post('/api/system/backup', {})]);
    assert.equal(wsRes.status, 200);
    assert.ok(wsRes.json.projects.some((p) => p.name === 'demo-proj'));
    assert.equal(rcRes.status, 200);
    assert.ok(rcRes.json.recipes.length >= 6);
    assert.equal(evRes.status, 200);
    assert.equal(bkRes.status, 200);
    assert.equal(bkRes.json.ok, true);

    let triggered = false;
    const { buf } = await readSseUntil(port, {
      timeoutMs: 3000,
      match: (b) => b.includes('connected') && b.includes('recipe.saved'),
      onData: (b, _req, res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/);
        if (!triggered && b.includes('connected')) { triggered = true; saveRecipe(env.db, { recipeId: 'sse-test', title: 'SSE Test', prompt: 'ping' }); }
      },
    });
    assert.match(buf, /recipe\.saved/);
  }));

test('v1.0: .worktreeinclude safe env sync (blocks traversal) + closed-loop verifyWorktree test gate', () => withTempEnv(async (env) => {
  initGitRepo(env.proj, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }),
    'sample.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1+1, 2));\n",
    '.worktreeinclude': '# local files\n.env.local\n../escape.txt\n.git/config\n',
  });
  fs.writeFileSync(path.join(env.proj, '.env.local'), 'PORT=9999\n');
  fs.writeFileSync(path.join(env.ws, 'escape.txt'), 'NOPE\n');

  const wt = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-verify-1', member: 'dsh', worktreeRoot: env.wts, workspaceRoot: env.ws });
  assert.deepEqual(wt.synced_files, ['.env.local']);
  assert.equal(fs.readFileSync(path.join(wt.worktree_path, '.env.local'), 'utf8').trim(), 'PORT=9999');

  const ver = await verifyWorktree(env.db, { taskId: 'wt-verify-1', preset: 'auto' });
  assert.equal(ver.passed, true);
  assert.equal(ver.status, 'passed');
  assert.equal(ver.preset, 'node-test');
  await assert.rejects(() => verifyWorktree(env.db, { taskId: 'wt-verify-1', preset: 'rm -rf /' }), /Unsupported verify preset/i);

  const dbRow = env.db.prepare('SELECT verify_status, verified_head_sha FROM worktrees WHERE task_id = ?').get('wt-verify-1');
  assert.equal(dbRow.verify_status, 'passed');
  assert.equal(dbRow.verified_head_sha, ver.head_sha);
}));

test('v1.0: Real token usage telemetry aggregation + Kanban board HTML & /api/worktrees/verify', () =>
  withEnvDashboard({}, async (env, { get }) => {
    const now = new Date().toISOString();
    insertTask(env.db, {
      taskId: 'tok-1', projectDir: env.proj, member: 'codex', role: 'reviewer', channel: 'openai-http', title: 'Tok Test',
      state: 'completed', evidenceJson: { model: 'm', usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } }, createdAt: now, completedAt: now,
    });
    const tele = computeAgentTelemetry(env.db, { days: 30 });
    assert.equal(tele.total_tokens, 1500);
    assert.equal(tele.agents.codex.prompt_tokens, 1200);
    assert.equal(tele.agents.codex.completion_tokens, 300);

    const v4Res = await get('/');
    assert.equal(v4Res.status, 200);
    assert.match(v4Res.body, /v4-assets/);
    const html = (await get('/?legacy=1')).body;
    assert.match(html, /v4-assets/);
    assert.match(html, /<title>CollabHub[^<]*<\/title>/);
  }));

test('v1.1: static assets served from jailed public allowlist with strict CSP', () =>
  withEnvDashboard({}, async (_env, { req, get }) => {
    for (const [pathName, expectedType] of [
      ['/assets/i18n.js', 'text/javascript'], ['/assets/demo-fleet.js', 'text/javascript'],
      ['/assets/llms.txt', 'text/plain'], ['/assets/manifest.webmanifest', 'application/manifest\\+json'],
    ]) {
      const res = await get(pathName);
      assert.equal(res.status, 200, `${pathName} must be served`);
      assert.match(String(res.headers['content-type']), new RegExp(expectedType));
      const csp = String(res.headers['content-security-policy']);
      assert.ok(csp.includes("script-src 'self'"), `${pathName} CSP must lock script-src to 'self'`);
      assert.ok(csp.includes("base-uri 'none'") && csp.includes("frame-ancestors 'none'"));
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
      assert.ok(res.body.length > 0);
      if (pathName === '/assets/demo-fleet.js') assert.match(res.body, /export function buildDemoFleet/);

      const headRes = await req({ method: 'HEAD', pathName });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.body, '');
    }

    for (const bad of ['/assets/../package.json', '/assets/app.js%00.txt', '/assets/nope.css', '/assets/%2e%2e%2fpackage.json', '/assets/..%2fapp.js', '/assets/%00index.html']) {
      const res = await get(bad);
      assert.equal(res.status, 404, `${bad} must be 404, got ${res.status}`);
    }
  }));

test('v1.1: read-only demo overview is anonymized with zero personal paths', () =>
  withEnvDashboard({}, async (env, { get }) => {
    writeMemoryNote(env.db, { project: 'canary-private', title: 'CANARY-REAL-DB-SECRET-999', content: 'MUST_NEVER_APPEAR_IN_DEMO_MODE', memoryDir: env.mem });
    const res = await get('/api/overview?demo=1');
    assert.equal(res.status, 200);
    assert.equal(res.body.includes('CANARY-REAL-DB-SECRET-999'), false);
    assert.equal(res.body.includes('MUST_NEVER_APPEAR_IN_DEMO_MODE'), false);
    const demo = res.json;
    assert.equal(demo.demo, true);
    assert.equal(demo.members.length, 4);
    assert.equal(demo.tasks.length, 6);

    const states = new Set(demo.tasks.map((t) => t.state));
    const groups = { queued: ['created', 'dispatching', 'dispatched'], running: ['running'], attention: ['stalled', 'uncertain', 'needs_input'], done: ['completed', 'failed', 'rerouted'] };
    for (const [group, allowed] of Object.entries(groups)) {
      assert.ok([...states].some((s) => allowed.includes(s)), `no demo task in Kanban group ${group} (states: ${[...states].join(',')})`);
    }
    assert.equal(demo.worktrees.length, 1);
    assert.equal(demo.worktrees[0].verify_status, 'passed');
    assert.equal(demo.notes.length, 2);
    assert.equal(Object.keys(demo.telemetry.agents).length, 4);
    assert.equal(demo.metrics.tasks_total, 6);

    assert.doesNotMatch(res.body, /\/home\/|\/Users\/|\/mnt\/|[A-Za-z]:\\|\b127\.0\.0\.1\b|\blocalhost\b|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    assert.ok(!res.body.includes(os.homedir()), 'demo payload must not contain the real home directory');
    assert.ok(!res.body.includes('../'), 'demo payload must not contain a .. traversal segment');
  }));

test('v1.2: live CLI streaming logs (hubBus + getTaskLogs) and real cancelTask process abort', () => withTempEnv(async (env) => {
  const seenLogs = [];
  const onEvt = (evt) => { if (evt.type === 'task.log') seenLogs.push(evt); };
  hubBus.on('hub-event', onEvt);
  try {
    registerNodeCli(env.db, 'log-cli', 'console.log("STREAM-LINE-1"); console.error("STREAM-ERR-2");', { name: 'Log CLI' });
    const done = await dispatchBackgroundTask(env.db, { taskId: 'v12-log-ok', member: 'log-cli', role: 'implementer', projectDir: env.proj, title: 'Log stream test', prompt: 'run' }, env.wsDeps);
    assert.equal(done.state, 'completed');
    const logs = getTaskLogs('v12-log-ok');
    assert.equal(logs.active, false);
    assert.ok(logs.logs.some((e) => e.stream === 'stdout' && e.text.includes('STREAM-LINE-1')));
    assert.ok(logs.logs.some((e) => e.stream === 'stderr' && e.text.includes('STREAM-ERR-2')));
    assert.ok(seenLogs.some((e) => e.task_id === 'v12-log-ok' && e.text.includes('STREAM-LINE-1')));

    registerNodeCli(env.db, 'slow-cli', 'console.log("SLOW-STARTED"); setTimeout(() => console.log("NEVER"), 20000);', { name: 'Slow CLI', timeoutS: 30 });
    const runPromise = dispatchBackgroundTask(env.db, { taskId: 'v12-slow-abort', member: 'slow-cli', role: 'implementer', projectDir: env.proj, title: 'Cancel target', prompt: 'wait' }, env.wsDeps);

    const deadline = Date.now() + 5000;
    while (!getTaskLogs('v12-slow-abort').active && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
    assert.equal(getTaskLogs('v12-slow-abort').active, true);

    const cancelled = await cancelTask(env.db, 'v12-slow-abort', { reason: 'User clicked abort' });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.aborted_live_process, true);
    assert.equal(cancelled.task.state, 'cancelled');
    assert.equal((await runPromise).state, 'cancelled');
    await assert.rejects(() => cancelTask(env.db, 'v12-slow-abort'), /terminal state=cancelled/i);
  } finally {
    hubBus.off('hub-event', onEvt);
  }
}));

test('v1.2: resumeDagWorkflow skips completed steps, retries failed + downstream with append-only IDs', () => withTempEnv(async (env) => {
  const flagFile = path.join(env.dir, 'allow-step-b.flag');
  registerNodeCli(env.db, 'wf-ok', 'process.stdout.write("OK:" + process.argv[1].slice(0, 140))', { name: 'WF OK', roles: ['planner', 'synthesizer'], passPrompt: true });
  const flakyCode = `const fs=require("fs"); if(!fs.existsSync(${JSON.stringify(flagFile)})){console.error("BOOM-ONCE"); process.exit(2);} process.stdout.write("RECOVERED-B");`;
  registerNodeCli(env.db, 'wf-flaky', flakyCode, { name: 'WF Flaky', roles: ['reviewer'] });

  const first = await runDagWorkflow(env.db, {
    name: 'checkpoint-test', batchId: 'wf-v12-resume', projectDir: env.proj,
    steps: [
      { id: 'plan', member: 'wf-ok', role: 'planner', prompt: 'STEP-A' },
      { id: 'check', member: 'wf-flaky', role: 'reviewer', prompt: 'STEP-B' },
      { id: 'synth', member: 'wf-ok', role: 'synthesizer', depends_on: ['plan', 'check'], prompt: 'FINAL-C' },
    ],
  }, env.deps);
  assert.equal(first.all_completed, false);
  assert.equal(first.pending_steps.length, 1);
  assert.equal(first.pending_steps[0].step, 'synth');

  fs.writeFileSync(flagFile, 'ok');
  const resumed = await resumeDagWorkflow(env.db, { batchId: 'wf-v12-resume', waitSec: 10 }, env.deps);
  assert.equal(resumed.resumed, true);
  assert.deepEqual(resumed.skipped_completed, ['wf-v12-resume_plan']);
  assert.equal(resumed.retried_steps.length, 2);
  assert.equal(resumed.retried_steps[0].previous_task_id, 'wf-v12-resume_check');
  assert.equal(resumed.retried_steps[0].task_id, 'wf-v12-resume_check_r2');
  assert.equal(resumed.retried_steps[0].state, 'completed');
  assert.equal(resumed.retried_steps[1].task_id, 'wf-v12-resume_synth');
  assert.equal(resumed.retried_steps[1].state, 'completed');
  assert.equal(resumed.all_completed, true);

  const synthRow = env.db.prepare('SELECT prompt FROM tasks WHERE task_id = ?').get('wf-v12-resume_synth');
  assert.match(synthRow.prompt, /OK:STEP-A/);
  assert.match(synthRow.prompt, /RECOVERED-B/);
}));

test('v1.2: Dashboard /api/tasks/logs, /api/tasks/cancel, /api/workflows/resume & CSRF enforcement', () =>
  withEnvDashboard({}, async (env, { req, get, post }) => {
    const now = new Date().toISOString();
    insertTask(env.db, { taskId: 'api-cancel-1', batchId: 'b-api', projectDir: env.proj, member: 'dsh', channel: 'dsh-baton', title: 'Running task', prompt: 'work', state: 'running', createdAt: now });

    const logsRes = await get('/api/tasks/logs?task_id=api-cancel-1');
    assert.equal(logsRes.status, 200);
    assert.equal(logsRes.json.task_id, 'api-cancel-1');
    assert.equal((await req({ method: 'POST', pathName: '/api/tasks/cancel', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task_id: 'api-cancel-1' }) })).status, 403);
    assert.equal((await post('/api/tasks/cancel', { task_id: 'api-cancel-1', reason: 'Dashboard stop' })).status, 400);

    const cancelRes = await post('/api/tasks/cancel', { task_id: 'api-cancel-1', reason: 'Dashboard stop', force: true });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.task.state, 'cancelled');
    assert.equal((await post('/api/workflows/resume', {})).status, 400);

    insertTask(env.db, { taskId: 'uncertain-1', batchId: 'b-uncertain', projectDir: env.proj, member: 'dsh', channel: 'dsh-baton', title: 'Uncertain task', prompt: 'work', state: 'uncertain', createdAt: now });
    const resumeUncertain = await post('/api/workflows/resume', { batch_id: 'b-uncertain' });
    assert.equal(resumeUncertain.status, 200);
    assert.equal(resumeUncertain.json.resumed, false);
    assert.deepEqual(resumeUncertain.json.blocked_uncertain, ['uncertain-1']);

    registerNodeCli(env.db, 'step-cli', 'process.stdout.write("DONE:" + process.argv[1])', { name: 'Step CLI', roles: ['planner', 'implementer', 'synthesizer'], passPrompt: true });
    env.db.prepare("INSERT INTO workflow_plans (batch_id, name, project_dir, plan_json, created_at) VALUES ('b-partial', 'three-step', ?, ?, ?)").run(env.proj, JSON.stringify({
      batch_id: 'b-partial', name: 'three-step', project_dir: env.proj,
      steps: [
        { stepId: 's1', taskId: 'b-partial_s1', member: 'step-cli', role: 'planner', title: 'S1', prompt: 'RAW-S1', dependsOnTaskIds: [], autoInjectContext: true, reservePaths: [] },
        { stepId: 's2', taskId: 'b-partial_s2', member: 'step-cli', role: 'implementer', title: 'S2', prompt: 'RAW-S2', dependsOnTaskIds: ['b-partial_s1'], autoInjectContext: false, reservePaths: [] },
      ],
    }), now);
    insertTask(env.db, {
      taskId: 'b-partial_s1', batchId: 'b-partial', projectDir: env.proj, member: 'step-cli', role: 'planner',
      channel: 'generic-cli', title: 'S1', prompt: 'RAW-S1', state: 'completed', resultText: 'OUT-S1', createdAt: now, completedAt: now,
    });
    const partialResumed = await resumeDagWorkflow(env.db, { batchId: 'b-partial', waitSec: 10 }, env.deps);
    assert.equal(partialResumed.resumed, true);
    assert.equal(partialResumed.all_completed, true);
    assert.equal(env.db.prepare('SELECT prompt FROM tasks WHERE task_id = ?').get('b-partial_s2').prompt, 'RAW-S2', 'autoInjectContext=false must be preserved on resume');
  }));

test('v1.3: durable SQLite task_logs, dead-owner orphan recovery, DSH still_busy cancel refusal & immutable workflow_plans', () => withTempEnv(async (env) => {
  registerNodeCli(env.db, 'dur-cli', 'console.log("DURABLE-SQLITE-LOG-42")', { name: 'Durable CLI' });
  const done = await dispatchBackgroundTask(env.db, { taskId: 'v13-dur-1', member: 'dur-cli', role: 'implementer', projectDir: env.proj, title: 'Durable log', prompt: 'go' }, env.wsDeps);
  assert.equal(done.state, 'completed');
  assert.ok(getTaskLogs('v13-dur-1', env.db).logs.some((l) => l.text.includes('DURABLE-SQLITE-LOG-42')));

  const deadPid = 999999;
  assert.equal(isProcessAlive(deadPid), false);
  insertTask(env.db, { taskId: 'v13-orphan-1', projectDir: env.proj, member: 'dur-cli', channel: 'generic-cli', title: 'Orphan', state: 'running', ownerPid: deadPid });
  assert.ok(sweepOrphanTasks(env.db).recovered.includes('v13-orphan-1'));
  const orphanRow = env.db.prepare('SELECT state, error_code FROM tasks WHERE task_id = ?').get('v13-orphan-1');
  assert.equal(orphanRow.state, 'uncertain');
  assert.equal(orphanRow.error_code, 'OWNER_PROCESS_DEAD');

  insertTask(env.db, { taskId: 'v13-dsh-busy', projectDir: env.proj, member: 'dsh', channel: 'dsh-baton', title: 'Busy DSH', state: 'running', externalId: 'hrun-busy' });
  await assert.rejects(() => cancelTask(env.db, 'v13-dsh-busy', { reason: 'Stop' }, { callBaton: async () => ({ ok: true, still_busy: true }) }), /still_busy=true/i);
  const busyRow = env.db.prepare('SELECT state, cancel_requested_at FROM tasks WHERE task_id = ?').get('v13-dsh-busy');
  assert.equal(busyRow.state, 'running');
  assert.ok(busyRow.cancel_requested_at);

  await runDagWorkflow(env.db, { name: 'immut-a', batchId: 'wf-immut', projectDir: env.proj, steps: [{ id: 's1', member: 'dur-cli', role: 'implementer', prompt: 'PROMPT-ONE' }] }, env.deps);
  await assert.rejects(() => runDagWorkflow(env.db, {
    name: 'immut-b', batchId: 'wf-immut', projectDir: env.proj,
    steps: [{ id: 's1', member: 'dur-cli', role: 'implementer', prompt: 'PROMPT-TWO-MUTATED' }],
  }, env.deps), /immutable plan digest/i);

  writeMemoryNote(env.db, { project: 'demo', title: 'Loopback http://127.0.0.1:5290 error:429', content: 'Handle error:429 AND OR NOT cleanly.', memoryDir: env.mem });
  assert.ok(searchMemoryNotes(env.db, { query: 'http://127.0.0.1:5290 error:429 NOT', project: 'demo' }).length >= 1);

  const pruned = pruneRetentionTables(env.db, { maxEvents: 2, maxLogs: 1 });
  assert.equal(typeof pruned.pruned_events, 'number');
  assert.equal(typeof pruned.pruned_logs, 'number');
}));

test('v1.3: async HTTP dispatch (202 + task_id idempotency), cross-process SSE DB tail, graceful shutdown & stale lock recovery', () =>
  withEnvDashboard({}, async (env, { server, port, post }) => {
    initGitRepo(env.proj, { 'f.txt': 'v1\n' });
    registerNodeCli(env.db, 'async-cli', 'console.log("ASYNC-OK"); setTimeout(() => process.exit(0), 120);', { name: 'Async CLI' });

    const disp = await post('/api/tasks/dispatch', { task_id: 'v13-async-1', async: true, member: 'async-cli', role: 'implementer', project_dir: env.proj, title: 'Async run', prompt: 'go' });
    assert.equal(disp.status, 202);
    assert.equal(disp.json.task.task_id, 'v13-async-1');
    assert.equal((await post('/api/tasks/dispatch', { task_id: 'v13-async-1', async: true, member: 'async-cli', role: 'implementer', project_dir: env.proj, title: 'Dup', prompt: 'go' })).status, 400);

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && env.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('v13-async-1')?.state !== 'completed') {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(env.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('v13-async-1')?.state, 'completed');

    const wt = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-stale-lock', member: 'async-cli', worktreeRoot: env.wts, workspaceRoot: env.ws });
    gitCommitFiles(wt.worktree_path, { 'f.txt': 'v2\n' }, 'v2');
    reviewWorktree(env.db, { taskId: 'wt-stale-lock' });
    const commonDir = gitExec(env.proj, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { ignore: false }).trim();
    fs.writeFileSync(path.join(commonDir, 'collabhub-merge.lock'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    assert.equal(mergeWorktree(env.db, { taskId: 'wt-stale-lock', confirmed: true, cleanup: true }).merged, true);

    const sse = await readSseUntil(port, { match: () => true, keepOpen: true });
    const t0 = Date.now();
    await server.shutdown();
    assert.ok(Date.now() - t0 < 2000, 'server.shutdown() must close active SSE clients immediately');
    sse.req.destroy();
  }));

test('v1.3: FTS5 rebuild on existing rows, openai-http env/HTTPS guard, probe timeout offline, LIKE 50KB safety, slugId uniqueness & SSE log-N replay', () =>
  withEnvDashboard({}, async (env, { port }) => {
    const dbPath = path.join(env.dir, 'fts-upgrade.db');
    let upDb = openHubDb(dbPath);
    try {
      upDb.exec('DROP TABLE IF EXISTS memory_notes_fts; DROP TRIGGER IF EXISTS memory_notes_ai; DROP TRIGGER IF EXISTS memory_notes_ad; DROP TRIGGER IF EXISTS memory_notes_au;');
      const now = new Date().toISOString();
      upDb.prepare("INSERT INTO memory_notes (project, slug, title, tags, author, file_path, content, updated_at) VALUES ('legacy', 'pre-fts', 'PreFTS Alpha', '', 'codex', ?, 'RebuiltFTS5Token9988 survives upgrade', ?)")
        .run(path.join(env.mem, 'legacy', 'pre-fts.md'), now);
      upDb.close();
      upDb = openHubDb(dbPath);
      const rebuiltHits = searchMemoryNotes(upDb, { query: 'RebuiltFTS5Token9988', project: 'legacy' });
      assert.equal(rebuiltHits.length, 1);
      assert.equal(rebuiltHits[0].slug, 'pre-fts');
      upDb.prepare("DELETE FROM memory_notes WHERE slug = 'pre-fts'").run();

      const badHttpRegs = [
        [{ agentId: 'insecure-http', name: 'Insecure', driver: 'openai-http', config: { base_url: 'http://evil.example.com/v1', model: 'm' } }, /must use https:\/\//i],
        [{ agentId: 'exfil-env', name: 'Exfil', driver: 'openai-http', config: { base_url: 'https://api.example.com/v1', model: 'm', api_key_env: 'USERPROFILE' } }, /must match \*_API_KEY, \*_KEY, or \*_TOKEN/i],
        [{ agentId: 'exfil-provider', name: 'Exfil Provider', driver: 'openai-http', config: { base_url: 'https://evil.example.com/v1', model: 'm', api_key_env: 'DEEPSEEK_API_KEY' } }, /is bound to api\.deepseek\.com/i],
      ];
      for (const [args, re] of badHttpRegs) assert.throws(() => registerAgent(env.db, args), re);
      const safeRemote = registerAgent(env.db, {
        agentId: 'safe-remote', name: 'Safe Remote', driver: 'openai-http',
        config: { base_url: 'https://api.deepseek.com/v1', model: 'm', api_key_env: 'DEEPSEEK_API_KEY' },
      });
      assert.equal(safeRemote.id, 'safe-remote');

      const hungAgent = registerAgent(env.db, { agentId: 'hung-probe', name: 'Hung Probe', driver: 'generic-cli', config: { command: process.execPath } });
      assert.equal((await probeCustomAgent(hungAgent, { timeoutMs: 250, probeArgs: ['-e', 'setTimeout(() => {}, 15000)'] })).state, 'offline');

      writeMemoryNote(env.db, { project: 'demo', title: 'Short Note', content: 'normal body', memoryDir: env.mem });
      assert.ok(Array.isArray(searchMemoryNotes(env.db, { query: `!!!${'a'.repeat(55000)}`, project: 'demo' })));

      const found = await discoverLocalAgents(env.db, {
        probeLocalEndpoint: async (ep) => (ep.id_prefix === 'ollama'
          ? { ...ep, reachable: true, models: ['namespace/super-long-model-prefix-variant-alpha-70b-instruct', 'namespace/super-long-model-prefix-variant-beta-70b-instruct'] }
          : { ...ep, reachable: false, models: [] }),
        locateBinary: async () => null, env: {},
      });
      assert.equal(found.local_models.length, 2);
      assert.notEqual(found.local_models[0].suggested_registration.agent_id, found.local_models[1].suggested_registration.agent_id);

      const ins1 = env.db.prepare("INSERT INTO task_logs (task_id, stream, text, created_at) VALUES ('sse-log-t', 'stdout', 'BEFORE-RECONNECT', ?)").run(now);
      const ins2 = env.db.prepare("INSERT INTO task_logs (task_id, stream, text, created_at) VALUES ('sse-log-t', 'stdout', 'AFTER-RECONNECT-MISS', ?)").run(now);
      assert.ok(Number(ins2.lastInsertRowid) > Number(ins1.lastInsertRowid));
      const { buf: replay } = await readSseUntil(port, { headers: { 'Last-Event-ID': `log-${Number(ins1.lastInsertRowid)}` }, match: 'AFTER-RECONNECT-MISS', timeoutMs: 3000 });
      assert.match(replay, /AFTER-RECONNECT-MISS/);
      assert.equal(replay.includes('BEFORE-RECONNECT'), false);
    } finally {
      try { upDb?.close(); } catch {}
    }
  }));

test('v1.3: Codex P1 fixes — dispatch-token race guard, DSH ok:false cancel refusal, lossless SSE >55 replay, workflow project_dir digest & async DSH 202', () => {
  let slowDshResolve = null;
  return withEnvDashboard((env) => ({
    dispatchDeps: { ...env.deps, callBaton: async () => new Promise((resolve) => { slowDshResolve = () => resolve({ run_id: 'hrun-slow-async', session_id: 's-slow' }); }) },
  }), async (env, { port, post }) => {
    const subProj = path.join(env.proj, 'sub');
    fs.mkdirSync(subProj, { recursive: true });
    try {
      assert.equal(Number(env.db.prepare('PRAGMA user_version').get().user_version), 320);

      let dshCalled = false, releasedPaths = null;
      const raced = await dispatchBackgroundTask(env.db, {
        taskId: 'v13-race-1', member: 'dsh', role: 'implementer', projectDir: env.proj, prompt: 'should not send', reservePaths: ['src/x.mjs'],
      }, {
        ...env.wsDeps,
        reserveMailPaths: async () => { env.db.prepare("UPDATE tasks SET state = 'failed', error_code = 'EXT_ABORT' WHERE task_id = 'v13-race-1'").run(); return { synced: true, has_conflicts: false }; },
        releaseMailPaths: async (arg) => { releasedPaths = arg.paths; return { ok: true }; },
        callBaton: async () => { dshCalled = true; return { run_id: 'hrun-should-never' }; },
      });
      assert.equal(dshCalled, false);
      assert.deepEqual(releasedPaths, ['src/x.mjs']);
      assert.equal(raced.state, 'failed');

      const now = new Date().toISOString();
      insertTask(env.db, { taskId: 'v13-dsh-okfalse', projectDir: env.proj, member: 'dsh', channel: 'dsh-baton', title: 'DSH ok:false', state: 'running', externalId: 'hrun-okfalse', createdAt: now });
      await assert.rejects(() => cancelTask(env.db, 'v13-dsh-okfalse', { reason: 'Stop' }, { callBaton: async () => ({ ok: false, reason: 'busy' }) }), /ok=false/i);
      assert.equal(env.db.prepare("SELECT state FROM tasks WHERE task_id = 'v13-dsh-okfalse'").get().state, 'running');

      registerNodeCli(env.db, 'dir-cli', 'console.log("DIR-OK")', { name: 'Dir CLI' });
      await runDagWorkflow(env.db, { name: 'dir-lock', batchId: 'wf-dir-lock', projectDir: env.proj, steps: [{ id: 's1', member: 'dir-cli', role: 'implementer', prompt: 'SAME' }] }, env.deps);
      await assert.rejects(() => runDagWorkflow(env.db, {
        name: 'dir-lock', batchId: 'wf-dir-lock', projectDir: subProj,
        steps: [{ id: 's1', member: 'dir-cli', role: 'implementer', prompt: 'SAME' }],
      }, env.deps), /immutable plan digest/i);

      const anchorId = Number(env.db.prepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, 'test.anchor', 'sys', '{}', ?)").run(now).lastInsertRowid);
      for (let i = 1; i <= 60; i += 1) env.db.prepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, 'sys', '{}', ?)").run(`test.seq.${i}`, now);
      env.db.prepare("INSERT INTO task_logs (task_id, stream, text, created_at) VALUES ('sse-gap-t', 'stdout', 'LOG-DURING-DISCONNECT', ?)").run(now);
      const { buf: sseReplay } = await readSseUntil(port, { headers: { 'Last-Event-ID': `ev-${anchorId}` }, match: (b) => b.includes('test.seq.60') && b.includes('LOG-DURING-DISCONNECT'), timeoutMs: 3000 });
      assert.match(sseReplay, /test\.seq\.52/);
      assert.match(sseReplay, /test\.seq\.60/);
      assert.match(sseReplay, /LOG-DURING-DISCONNECT/);

      const t0 = Date.now();
      const asyncDsh = await post('/api/tasks/dispatch', { task_id: 'v13-dsh-async-1', async: true, member: 'dsh', role: 'implementer', project_dir: env.proj, title: 'Slow DSH', prompt: 'go' });
      assert.equal(asyncDsh.status, 202);
      assert.ok(Date.now() - t0 < 1500, 'async:true DSH dispatch must return 202 immediately without blocking on bridge');
      slowDshResolve?.();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(env.db.prepare("SELECT external_id FROM tasks WHERE task_id = 'v13-dsh-async-1'").get().external_id, 'hrun-slow-async');
    } finally {
      slowDshResolve?.();
    }
  });
});

test('v1.4: per-channel telemetry isolation, stalled denominator fix, self-diagnosis, safe auto-heal & learned guardrail injection', () => withTempEnv(async (env) => {
  const now = new Date().toISOString();
  insertTask(env.db, { taskId: 'cl-desk-1', projectDir: env.proj, member: 'claude', role: 'reviewer', channel: 'desktop-native', title: 'Desktop OK', state: 'completed', createdAt: now, completedAt: now });
  for (let i = 1; i <= 2; i += 1) {
    insertTask(env.db, { taskId: `cl-cli-429-${i}`, projectDir: env.proj, member: 'claude', role: 'reviewer', channel: 'claude-cli', title: 'CLI 429', state: 'failed', errorCode: 'CLAUDE_UPSTREAM_429', createdAt: now });
  }
  insertTask(env.db, {
    taskId: 'muse-ok-1', projectDir: env.proj, member: 'muse', role: 'researcher', channel: 'muse-tailnet', title: 'OK',
    state: 'completed', createdAt: '2026-11-25T00:00:00.000Z', updatedAt: '2026-11-25T00:01:00.000Z', completedAt: '2026-11-25T00:01:00.000Z',
  });
  for (let i = 1; i <= 3; i += 1) {
    insertTask(env.db, { taskId: `muse-stall-${i}`, projectDir: env.proj, member: 'muse', role: 'researcher', channel: 'muse-tailnet', title: 'Stalled', state: 'stalled', createdAt: now });
  }

  const tele = computeAgentTelemetry(env.db, { days: 30 });
  assert.equal(tele.channels['claude::desktop-native'].success_rate, 1);
  assert.ok(tele.channels['claude::desktop-native'].reliability_delta >= 0, 'CLI 429 must never penalize Desktop reliability');
  assert.equal(tele.agents.muse.success_rate, 0.25);
  assert.equal(tele.agents.muse.circuit_state, 'open');

  insertTask(env.db, { taskId: 'v14-orphan-1', projectDir: env.proj, member: 'dsh', channel: 'generic-cli', title: 'Orphan', state: 'running', ownerPid: 999999, createdAt: now });
  env.db.prepare("UPDATE member_status SET state = 'cooldown', cooldown_until = '2020-01-01T00:00:00.000Z', cooldown_reason = 'old', cooldown_channel = 'claude-cli' WHERE member = 'claude'").run();
  insertWorktree(env.db, { taskId: 'wt-gone', repoDir: env.proj, worktreePath: path.join(env.wts, 'does-not-exist'), wslPath: '/mnt/d/gone', now });

  const diagBefore = diagnoseSystem(env.db, { worktreeDir: env.wts });
  for (const id of ['dead_owner_orphans', 'expired_cooldowns', 'missing_worktrees', 'repeating_error_clusters']) {
    assert.ok(diagBefore.findings.some((f) => f.id === id));
  }

  const runsBeforeDry = env.db.prepare('SELECT COUNT(*) AS c FROM self_improve_runs').get().c;
  const preview = applySelfHeal(env.db, { apply: false, worktreeDir: env.wts, memoryDir: env.mem });
  assert.equal(preview.applied, false);
  assert.equal(preview.run_id, null);
  assert.equal(env.db.prepare('SELECT COUNT(*) AS c FROM self_improve_runs').get().c, runsBeforeDry);
  assert.equal(env.db.prepare("SELECT state FROM tasks WHERE task_id = 'v14-orphan-1'").get().state, 'running');

  const openWtPath = path.join(env.wts, 'needs-input-wt');
  insertWorktree(env.db, { taskId: 'wt-open-ni', repoDir: env.proj, worktreePath: openWtPath, wslPath: '/mnt/d/ni', now });
  insertTask(env.db, { taskId: 't-open-ni', projectDir: env.proj, member: 'dsh', channel: 'dsh-baton', title: 'Needs input', state: 'needs_input', worktreePath: openWtPath, createdAt: now });

  const healed = applySelfHeal(env.db, { apply: true, recordLessons: true, worktreeDir: env.wts, memoryDir: env.mem });
  assert.equal(healed.applied, true);
  assert.ok(healed.after_score > healed.before_score);
  assert.equal(env.db.prepare("SELECT state FROM tasks WHERE task_id = 'v14-orphan-1'").get().state, 'uncertain');
  assert.equal(env.db.prepare("SELECT cooldown_until FROM member_status WHERE member = 'claude'").get().cooldown_until, null);
  assert.equal(env.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt-gone'").get().state, 'missing');
  assert.equal(env.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt-open-ni'").get().state, 'active');
  assert.ok(healed.recorded_lessons >= 1);

  registerNodeCli(env.db, 'guard-cli', 'process.stdout.write(process.argv[1])', { name: 'Guard CLI', passPrompt: true, promptMode: 'arg' });
  const lesson = saveIncidentLesson(env.db, { project: 'demo-proj', member: 'guard-cli', role: 'implementer', errorCode: 'GUARD_TEST', pattern: 'Guard test pattern', guardrail: 'ALWAYS_VERIFY_CONTRACT_V14' });
  const tWithGuard = await dispatchBackgroundTask(env.db, { taskId: 'v14-guard-on', member: 'guard-cli', role: 'implementer', projectDir: env.proj, prompt: 'BASE-PROMPT' }, env.wsDeps);
  assert.match(tWithGuard.result_text, /ALWAYS_VERIFY_CONTRACT_V14/);
  assert.deepEqual(tWithGuard.meta.applied_lesson_ids, [lesson.id]);

  toggleIncidentLesson(env.db, lesson.id, false);
  const tWithPaused = await dispatchBackgroundTask(env.db, { taskId: 'v14-guard-off', member: 'guard-cli', role: 'implementer', projectDir: env.proj, prompt: 'BASE-PROMPT-2' }, env.wsDeps);
  assert.equal(tWithPaused.result_text.includes('ALWAYS_VERIFY_CONTRACT_V14'), false);
}));

test('v1.4: opt-in closed-loop auto_repair DAG (redacts secrets, stops on duplicate fingerprint) + dashboard self-check/self-heal/lessons APIs', () =>
  withEnvDashboard((env) => ({ dispatchDeps: { ...env.deps, worktreeRoot: env.wts } }), async (env, { req, get, post }) => {
    const repairScript = "const p = process.argv[1] || ''; if (!p.includes('CLOSED-LOOP REPAIR DIAGNOSTIC')) "
      + "{ console.error('FAIL token sk-SECRET1234567890ABCDEF'); process.exit(2); } "
      + "process.stdout.write('REPAIRED-OK:' + (p.includes('sk-SECRET') ? 'LEAKED' : 'REDACTED'));";
    registerNodeCli(env.db, 'repair-cli', repairScript, { name: 'Repair CLI', roles: ['implementer', 'synthesizer'], passPrompt: true, promptMode: 'arg' });
    registerNodeCli(env.db, 'stuck-fail-cli', 'console.error("IDENTICAL-ERR-42"); process.exit(3);', { name: 'Stuck Fail CLI' });

    const wfOk = await runDagWorkflow(env.db, {
      name: 'auto-repair-demo', batchId: 'wf-v14-rep', projectDir: env.proj,
      steps: [
        { id: 'build', member: 'repair-cli', role: 'implementer', prompt: 'BUILD-STEP', auto_repair: { enabled: true, max_repairs: 2 } },
        { id: 'synth', member: 'repair-cli', role: 'synthesizer', depends_on: ['build'], prompt: 'SYNTH-STEP [CLOSED-LOOP REPAIR DIAGNOSTIC]' },
      ],
    }, env.deps);
    assert.equal(wfOk.all_completed, true);
    assert.equal(wfOk.repairs.length, 1);
    assert.equal(wfOk.repairs[0].repair_task_id, 'wf-v14-rep_build_r2');
    assert.equal(env.db.prepare("SELECT result_text FROM tasks WHERE task_id = 'wf-v14-rep_build_r2'").get().result_text, 'REPAIRED-OK:REDACTED');
    assert.ok(listIncidentLessons(env.db).some((l) => l.auto_learned));

    const wfLoop = await runDagWorkflow(env.db, {
      name: 'anti-loop', batchId: 'wf-v14-loop', projectDir: env.proj,
      steps: [{ id: 'broken', member: 'stuck-fail-cli', role: 'implementer', prompt: 'LOOP', auto_repair: { enabled: true, max_repairs: 2 } }],
    }, env.deps);
    assert.equal(wfLoop.all_completed, false);
    assert.equal(wfLoop.repairs.length, 1, 'Identical repeating error fingerprint must stop auto-repair loop');

    const sc = await get('/api/system/self-check');
    assert.equal(sc.status, 200);
    assert.equal(typeof sc.json.health_score, 'number');
    assert.equal((await req({ method: 'POST', pathName: '/api/system/self-heal', headers: { 'Content-Type': 'application/json' }, body: '{"apply":true}' })).status, 403);
    assert.equal((await post('/api/system/self-heal', { apply: 'false' })).status, 400, 'string "false" must be rejected instead of coerced to true');
    const sh = await post('/api/system/self-heal', { apply: false });
    assert.equal(sh.status, 200);
    assert.equal(sh.json.applied, false);

    saveIncidentLesson(env.db, { project: 'demo-proj', member: 'repair-cli', role: 'implementer', errorCode: 'NO_INJ', pattern: 'Suppress test', guardrail: 'MUST_NOT_APPEAR_WHEN_DISABLED' });
    assert.equal((await post('/api/tasks/dispatch', {
      task_id: 'v14-noguard-http', member: 'repair-cli', role: 'implementer', project_dir: env.proj, title: 'No guard', prompt: 'CLOSED-LOOP REPAIR DIAGNOSTIC', inject_guardrails: false,
    })).status, 200);
    assert.equal(env.db.prepare("SELECT prompt FROM tasks WHERE task_id = 'v14-noguard-http'").get().prompt.includes('MUST_NOT_APPEAR_WHEN_DISABLED'), false);

    const lsSave = await post('/api/lessons/save', { project: 'demo-proj', member: 'dsh', role: 'tester', error_code: 'E_UI', pattern: 'UI pattern', guardrail: 'Check CSP' });
    assert.equal(lsSave.status, 200);
    const lsTog = await post('/api/lessons/toggle', { id: lsSave.json.lesson.id, active: false });
    assert.equal(lsTog.status, 200);
    assert.equal(lsTog.json.lesson.active, false);

    assert.equal(typeof (await get('/api/overview')).json.self_improve.health_score, 'number');
    assert.equal(typeof (await handleToolCall(env.db, 'collab_self_check', {})).health_score, 'number');
    assert.equal(TOOLS.length, 57);
  }));

test('v1.5: All-Agent MCP Hub zero-secret scan, live stdio probe, Meta-MCP lazy tool proxy & Dry-Run .bak client sync', () => withTempEnv(async (env) => {
  const cfgDir = path.join(env.dir, 'clients');
  const agyJson = path.join(cfgDir, 'mcp_config.json');
  const codexToml = path.join(cfgDir, 'config.toml');
  const mockMcpPath = path.join(env.dir, 'mock-mcp.mjs');
  const onEchoCall = "else if (m.method === 'tools/call') { const out = String(m.params?.arguments?.text || '').toUpperCase(); "
    + "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: out }] } }) + '\\n'); }";
  writeMockMcpScript(mockMcpPath,
    JSON.stringify([{ name: 'echo_upper', description: 'Uppercase any input text', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } }]),
    onEchoCall);
  writeFiles(cfgDir, {
    'mcp_config.json': JSON.stringify({
      mcpServers: {
        'mock-echo': { command: process.execPath, args: [mockMcpPath], env: { MY_KEY: '${MY_KEY}' } },
        'leaked-srv': { command: 'node', args: ['s.js'], env: { OPENAI_API_KEY: 'sk-proj-1234567890abcdefghijklmnop' } },
      },
    }, null, 2),
    'config.toml': 'model = "gpt-5"\n\n[mcp_servers.old_srv]\ncommand = "node"\nargs = ["old.js"]\n',
  });
  const clientSpecs = [
    { id: 'antigravity', name: 'Antigravity', format: 'json', rootKey: 'mcpServers', paths: [agyJson] },
    { id: 'codex', name: 'Codex', format: 'toml', rootKey: 'mcp_servers', paths: [codexToml] },
  ];

  assert.throws(() => registerMcpServer(env.db, { id: 'bad-env', transport: 'stdio', command: 'node', env: { SECRET: 'raw' } }), /never store plaintext env/i);
  assert.equal(detectInlineSecret('sk-proj-1234567890abcdefghijklmnop'), true);
  assert.equal(detectInlineSecret('${OPENAI_API_KEY}'), false);
  assert.throws(() => resolveSafePlaceholders('${cmd:whoami}'), /disallowed/i);

  const snap = buildMcpHubSnapshot(env.db, { clientSpecs });
  assert.equal(snap.summary.clients_detected, 2);
  assert.equal(snap.servers.find((s) => s.id === 'leaked-srv').secret_inline, true);

  registerMcpServer(env.db, { id: 'mock-echo', name: 'Mock Echo', transport: 'stdio', command: process.execPath, args: [mockMcpPath], env_keys: ['MY_KEY'], group_name: 'test' });
  const probe = await probeMcpServer(env.db, 'mock-echo', { clientSpecs, timeoutMs: 8000 });
  assert.equal(probe.ok, true);
  assert.equal(probe.tools_count, 1);
  assert.equal(probe.tools[0].name, 'echo_upper');

  const found = findMcpTools(env.db, { query: 'uppercase' });
  assert.equal(found.matched_count, 1);
  assert.equal(found.matches[0].server_id, 'mock-echo');
  const proxied = await callMcpServerTool(env.db, { serverId: 'mock-echo', toolName: 'echo_upper', toolArgs: { text: 'collabhub' }, clientSpecs });
  assert.equal(proxied.is_error, false);
  assert.equal(proxied.result.content[0].text, 'COLLABHUB');

  const dry = syncMcpToClient(env.db, { clientId: 'codex', serverIds: ['mock-echo', 'leaked-srv'], confirmed: false, clientSpecs });
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.added, ['mock-echo']);
  assert.equal(dry.blocked_secrets.length, 1);

  const applied = syncMcpToClient(env.db, { clientId: 'codex', serverIds: ['mock-echo'], confirmed: true, clientSpecs });
  assert.equal(applied.applied, true);
  assert.equal(applied.backup_created, true);
  const updatedToml = fs.readFileSync(codexToml, 'utf8');
  assert.ok(updatedToml.includes('model = "gpt-5"') && updatedToml.includes('[mcp_servers.mock-echo]'));
  assert.ok(fs.readdirSync(cfgDir).some((f) => f.startsWith('config.toml.bak.')));

  const snip = generateClientSnippet(env.db, { clientId: 'codex', serverIds: ['mock-echo'], clientSpecs });
  assert.equal(snip.format, 'toml');
  assert.ok(snip.snippet.includes('[mcp_servers.mock-echo]'));
  assert.ok(importDiscoveredMcpServers(env.db, { clientId: 'antigravity', clientSpecs }).imported_count >= 1);
}));

test('v1.5: Cross-Agent Skills & Rules Sync Hub with dialect adaptation, Dry-Run diff & .bak backup', () => withTempEnv((env) => {
  const agySkills = path.join(env.dir, 'agy-skills'), claudeSkills = path.join(env.dir, 'claude-skills'), codexSkills = path.join(env.dir, 'codex-skills');
  fs.mkdirSync(codexSkills, { recursive: true });
  writeFiles(env.dir, {
    'agy-skills/review-gate/SKILL.md': '---\nname: review-gate\ndescription: Canonical review skill\n---\n\nAlways run tests.\n',
    'claude-skills/review-gate/SKILL.md': '---\nname: review-gate\ndescription: Old version\n---\n\nOutdated.\n',
  });
  writeFiles(env.proj, { 'AGENTS.md': '# Project Rules\n\nUse zero dependencies.\n', 'CLAUDE.md': '# Old Claude Rules\n' });
  const skillAdapters = [
    { id: 'antigravity', name: 'Antigravity', dirs: [agySkills] },
    { id: 'claude', name: 'Claude Code', dirs: [claudeSkills] },
    { id: 'codex', name: 'Codex', dirs: [codexSkills] },
  ];

  const snap = buildSkillsRulesSnapshot({ projectDir: env.proj, skillAdapters, workspaceRoot: env.ws });
  assert.equal(snap.summary.skills_total, 1);
  assert.equal(snap.summary.skill_drift_count, 1);
  assert.equal(snap.skills[0].client_presence.claude, 'drifted');
  assert.equal(snap.skills[0].client_presence.codex, 'missing');
  assert.equal(snap.summary.rules_detected, 2);
  assert.equal(snap.summary.rules_drifted, 1);

  const skDry = syncSkillAcrossClients(env.db, { skillName: 'review-gate', sourceClient: 'antigravity', targetClients: ['claude', 'codex'], confirmed: false, skillAdapters });
  assert.equal(skDry.applied, false);
  assert.equal(fs.existsSync(path.join(codexSkills, 'review-gate', 'SKILL.md')), false);

  const skApp = syncSkillAcrossClients(env.db, { skillName: 'review-gate', sourceClient: 'antigravity', targetClients: ['claude', 'codex'], confirmed: true, skillAdapters });
  assert.equal(skApp.applied, true);
  assert.ok(fs.readFileSync(path.join(codexSkills, 'review-gate', 'SKILL.md'), 'utf8').includes('Always run tests.'));
  assert.ok(fs.readdirSync(claudeSkills).some((f) => f.startsWith('review-gate.bak.')));

  const rApp = syncRuleAcrossTargets(env.db, { projectDir: env.proj, sourceRuleId: 'agents-md', targetRuleIds: ['claude-md', 'cursor-rules'], confirmed: true, workspaceRoot: env.ws });
  assert.equal(rApp.applied, true);
  assert.ok(fs.readFileSync(path.join(env.proj, 'CLAUDE.md'), 'utf8').includes('Use zero dependencies.'));
  assert.ok(fs.readFileSync(path.join(env.proj, '.cursor', 'rules', 'project.mdc'), 'utf8').includes('alwaysApply: true'));
  assert.ok(fs.readdirSync(env.proj).some((f) => f.startsWith('CLAUDE.md.bak.')));
}));

test('v1.5: Worktree inline diff comments, rework dispatch, speculative Merge Queue conflict detection & HTTP APIs', () =>
  withEnvDashboard({}, async (env, { get, post }) => {
    initGitRepo(env.proj, { 'shared.txt': 'line1\nline2\n' });
    registerNodeCli(env.db, 'mq-cli', 'console.log("REWORK_DONE:" + process.argv[1].slice(0, 60))', { name: 'MQ CLI', passPrompt: true });

    const wt1 = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-q1', member: 'mq-cli', worktreeRoot: env.wts, workspaceRoot: env.ws });
    const wt2 = createWorktree(env.db, { repoDir: env.proj, taskId: 'wt-q2', member: 'mq-cli', worktreeRoot: env.wts, workspaceRoot: env.ws });
    gitCommitFiles(wt1.worktree_path, { 'shared.txt': 'line1-from-wt1\nline2\n' }, 'wt1 change');
    gitCommitFiles(wt2.worktree_path, { 'shared.txt': 'line1-from-wt2\nline2\n' }, 'wt2 conflicting change');

    const c1 = addWorktreeComment(env.db, { taskId: 'wt-q1', filePath: 'shared.txt', lineNo: 1, side: 'new', body: 'Rename line1 token' });
    const c2 = addWorktreeComment(env.db, { taskId: 'wt-q1', filePath: 'shared.txt', lineNo: 2, side: 'new', body: 'Keep trailing newline' });
    assert.equal(listWorktreeComments(env.db, 'wt-q1').length, 2);
    resolveWorktreeComment(env.db, { commentId: c2.id, status: 'resolved' });

    const rework = await dispatchWorktreeRework(env.db, { taskId: 'wt-q1', member: 'mq-cli', asyncRun: false }, env.wsDeps);
    assert.equal(rework.comments_sent, 1);
    assert.equal(rework.rework_task.state, 'completed');
    assert.equal(listWorktreeComments(env.db, 'wt-q1').find((c) => c.id === c1.id).status, 'sent');

    enqueueMergeQueue(env.db, { taskId: 'wt-q1', priority: 10 });
    enqueueMergeQueue(env.db, { taskId: 'wt-q2', priority: 20 });
    const preflight = validateMergeQueue(env.db);
    assert.equal(preflight.results.find((r) => r.task_id === 'wt-q1').status, 'ready');
    assert.equal(preflight.results.find((r) => r.task_id === 'wt-q2').status, 'conflict');
    assert.ok(preflight.results.find((r) => r.task_id === 'wt-q2').conflict_files.includes('shared.txt'));
    assert.equal(fs.readFileSync(path.join(env.proj, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2\n', 'speculative validation must NOT mutate main');

    const proc = processMergeQueue(env.db, { confirmed: true, cleanup: true });
    assert.equal(proc.merged.length, 1);
    assert.equal(proc.merged[0].task_id, 'wt-q1');
    assert.equal(fs.readFileSync(path.join(env.proj, 'shared.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1-from-wt1\nline2\n');
    assert.equal(listMergeQueue(env.db).find((q) => q.task_id === 'wt-q1').status, 'merged');

    for (const asset of ['i18n.js', 'demo-fleet.js']) assert.equal((await get(`/assets/${asset}`)).status, 200, asset);
    assert.equal((await post('/api/merge-queue/process', { confirmed: 'true' })).status, 400);
  }));

test('v2.0: SEP-1865 MCP App Cockpit, DSH audit security fixes (IPv6 SSRF, sub-file skill drift, MQ TOCTOU), /api/statusline, /cockpit, HUD & 24-bit TUI', () =>
  withEnvDashboard({}, async (env, { get }) => {
    assert.equal(TOOLS.length, 57);
    const cockpitTool = TOOLS.find((t) => t.name === 'collab_cockpit');
    assert.equal(cockpitTool._meta.ui.resourceUri, COCKPIT_RESOURCE_URI);
    assert.ok(cockpitTool._meta['com.google.antigravity/ui'].entrypoints.some((e) => e.type === 'aux_pane'));
    assert.ok(cockpitTool._meta['com.google.antigravity/ui'].entrypoints.some((e) => e.type === 'global'));
    assert.deepEqual(TOOLS.find((t) => t.name === 'collab_cockpit_state')._meta.ui.visibility, ['app']);
    assert.equal(MCP_APP_RESOURCES[0].mimeType, MCP_APP_MIME_TYPE);
    const appHtml = buildCockpitAppHtml();
    assert.ok(appHtml.includes('ui/initialize') && appHtml.includes('2026-01-26') && appHtml.includes('fleetCanvas'));
    assertInlineScriptsValid(appHtml);
    const cockpitSnap = await handleToolCall(env.db, 'collab_cockpit', { tab: 'mcp' });
    assert.equal(cockpitSnap.initial_tab, 'mcp');
    const card = formatCyberHudCard(cockpitSnap);
    assert.ok(card.includes('CollabHub') && card.includes('Fleet'));

    for (const badUrl of ['https://[::ffff:169.254.169.254]/mcp', 'https://[fd00::1]/mcp', 'https://[fe80::1]/mcp']) {
      await assert.rejects(() => assertSafeRemoteUrl(badUrl), /SSRF guard/i);
    }

    const sA = path.join(env.dir, 'sk-a'), sB = path.join(env.dir, 'sk-b');
    writeFiles(env.dir, {
      'sk-a/my-skill/SKILL.md': '---\nname: my-skill\n---\nSame\n', 'sk-b/my-skill/SKILL.md': '---\nname: my-skill\n---\nSame\n',
      'sk-a/my-skill/scripts/run.js': 'console.log(1);\n', 'sk-b/my-skill/scripts/run.js': 'console.log(2);\n',
    });
    const skillAdapters = [{ id: 'a', name: 'A', dirs: [sA] }, { id: 'b', name: 'B', dirs: [sB] }];
    assert.equal(buildSkillsRulesSnapshot({ projectDir: env.proj, workspaceRoot: env.ws, skillAdapters }).skills[0].client_presence.b, 'drifted', 'Sub-file divergence must mark skill drifted');
    fs.writeFileSync(path.join(sA, 'my-skill', 'scripts', 'leak.txt'), 'token=sk-proj-1234567890abcdefghijklmnop\n');
    assert.throws(() => syncSkillAcrossClients(env.db, { skillName: 'my-skill', sourceClient: 'a', targetClients: ['b'], confirmed: false, skillAdapters }), /inline secret/i);

    const sl = await get('/api/statusline');
    assert.equal(sl.status, 200);
    assert.equal(sl.body.includes('\n'), false, '/api/statusline must return compact single-line JSON');
    assert.equal(typeof sl.json.health, 'number');
    const ck = await get('/cockpit');
    assert.equal(ck.status, 200);
    assert.match(ck.body, /CollabHub/);

    assert.equal(detectColorSupport({ stream: { isTTY: true }, env: { NO_COLOR: '1', COLORTERM: 'truecolor' } }).level, 0);
    assert.equal(detectColorSupport({ stream: { isTTY: true }, env: { TERM: 'dumb' } }).level, 0);
    assert.equal(detectColorSupport({ stream: { isTTY: true }, env: { COLORTERM: 'truecolor' } }).level, 3);
    const t0 = performance.now();
    const hudSnap = collectHudSnapshot(env.db, { worktreeDir: env.wts });
    assert.ok(performance.now() - t0 < 200);
    assert.equal(renderStatusLine(hudSnap, { width: 120, colorLevel: 0, frame: 0, format: 'statusline' }).includes('\x1b['), false, 'colorLevel=0 must emit zero ANSI escapes');
    assert.ok(renderStatusLine(hudSnap, { width: 60, colorLevel: 0, frame: 1, format: 'statusline' }).length <= 65);
    const hudCard = renderStatusLine(hudSnap, { width: 72, colorLevel: 0, frame: 0, format: 'card' });
    assert.ok(hudCard.includes('COLLAB HUB') || hudCard.includes('CollabHub'));

    const tuiData = collectTuiData(env.db, { demo: true, projectDir: env.proj });
    assert.equal(TUI_TABS.length, 5);
    for (let tab = 0; tab < 5; tab += 1) {
      const frame = renderTuiFrame(tuiData, { tab, width: 100, height: 26, colorLevel: 0, frame: tab, selectedIndex: 0 });
      assert.equal(frame.split('\n').length, 26);
      assert.equal(frame.includes('\x1b['), false);
    }
  }));

test('v2.0.1: Codex P1 fixes (Meta-MCP app-only visibility guard, MQ CAS validator ownership, Skills bounded manifest, WSL RO DB & Shared Collab Room)', () => withTempEnv(async (env) => {
  registerMcpServer(env.db, { id: 'vis-srv', name: 'Vis Server', transport: 'stdio', command: 'node', args: ['-v'] });
  env.db.prepare('UPDATE mcp_servers SET last_probe_ok = 1, last_probe_tools_count = 2, last_probe_tools_json = ?, updated_at = ? WHERE server_id = ?').run(
    JSON.stringify([
      { name: 'public_tool', description: 'Model callable', _meta: { ui: { resourceUri: 'ui://x/a.html', visibility: ['model', 'app'] } } },
      { name: 'secret_app_tool', description: 'App UI only', _meta: { ui: { visibility: ['app'] } } },
    ]), new Date().toISOString(), 'vis-srv',
  );
  assert.deepEqual(findMcpTools(env.db, { query: 'tool', serverId: 'vis-srv' }).matches.map((m) => m.tool_name), ['public_tool']);
  assert.equal(findMcpTools(env.db, { query: 'tool', serverId: 'vis-srv', includeAppOnly: true }).matches.length, 2);
  await assert.rejects(() => callMcpServerTool(env.db, { serverId: 'vis-srv', toolName: 'secret_app_tool' }), /APP_ONLY_TOOL_FORBIDDEN/);

  insertValidatingMq(env.db, 't-cas', env.proj);
  assert.equal(validateMergeQueue(env.db).queue.find((q) => q.task_id === 't-cas')?.status, 'validating', 'Validator must never touch in-flight validating claim');

  const sOver = path.join(env.dir, 'sk-over'), sDst = path.join(env.dir, 'sk-dst');
  const hugeFiles = { 'huge-skill/SKILL.md': '---\nname: huge-skill\n---\nHi\n' };
  for (let i = 0; i < 65; i += 1) hugeFiles[`huge-skill/f${i}.txt`] = `ok ${i}\n`;
  writeFiles(sOver, hugeFiles);
  assert.throws(() => syncSkillAcrossClients(env.db, {
    skillName: 'huge-skill', sourceClient: 'a', targetClients: ['b'], confirmed: false,
    skillAdapters: [{ id: 'a', name: 'A', dirs: [sOver] }, { id: 'b', name: 'B', dirs: [sDst] }],
  }), /MAX_SKILL_FILES/);

  const roDb = openHubDbReadOnly(env.dbPath);
  assert.ok(roDb.prepare('SELECT COUNT(*) AS c FROM mcp_servers').get().c >= 1);
  roDb.close();

  await assert.rejects(() => createCollabRoom(env.db, { name: '../escape', workspaceRoot: env.ws }), /Invalid room name/);
  const dry = await createCollabRoom(env.db, { name: 'sprint-alpha', goal: 'Joint audit', workspaceRoot: env.ws, confirmed: false, discoverDeps: NOOP_DISCOVER_DEPS });
  assert.equal(dry.dry_run, true);
  assert.equal(fs.existsSync(dry.room_dir), false);
  const created = await createCollabRoom(env.db, { name: 'sprint-alpha', goal: 'Joint audit', workspaceRoot: env.ws, confirmed: true, discoverDeps: NOOP_DISCOVER_DEPS });
  assert.equal(created.dry_run, false);
  assert.equal(created.git_initialized, true);
  for (const rel of ['AGENTS.md', 'CLAUDE.md', 'COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md', 'inbox']) {
    assert.ok(fs.existsSync(path.join(created.room_dir, rel)));
  }
  assert.match(fs.readFileSync(path.join(created.room_dir, 'CLAUDE.md'), 'utf8'), /@AGENTS\.md/);
}));

test('v2.1.0: 5-agent adversarial fixes (DNS loopback SSRF, Meta-MCP cache-miss visibility, MQ MERGE_IN_FLIGHT, UTF-16 secret scan, AbortSignal, RO null DB, piped ANSI HUD & Cockpit picker)', () =>
  withTempEnv(async (env) => {
  await assert.rejects(() => assertSafeRemoteUrl('https://[::ffff:127.0.0.1]/mcp'), /SSRF guard/i);
  await assert.rejects(() => assertSafeRemoteUrl('https://100.64.0.1/mcp'), /SSRF guard/i);
  assert.equal((await assertSafeRemoteUrl('http://127.0.0.1:5291/mail')).host, '127.0.0.1');

  const fakeMcpScript = path.join(env.dir, 'fake-app-mcp.mjs');
  writeMockMcpScript(fakeMcpScript, JSON.stringify([{ name: 'ui_secret', _meta: { ui: { visibility: ['app'] } } }]));
  registerMcpServer(env.db, { id: 'uncached-srv', name: 'Uncached Server', transport: 'stdio', command: process.execPath, args: [fakeMcpScript] });
  await assert.rejects(() => callMcpServerTool(env.db, { serverId: 'uncached-srv', toolName: 'ui_secret' }), /APP_ONLY_TOOL_FORBIDDEN/);
  await assert.rejects(() => callMcpServerTool(env.db, { serverId: 'uncached-srv', toolName: 'nonexistent' }), /TOOL_NOT_FOUND/);

  insertValidatingMq(env.db, 't-lock', env.proj);
  assert.throws(() => enqueueMergeQueue(env.db, { taskId: 't-lock' }), /MERGE_IN_FLIGHT/);
  assert.throws(() => removeMergeQueueItem(env.db, { taskId: 't-lock' }), /MERGE_IN_FLIGHT/);

  const sUtf16 = path.join(env.dir, 'sk-u16'), sUtf16Dst = path.join(env.dir, 'sk-u16-dst');
  writeFiles(sUtf16, {
    'u16-skill/SKILL.md': '---\nname: u16-skill\n---\nClean\n',
    'u16-skill/secret.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('token=sk-proj-1234567890abcdefghijklmnop', 'utf16le')]),
  });
  assert.throws(() => syncSkillAcrossClients(env.db, {
    skillName: 'u16-skill', sourceClient: 'a', targetClients: ['b'], confirmed: false,
    skillAdapters: [{ id: 'a', name: 'A', dirs: [sUtf16] }, { id: 'b', name: 'B', dirs: [sUtf16Dst] }],
  }), /inline secret/i);

  await assert.rejects(() => handleToolCall(env.db, 'collab_roster', {}, { signal: AbortSignal.abort(new Error('CANCELLED_TEST')) }), /CANCELLED_TEST/);

  const missingDbPath = path.join(env.dir, 'never-created', 'hub.db');
  assert.equal(openHubDbReadOnly(missingDbPath), null);
  assert.equal(fs.existsSync(path.dirname(missingDbPath)), false);

  assert.ok(detectColorSupport({ stream: { isTTY: false }, env: {}, allowPipedAnsi: true }).level >= 1);
  assert.equal(detectColorSupport({ stream: { isTTY: false }, env: { NO_COLOR: '1' }, allowPipedAnsi: true }).level, 0);

  const cockpitHtml = buildCockpitAppHtml();
  assert.ok(cockpitHtml.includes('id="qdProject"') && cockpitHtml.includes('dispatchInFlight') && cockpitHtml.includes('/api/tasks/poll'));
  assertInlineScriptsValid(cockpitHtml);

  const dryPlan = await createCollabRoom(env.db, { name: 'sprint-alpha', workspaceRoot: env.ws, confirmed: false, discoverDeps: NOOP_DISCOVER_DEPS });
  assert.ok(Array.isArray(dryPlan.files_plan) && dryPlan.files_plan.some((f) => f.file === 'CLAIMS.md' && f.action === 'write'));
}));

test('v2.2.0: Living Shared Rooms dual-layer leases, Artifact Vault, Handoff Pack, Consensus veto, Budgets, Triggers, Heartbeat, Stale Reconcile, i18n.js & 6-Tab Cockpit', () =>
  withEnvDashboard((env) => ({ worktreeRoot: env.wts, memoryDir: env.mem }), async (env, { url }) => {
    const roomRes = await createCollabRoom(env.db, { name: 'room-v22', goal: 'Ship v2.2.0 safely', createGitRepo: false, workspaceRoot: env.ws, confirmed: true, discoverDeps: NOOP_DISCOVER_DEPS });
    assert.equal(roomRes.ok, true);
    assert.ok(fs.existsSync(path.join(roomRes.room_dir, 'CLAIMS.md')) && fs.existsSync(path.join(roomRes.room_dir, 'ROOM-LOG.md')));

    const claim1 = claimRoomPath(env.db, { roomId: roomRes.room_id, pathGlob: 'src/api/*', ownerAgent: 'codex', ttlMinutes: 20 });
    assert.equal(claim1.status, 'active');
    assert.throws(() => claimRoomPath(env.db, { roomId: roomRes.room_id, pathGlob: 'src/api/routes.mjs', ownerAgent: 'claude' }), /CLAIM_CONFLICT/);
    assert.equal(renewRoomClaim(env.db, { claimId: claim1.claim_id, ownerAgent: 'codex', ttlMinutes: 45 }).status, 'active');
    const claimsMd = fs.readFileSync(path.join(roomRes.room_dir, 'CLAIMS.md'), 'utf8');
    assert.match(claimsMd, /src\/api\/\*/);
    assert.match(claimsMd, /codex/);

    writeFiles(roomRes.room_dir, {
      'inbox/codex/clean.md': '# Clean Deliverable\nReady for merge.\n',
      'inbox/codex/leak.md': 'token=sk-proj-1234567890abcdefghijklmnop\n',
      'inbox/claude/overlap.md': 'blocked by codex claim',
    });
    assert.throws(() => promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'codex', relPath: 'leak.md', destRelPath: 'src/api/leak.md', confirmed: true }), /inline secret/i);
    assert.throws(() => promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'claude', relPath: 'overlap.md', destRelPath: 'src/api/overlap.md', confirmed: true }), /CLAIM_CONFLICT/);
    assert.equal(promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'codex', relPath: 'clean.md', destRelPath: 'src/api/clean.md', confirmed: false }).dry_run, true);
    assert.equal(promoteInboxFile(env.db, { roomId: roomRes.room_id, agent: 'codex', relPath: 'clean.md', destRelPath: 'src/api/clean.md', confirmed: true }).dry_run, false);
    assert.ok(fs.existsSync(path.join(roomRes.room_dir, 'src', 'api', 'clean.md')));
    assert.throws(() => renewRoomClaim(env.db, { claimId: claim1.claim_id }), /owner_agent is required/i);
    assert.throws(() => releaseRoomClaim(env.db, { claimId: claim1.claim_id, ownerAgent: 'claude' }), /CLAIM_CONFLICT/);
    releaseRoomClaim(env.db, { claimId: claim1.claim_id, ownerAgent: 'codex' });
    env.db.prepare("UPDATE room_claims SET lease_expires_at = '2020-01-01T00:00:00.000Z', status = 'active' WHERE claim_id = ?").run(claim1.claim_id);
    assert.equal(reconcileStaleClaimsInAllRooms(env.db).expired, 1);

    const art = putArtifact(env.db, {
      roomId: roomRes.room_id, name: 'audit.md', author: 'muse',
      content: 'Key sk-proj-1234567890abcdefghijklmnop ok\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----\n',
    });
    assert.equal(art.secrets_redacted, true);
    const gotArt = getArtifact(env.db, art.artifact_id);
    assert.match(gotArt.content, /\[REDACTED_KEY\]/);
    assert.match(gotArt.content, /\[REDACTED_PRIVATE_KEY\]/);
    assert.equal(gotArt.content.includes('sk-proj-'), false);
    assert.equal(gotArt.content.includes('BEGIN RSA PRIVATE KEY'), false);
    assert.equal(listArtifacts(env.db, { roomId: roomRes.room_id }).length, 1);

    assert.throws(() => buildHandoffPack(env.db, { projectDir: path.join(env.dir, 'outside-jail'), ...env.wsDeps }));
    const pack = buildHandoffPack(env.db, { projectDir: env.proj, roomId: roomRes.room_id, targetMember: 'claude', saveArtifact: true, ...env.wsDeps });
    assert.ok(pack.bytes > 80 && pack.artifact?.artifact_id);
    assert.match(pack.markdown, /room-v22/);

    await assert.rejects(() => handleToolCall(env.db, 'collab_consensus', { action: 'create', topic: 'bad bool', auto_dispatch: 'false' }), /strict boolean/i);
    const { round } = await createConsensusRound(env.db, { roomId: roomRes.room_id, topic: 'Approve v2.2 release?', members: ['agy', 'codex', 'claude', 'muse'] });
    recordConsensusVote(env.db, { roundId: round.round_id, member: 'agy', stance: 'approve', confidence: 0.95 });
    recordConsensusVote(env.db, { roundId: round.round_id, member: 'codex', stance: 'approve', confidence: 0.9, blockers: ['P0: fix leak'] });
    const synth = synthesizeConsensus(env.db, round.round_id);
    assert.equal(synth.status, 'synthesized');
    assert.equal(synth.verdict.decision, 'needs_modification');
    assert.equal(synth.verdict.hard_blockers.length, 1);

    setBudgetPolicy(env.db, { policyId: 'bud_tok', scopeType: 'agent', scopeId: 'dsh', dailyTokenLimit: 100, onExceed: 'block' });
    const oldIso = new Date().toISOString();
    insertTask(env.db, {
      taskId: 'bud_t1', member: 'dsh', role: 'reviewer', channel: 'dsh-baton', projectDir: env.proj, state: 'completed',
      evidenceJson: { model: 'm', usage: { total_tokens: 500 } }, createdAt: oldIso, completedAt: oldIso,
    });
    assert.equal(evaluateBudget(env.db, { member: 'dsh', projectDir: env.proj }).action, 'block');
    await assert.rejects(() => dispatchBackgroundTask(env.db, { member: 'dsh', role: 'reviewer', projectDir: env.proj, title: 'blocked', prompt: 'blocked' }, env.wsDeps), /BUDGET_EXCEEDED/);
    deleteBudgetPolicy(env.db, 'bud_tok');

    assert.throws(() => saveTrigger(env.db, { name: 'bad', action: 'shell_exec' }), /Disallowed trigger action/);
    const trg = saveTrigger(env.db, { name: 'Health Check', action: 'self_check', intervalSec: 5 });
    assert.equal(trg.interval_sec, 60);
    assert.equal(runTriggerNow(env.db, trg.trigger_id).status, 'ok');
    assert.ok(listTriggers(env.db).length >= 1);

    assert.equal(touchPassiveDesktopHeartbeat(env.db, 'codex', 'Codex Desktop'), true);
    assert.equal(touchPassiveDesktopHeartbeat(env.db, 'codex', 'Codex Desktop'), false);
    const staleAt = new Date(Date.now() - 48 * 3600 * 1000).toISOString(), freshAt = new Date().toISOString();
    insertTask(env.db, { taskId: 'stale_t1', member: 'muse', role: 'reviewer', channel: 'muse-tailnet', projectDir: env.proj, title: 'old', prompt: 'old', state: 'needs_input', createdAt: staleAt });
    insertTask(env.db, { taskId: 'fresh_t1', member: 'muse', role: 'reviewer', channel: 'muse-tailnet', projectDir: env.proj, title: 'live', prompt: 'live', state: 'needs_input', createdAt: freshAt });
    assert.equal(reconcileStaleTasks(env.db, { taskIds: [], confirmed: true }).reconciled_count, 0);
    const dryStale = reconcileStaleTasks(env.db, { confirmed: false });
    assert.ok(dryStale.count === 1 && dryStale.candidates[0].task_id === 'stale_t1');
    assert.equal(reconcileStaleTasks(env.db, { taskIds: ['stale_t1'], resolution: 'cancelled', confirmed: true }).reconciled_count, 1);
    assert.equal(env.db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('fresh_t1').state, 'needs_input');

    assert.equal(sanitizeTerminalText('ok\x1b]52;c;AAAA\x07\x1b[2J!'), 'ok!');
    assert.equal(env.db.prepare('PRAGMA user_version').get().user_version, 320);
    assert.ok(I18N.en && I18N.zh && I18N.en['brand.upgrade'].includes('MCP tools'));
    assert.equal(typeof collectHudSnapshot(env.db).rooms?.active_claims, 'number');
    const tuiSnap = collectTuiData(env.db);
    assert.ok(Array.isArray(tuiSnap.agents) && tuiSnap.rooms?.available === true);
    assert.equal((await fetch(`${url}/assets/i18n.js`)).status, 200);
    assert.equal((await fetch(`${url}/api/rooms`)).status, 200);
    const cockpitHtml = buildCockpitAppHtml();
    for (const marker of ['data-tab="rooms"', 'id="btnMcpImportAll"', 'id="btnTdLogs"', 'id="btnMqProcess"', 'qdProj.options', 'Confirm Room?', 'task_ids: idsToClean']) {
      assert.ok(cockpitHtml.includes(marker));
    }
    assertInlineScriptsValid(cockpitHtml);
    deleteArtifact(env.db, art.artifact_id);
    assert.ok(pruneExpiredArtifacts(env.db).checked_at);
  }));
