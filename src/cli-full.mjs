import { parseArgs } from './cli-args.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAutostartStatus, installAutostart, removeAutostart } from './autostart.mjs';
import {
  APP_ROOT, APP_VERSION, DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT, ensureRuntimeDirs,
} from './config.mjs';
import {
  addSteeringNote, auditRuleParity, buildReviewInbox, buildTraceReplay,
  computeSteeringIdempotencyKey, detectWorktreeCollisions, listHandoffContracts,
} from './collab-v4.mjs';
import { createDashboardServer, startReadOnlyAutoPoller } from './dashboard.mjs';
import { getMemberStatuses, openHubDb, openHubDbReadOnly, openTerminalDbReadOnly, parseTaskRow, pruneRetentionTables } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, listWorkspaceProjects, runSystemDoctor } from './doctor.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from './artifacts.mjs';
import {
  decideApprovalRequest, expireStaleApprovals, listApprovalRequests, listExecutionBrakes,
} from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import {
  analyzeArchitectureHealth, computeAssetCoverage, computeBlastRadius, distillGraphContext, rankAssetsPageRank, scanProjectAssets,
} from './dual-graph.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, pollBatchTasks, sweepOrphanTasks } from './executors.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { buildGlanceState, runHudCli } from './hud.mjs';
import { buildA2AAgentCard, exportOtlpGenAiTraces } from './interop.mjs';
import { auditTokenEfficiency, getLiveAgentUsageAsync } from './live-usage.mjs';
import { installNativePlugins } from './plugin-installer.mjs';
import { planDispatch, probeAllMembers } from './prober.mjs';
import { buildMcpHubSnapshot, findMcpTools, importDiscoveredMcpServers, probeMcpServer, syncMcpToClient } from './mcp-hub.mjs';
import { MCP_PROFILE_NAMES } from './mcp-server.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { enqueueMergeQueue, listMergeQueue, processMergeQueue, validateMergeQueue } from './merge-queue.mjs';
import { runPlaybook } from './playbooks.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { listAgents, registerAgent, removeAgent } from './registry.mjs';
import { decomposeFirstPrinciplesSquad, planWorkOrder } from './router.mjs';
import { encodeToon } from './toon.mjs';
import {
  analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask,
  listImprovementItems, recordImprovementItem, resolveImprovementItem, verifyUpgradeTask,
} from './evolution-api.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson } from './self-improve.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { runDogfoodAudit } from './dogfood.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import {
  convertDocToMd, getCassStats, getToolkitStatus, packRepoRepomix,
  reindexSessionsCass, runBeads, searchAstGrep, searchSessionsCass,
} from './toolkit.mjs';
import { deleteTrigger, listTriggers, runTriggerNow, saveTrigger, startTriggerScheduler } from './triggers.mjs';
import { bootstrapWorkspace } from './bootstrap.mjs';
import { buildSessionBrief } from './session-hooks.mjs';
import { applySetup, planSetup } from './setup.mjs';
import { startInteractiveTui } from './tui.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook, startWebhookDispatcher } from './webhooks.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import {
  appendRoomLog, claimRoomPath, createCollabRoom, getRoomStatus, listCollabRooms,
  promoteInboxFile, reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim, stageInboxFile,
} from './workspace-room.mjs';
import { verifyWorktree } from './worktree.mjs';
import { auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';

const [cmd, ...rawArgs] = process.argv.slice(2);

if (cmd === 'start' || cmd === 'dashboard' || cmd === 'serve' || cmd === 'web') {
  const portIdx = rawArgs.indexOf('--port');
  const portEq = rawArgs.find((a) => a.startsWith('--port='));
  const rawPort = portIdx >= 0 ? rawArgs[portIdx + 1] : portEq?.slice('--port='.length) ?? DASHBOARD_PORT;
  const port = Number(rawPort);
  if (!String(rawPort ?? '').trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Invalid --port. Expected an integer from 0 to 65535.');
    process.exit(1);
  }
  ensureRuntimeDirs();
  const db = openHubDb();
  pruneRetentionTables(db);
  sweepOrphanTasks(db);
  const server = createDashboardServer(db, { host: DASHBOARD_HOST, port });
  let poller = null;
  let triggerSched = null;
  let webhookDisp = null;
  const gracefulExit = async () => {
    poller?.stop();
    triggerSched?.stop();
    webhookDisp?.stop();
    await server.shutdown();
    try { db.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', gracefulExit);
  process.on('SIGTERM', gracefulExit);
  server.listen(port, DASHBOARD_HOST, () => {
    const baseUrl = `http://${DASHBOARD_HOST}:${server.address().port}`;
    const wantsJson = rawArgs.includes('--json') || !process.stdout.isTTY;
    if (wantsJson) {
      console.log(JSON.stringify({
        event: 'dashboard.listening',
        version: APP_VERSION,
        url: baseUrl,
        app_root: APP_ROOT,
        workspace_root: WORKSPACE_ROOT,
        pid: process.pid,
      }));
    } else {
      console.log([
        `CollabHub v${APP_VERSION} Mission Control is live (pid ${process.pid})`,
        `  Web Workbench:    ${baseUrl}`,
        `  Interactive Demo: ${baseUrl}/?demo=1`,
        `  Quick Setup:      npm run setup  (or: collab-hub setup --confirm)`,
      ].join('\n'));
    }
    probeAllMembers(db).catch(() => {});
    poller = startReadOnlyAutoPoller(db);
    triggerSched = startTriggerScheduler(db);
    webhookDisp = startWebhookDispatcher(db);
  });
} else {
  const RAW_RO_CMDS = new Set([
    'hud', 'tui', 'glance', 'brief', 'arch-health', 'compress', 'a2a-card', 'workspaces',
    'inbox', 'trace', 'worktree-collisions', 'rule-parity', 'handoffs',
  ]);
  const { positionals, flags } = parseArgs(rawArgs);
  const readSession = cmd === 'session' && (flags.surface === 'desktop'
    || ['providers', 'capabilities', 'list', 'get', 'status'].includes(positionals[0] || 'providers'));
  const isReadOnlyCmd = readSession || RAW_RO_CMDS.has(cmd)
    || (cmd === 'quality' && !rawArgs.includes('--record'))
    || (cmd === 'skills-hub' && rawArgs.includes('guide'));
  const useWslHttpBridge = process.platform !== 'win32' && cmd === 'steer' && !process.env.COLLAB_HUB_DB_PATH;
  let db;

  const flag = (name, fallback = null) => (flags[name] !== undefined && flags[name] !== true ? flags[name] : fallback);

  const commands = {
    init() {
      console.log(JSON.stringify({ ok: true, app_root: APP_ROOT, workspace_root: WORKSPACE_ROOT, initialized: true }, null, 2));
    },
    async probe() {
      console.log(JSON.stringify({ ...(await probeAllMembers(db)), toolkit: getToolkitStatus() }, null, 2));
    },
    agents() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') {
        console.log(JSON.stringify(listAgents(db, { includeDisabled: true }), null, 2));
      } else if (sub === 'add') {
        const agentId = flag('id') || positionals[1];
        const name = flag('name') || positionals[2] || agentId;
        const driver = flag('driver') || positionals[3];
        const cfgRaw = flag('config', '{}');
        console.log(JSON.stringify(registerAgent(db, {
          agentId,
          name,
          driver,
          roles: String(flag('roles', 'researcher,reviewer')).split(',').map((s) => s.trim()).filter(Boolean),
          config: JSON.parse(cfgRaw),
        }), null, 2));
      } else if (sub === 'remove') {
        console.log(JSON.stringify(removeAgent(db, flag('id') || positionals[1]), null, 2));
      } else {
        throw new Error(`Unknown agents subcommand "${sub}". Use: list | add | remove`);
      }
    },
    tasks() {
      const taskId = positionals[0] || flag('id');
      if (taskId) {
        const row = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
        const events = row ? db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 30').all(taskId) : [];
        console.log(JSON.stringify({ task: row, events }, null, 2));
      } else {
        const lim = Math.max(1, Math.min(100, Number(flag('limit', '20'))));
        const rows = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(lim).map(parseTaskRow);
        console.log(JSON.stringify({ count: rows.length, tasks: rows }, null, 2));
      }
    },
    memory() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') {
        console.log(JSON.stringify(listMemoryNotes(db, { project: flag('project'), limit: Number(flag('limit', '20')) }), null, 2));
      } else if (sub === 'search') {
        const q = positionals.slice(1).join(' ') || flag('query', '');
        console.log(JSON.stringify(searchMemoryNotes(db, { query: q, project: flag('project'), limit: Number(flag('limit', '15')) }), null, 2));
      } else if (sub === 'write') {
        console.log(JSON.stringify(writeMemoryNote(db, {
          project: flag('project', 'workspace'),
          slug: flag('slug'),
          title: flag('title'),
          content: flag('content'),
          tags: String(flag('tags', '')).split(',').map((s) => s.trim()).filter(Boolean),
          author: flag('author', 'cli'),
        }), null, 2));
      } else {
        throw new Error(`Unknown memory subcommand "${sub}". Use: list | search | write`);
      }
    },
    async session() {
      const { runSessionClient } = await import('./session-client.mjs');
      const dir = flag('dir');
      const checkLogin=flags['check-login']===true;
      if(checkLogin && (!['providers','capabilities'].includes(positionals[0] || 'providers') || flag('surface','cli')!=='cli')) {
        throw new Error('--check-login requires session providers on the CLI surface');
      }
      let packet;
      const withContext = flags['context-stdin'] === true;
      if (withContext && !['create','resume','continue'].includes(positionals[0])) throw new Error('--context-stdin requires session create or resume');
      if (positionals[0] === 'review' || withContext) {
        if (process.stdin.isTTY) throw new Error(withContext ? 'Pipe a JSON object with stable and dynamic strings into stdin' : 'Pipe a JSON object with spec, diff and evidence into session review');
        const { MAX_PROMPT_BYTES } = await import('./config.mjs');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of process.stdin) {
          bytes += chunk.length;
          if (bytes > MAX_PROMPT_BYTES) throw new Error('Session input exceeds the prompt limit');
          chunks.push(chunk);
        }
        packet = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
      }
      const result = await runSessionClient(db, {
        review_packet: withContext ? undefined : packet, turn_context: withContext ? packet : undefined,
        check_login: checkLogin, retry_before_send: flags['retry-before-send'] === true,
        provider_stopped: flags['provider-stopped'] === true,
        outcome: flag('outcome') ?? undefined, note: flag('note') ?? undefined,
        action: positionals[0] || 'providers',
        provider: flag('provider') ?? undefined, project_dir: dir && !path.isAbsolute(dir) ? path.resolve(dir) : dir,
        session_id: flag('session-id') ?? undefined, prompt: flag('prompt'),
        runtime: flag('runtime', 'native'), surface: flag('surface', 'cli'),
        request_id: flag('request-id'), approval_id: flag('approval'), intent: flag('intent', 'review'),
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.ok === false) process.exitCode = 1;
    },
    async dispatch() {
      console.log(JSON.stringify(await dispatchBackgroundTask(db, {
        member: flag('member') || 'auto',
        role: flag('role', 'researcher'),
        projectDir: flag('dir') || process.cwd(),
        title: flag('title'),
        prompt: flag('prompt'),
        batchId: flag('batch'),
        autoFallback: Boolean(flags.fallback),
        injectGraphContext: Boolean(flags['graph-context']),
        approvalId: flag('approval') || null,
        intentId: flag('intent') || null,
        missionId: flag('mission') || null,
        waitSec: Number(flag('wait', '0')),
      }), null, 2));
    },
    async poll() {
      console.log(JSON.stringify(await pollBackgroundTask(db, positionals[0] || flag('id'), { waitSec: Number(flag('wait', '10')) }), null, 2));
    },
    async 'poll-batch'() {
      console.log(JSON.stringify(await pollBatchTasks(db, { batchId: positionals[0] || flag('batch'), waitSec: Number(flag('wait', '10')) }), null, 2));
    },
    async cancel() {
      console.log(JSON.stringify(await cancelTask(db, positionals[0] || flag('id'), {
        reason: flag('reason', 'Cancelled via CLI'),
        force: Boolean(flags.force),
      }), null, 2));
    },
    logs() {
      console.log(JSON.stringify(getTaskLogs(positionals[0] || flag('id'), db), null, 2));
    },
    async resume() {
      console.log(JSON.stringify(await resumeDagWorkflow(db, {
        batchId: positionals[0] || flag('batch'),
        waitSec: Number(flag('wait', '15')),
        saveReportToMemory: !flags['no-memory'],
      }), null, 2));
    },
    async 'verify-worktree'() {
      console.log(JSON.stringify(await verifyWorktree(db, {
        taskId: positionals[0] || flag('id'),
        preset: flag('preset', 'auto'),
      }), null, 2));
    },
    async pack() {
      console.log(JSON.stringify(await packRepoRepomix({
        projectDir: positionals[0] || flag('dir') || process.cwd(),
        include: flag('include'),
        ignore: flag('ignore'),
        maxChars: Number(flag('max-chars', '24000')),
      }), null, 2));
    },
    async ast() {
      console.log(JSON.stringify(await searchAstGrep({
        projectDir: flag('dir') || process.cwd(),
        pattern: positionals[0] || flag('pattern'),
        lang: flag('lang'),
        maxMatches: Number(flag('max', '40')),
      }), null, 2));
    },
    async sessions() {
      const query = positionals.join(' ') || flag('query', '');
      console.log(JSON.stringify(await searchSessionsCass({
        query,
        limit: Number(flag('limit', '8')),
        agent: flag('agent'),
      }), null, 2));
    },
    async 'cass-index'() {
      console.log(JSON.stringify(await reindexSessionsCass({ full: Boolean(flags.full) }), null, 2));
    },
    async doc2md() {
      console.log(JSON.stringify(await convertDocToMd({ filePath: positionals[0] || flag('file'), maxChars: Number(flag('max-chars', '32000')) }), null, 2));
    },
    async beads() {
      console.log(JSON.stringify(await runBeads({
        projectDir: flag('dir') || process.cwd(),
        action: positionals[0] || 'list',
        title: flag('title'),
        description: flag('desc'),
        issueId: flag('id'),
      }), null, 2));
    },
    async playbook() {
      const pbName = positionals[0];
      const pbDir = flag('dir') || positionals[1] || process.cwd();
      const membersRaw = flag('members');
      console.log(JSON.stringify(await runPlaybook(db, {
        playbook: pbName,
        projectDir: pbDir,
        goal: flag('goal', ''),
        members: membersRaw ? membersRaw.split(',').map((s) => s.trim()).filter(Boolean) : null,
        include: flag('include'),
        astPattern: flag('ast'),
        astLang: flag('lang'),
        docPath: flag('doc'),
        sessionQuery: flag('sessions') || flag('query'),
      }), null, 2));
    },
    async discover() {
      console.log(JSON.stringify(await discoverLocalAgents(db), null, 2));
    },
    async doctor() {
      const rep = await runSystemDoctor(db);
      if (flags.backup) rep.backup = createHotBackup(db);
      console.log(JSON.stringify(rep, null, 2));
    },
    'self-check'() {
      console.log(JSON.stringify(diagnoseSystem(db), null, 2));
    },
    'self-heal'() {
      if (flags.apply !== undefined && flags.apply !== true && flags.apply !== 'true' && flags.apply !== 'false') {
        throw new Error('--apply accepts only true/false or bare flag');
      }
      console.log(JSON.stringify(applySelfHeal(db, {
        apply: flags.apply === true || flags.apply === 'true',
        recordLessons: flags['no-lessons'] ? false : true,
      }), null, 2));
    },
    lessons() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify({ lessons: listIncidentLessons(db) }, null, 2));
      else if (sub === 'save') {
        console.log(JSON.stringify({
          lesson: saveIncidentLesson(db, {
            project: flag('project', '*'),
            member: flag('member', '*'),
            role: flag('role', '*'),
            errorCode: flag('code', ''),
            pattern: flag('pattern'),
            guardrail: flag('guardrail'),
          }),
        }, null, 2));
      } else if (sub === 'toggle') {
        console.log(JSON.stringify({ lesson: toggleIncidentLesson(db, Number(positionals[1] || flag('id')), flags.active !== 'false' && !flags.disable) }, null, 2));
      } else throw new Error(`Unknown lessons subcommand "${sub}". Use: list | save | toggle`);
    },
    backup() {
      console.log(JSON.stringify(createHotBackup(db), null, 2));
    },
    metrics() {
      console.log(JSON.stringify(computeAgentTelemetry(db, { days: Number(flag('days', '30')) }), null, 2));
    },
    workspaces() {
      console.log(JSON.stringify(listWorkspaceProjects(), null, 2));
    },
    recipes() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify(listRecipes(db), null, 2));
      else if (sub === 'save') console.log(JSON.stringify(saveRecipe(db, { recipeId: flag('id') || positionals[1], title: flag('title'), role: flag('role', 'researcher'), tags: flag('tags', ''), prompt: flag('prompt') }), null, 2));
      else if (sub === 'delete') console.log(JSON.stringify(deleteRecipe(db, flag('id') || positionals[1]), null, 2));
      else throw new Error(`Unknown recipes subcommand "${sub}". Use: list | save | delete`);
    },
    async workflow() {
      const wfFile = positionals[0] || flag('file');
      if (!wfFile) throw new Error('Pass a workflow JSON file path: collab-hub workflow <file.json>');
      const spec = JSON.parse(fs.readFileSync(wfFile, 'utf8'));
      console.log(JSON.stringify(await runDagWorkflow(db, {
        name: spec.name || 'cli-dag',
        batchId: spec.batch_id || null,
        projectDir: flag('dir') || spec.project_dir || process.cwd(),
        steps: spec.steps || [],
        waitSec: Number(flag('wait', String(spec.wait_sec ?? 15))),
        saveReportToMemory: spec.save_report_to_memory !== false,
      }), null, 2));
    },
    'export-batch'() {
      const rep = buildBatchMarkdownReport(db, positionals[0] || flag('batch'));
      if (flags.json) console.log(JSON.stringify(rep, null, 2));
      else console.log(rep.markdown);
    },
    async toolkit() {
      console.log(JSON.stringify({ ...getToolkitStatus(), cass_archive: await getCassStats() }, null, 2));
    },
    async 'mcp-hub'() {
      const sub = positionals[0] || 'snapshot';
      if (sub === 'snapshot') console.log(JSON.stringify(buildMcpHubSnapshot(db), null, 2));
      else if (sub === 'import') console.log(JSON.stringify(importDiscoveredMcpServers(db, { clientId: flag('client') }), null, 2));
      else if (sub === 'probe') console.log(JSON.stringify(await probeMcpServer(db, positionals[1] || flag('id')), null, 2));
      else if (sub === 'find-tools') console.log(JSON.stringify(findMcpTools(db, { query: positionals.slice(1).join(' ') || flag('q', '') }), null, 2));
      else if (sub === 'sync') console.log(JSON.stringify(syncMcpToClient(db, { clientId: flag('client') || positionals[1], confirmed: flags.confirm === true }), null, 2));
      else throw new Error(`Unknown mcp-hub subcommand "${sub}". Use: snapshot | import | probe | find-tools | sync`);
    },
    'skills-hub'() {
      const sub = positionals[0] || 'snapshot';
      if (sub === 'snapshot') console.log(JSON.stringify(buildSkillsRulesSnapshot({ projectDir: flag('dir') || WORKSPACE_ROOT }), null, 2));
      else if (sub === 'sync-skill') console.log(JSON.stringify(syncSkillAcrossClients(db, { skillName: flag('skill') || positionals[1], sourceClient: flag('from'), targetClients: flag('to') ? String(flag('to')).split(',') : [], confirmed: flags.confirm === true }), null, 2));
      else if (sub === 'sync-rule') console.log(JSON.stringify(syncRuleAcrossTargets(db, { projectDir: flag('dir') || WORKSPACE_ROOT, sourceRuleId: flag('from', 'agents-md'), targetRuleIds: flag('to') ? String(flag('to')).split(',') : [], confirmed: flags.confirm === true }), null, 2));
      else if (sub === 'guide') {
        console.log(JSON.stringify(recommendSkillsAndGuides({
          query: flag('query', positionals.slice(1).join(' ')),
          topic: flag('topic', ''),
          projectDir: flag('dir') || WORKSPACE_ROOT,
          limit: Number(flag('limit', '10')),
        }), null, 2));
      }
      else throw new Error(`Unknown skills-hub subcommand "${sub}". Use: snapshot | sync-skill | sync-rule | guide`);
    },
    async tui() {
      await startInteractiveTui(db, {
        demo: Boolean(flags.demo),
        fps: Number(flag('fps', '8')),
        width: flag('width') ? Number(flag('width')) : undefined,
        height: flag('height') ? Number(flag('height')) : undefined,
        projectDir: flag('dir') || WORKSPACE_ROOT,
        reopenDb: openTerminalDbReadOnly,
      });
    },
    async hud() {
      const hud = await runHudCli(db, {
        format: flag('format', 'statusline'),
        watch: Boolean(flags.watch),
        intervalMs: Number(flag('interval', '250')),
        width: flag('width') ? Number(flag('width')) : undefined,
        reopenDb: openTerminalDbReadOnly,
      });
      await hud.done;
    },
    async room() {
      const sub = positionals[0] || 'list';
      if (sub === 'create') {
        console.log(JSON.stringify(await createCollabRoom(db, {
          name: positionals[1] || flag('name'),
          goal: flag('goal', ''),
          projectDir: flag('dir') || null,
          writeAgentPointers: flags['no-pointers'] !== true,
          agents: flag('agents') ? String(flag('agents')).split(',').map((s) => s.trim()).filter(Boolean) : ['agy', 'codex', 'claude', 'dsh', 'muse'],
          createGitRepo: flags['no-git'] !== true,
          autoRegisterClis: flag('cli') ? String(flag('cli')).split(',').map((s) => s.trim()).filter(Boolean) : [],
          launchApps: flag('launch') ? String(flag('launch')).split(',').map((s) => s.trim()).filter(Boolean) : [],
          confirmed: flags.confirm === true,
          workspaceRoot: flag('root') || WORKSPACE_ROOT,
        }), null, 2));
      } else if (sub === 'list') {
        console.log(JSON.stringify({ rooms: listCollabRooms(db) }, null, 2));
      } else if (sub === 'status') {
        console.log(JSON.stringify({ room: getRoomStatus(db, positionals[1] || flag('room') || flag('id')) }, null, 2));
      } else if (sub === 'claim') {
        console.log(JSON.stringify({
          claim: claimRoomPath(db, {
            roomId: flag('room') || positionals[1],
            pathGlob: flag('path') || positionals[2],
            ownerAgent: flag('agent') || flag('owner') || positionals[3],
            ttlMinutes: Number(flag('ttl', '30')),
            notes: flag('notes', ''),
          }),
        }, null, 2));
      } else if (sub === 'renew') {
        console.log(JSON.stringify({
          claim: renewRoomClaim(db, { claimId: flag('claim') || positionals[1], ownerAgent: flag('agent') || null, ttlMinutes: Number(flag('ttl', '30')) }),
        }, null, 2));
      } else if (sub === 'release') {
        console.log(JSON.stringify({
          claim: releaseRoomClaim(db, { claimId: flag('claim') || null, roomId: flag('room') || null, pathGlob: flag('path') || null, ownerAgent: flag('agent') || null }),
        }, null, 2));
      } else if (sub === 'log') {
        console.log(JSON.stringify({
          entry: appendRoomLog(db, { roomId: flag('room') || positionals[1], actor: flag('actor', 'cli'), kind: flag('kind', 'note'), message: flag('message') || positionals.slice(2).join(' ') }),
        }, null, 2));
      } else if (sub === 'stage') {
        console.log(JSON.stringify(stageInboxFile(db, {
          roomId: flag('room') || positionals[1],
          agent: flag('agent') || positionals[2],
          relPath: flag('file') || positionals[3],
          content: flag('content') || (flag('src-file') ? fs.readFileSync(flag('src-file'), 'utf8') : ''),
          overwrite: flags['no-overwrite'] !== true,
        }), null, 2));
      } else if (sub === 'promote') {
        console.log(JSON.stringify(promoteInboxFile(db, {
          roomId: flag('room') || positionals[1],
          agent: flag('agent') || positionals[2],
          relPath: flag('file') || positionals[3],
          destRelPath: flag('dest') || null,
          taskScope: flag('scope', ''),
          confirmed: flags.confirm === true,
          approvalId: flag('approval') || null,
        }), null, 2));
      } else if (sub === 'reconcile-stale') {
        console.log(JSON.stringify(reconcileStaleClaimsInAllRooms(db), null, 2));
      } else {
        throw new Error(`Unknown room subcommand "${sub}". Use: create | list | status | claim | renew | release | log | stage | promote | reconcile-stale`);
      }
    },
    handoff() {
      console.log(JSON.stringify(buildHandoffPack(db, {
        projectDir: flag('dir') || WORKSPACE_ROOT,
        roomId: flag('room') || null,
        targetMember: flag('member') || null,
        saveArtifact: Boolean(flags.save),
      }), null, 2));
    },
    async consensus() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify({ rounds: listConsensusRounds(db, { roomId: flag('room') || null }) }, null, 2));
      else if (sub === 'create') console.log(JSON.stringify(await createConsensusRound(db, { roomId: flag('room') || null, topic: flag('topic') || positionals.slice(1).join(' '), autoDispatch: Boolean(flags.dispatch) }), null, 2));
      else if (sub === 'vote') console.log(JSON.stringify({ round: recordConsensusVote(db, { roundId: flag('round') || positionals[1], member: flag('member'), stance: flag('stance'), confidence: Number(flag('confidence', '0.85')), rationale: flag('rationale', '') }) }, null, 2));
      else if (sub === 'sync') console.log(JSON.stringify(await syncConsensusVotesFromTasks(db, flag('round') || positionals[1], { poll: Boolean(flags.poll), waitSec: Number(flag('wait', '0')), autoSynthesize: Boolean(flags['auto-synthesize']) }), null, 2));
      else if (sub === 'synthesize') console.log(JSON.stringify({ round: synthesizeConsensus(db, flag('round') || positionals[1]) }, null, 2));
      else throw new Error(`Unknown consensus subcommand "${sub}". Use: list | create | vote | sync | synthesize`);
    },
    artifacts() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify({ artifacts: listArtifacts(db, { roomId: flag('room') || null }) }, null, 2));
      else if (sub === 'get') console.log(JSON.stringify({ artifact: getArtifact(db, positionals[1] || flag('id')) }, null, 2));
      else if (sub === 'put') console.log(JSON.stringify({ artifact: putArtifact(db, { roomId: flag('room') || null, name: flag('name') || positionals[1], content: flag('content') || fs.readFileSync(flag('file'), 'utf8'), author: flag('author', 'cli') }) }, null, 2));
      else if (sub === 'delete') console.log(JSON.stringify(deleteArtifact(db, positionals[1] || flag('id')), null, 2));
      else if (sub === 'prune') console.log(JSON.stringify(pruneExpiredArtifacts(db), null, 2));
      else throw new Error(`Unknown artifacts subcommand "${sub}". Use: list | get | put | delete | prune`);
    },
    budget() {
      const sub = positionals[0] || 'evaluate';
      if (sub === 'list') console.log(JSON.stringify({ policies: listBudgetPolicies(db) }, null, 2));
      else if (sub === 'evaluate') console.log(JSON.stringify(evaluateBudget(db, { member: flag('member') || null, projectDir: flag('dir') || null }), null, 2));
      else if (sub === 'set') console.log(JSON.stringify({ policy: setBudgetPolicy(db, { scopeType: flag('scope', 'agent'), scopeId: flag('id', '*'), dailyCallLimit: flag('calls') ? Number(flag('calls')) : null, dailyTokenLimit: flag('tokens') ? Number(flag('tokens')) : null, onExceed: flag('on-exceed', 'warn') }) }, null, 2));
      else if (sub === 'delete') console.log(JSON.stringify(deleteBudgetPolicy(db, positionals[1] || flag('id')), null, 2));
      else throw new Error(`Unknown budget subcommand "${sub}". Use: list | evaluate | set | delete`);
    },
    triggers() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify({ triggers: listTriggers(db) }, null, 2));
      else if (sub === 'save') console.log(JSON.stringify({ trigger: saveTrigger(db, { name: flag('name') || positionals[1], kind: flag('kind', 'interval'), action: flag('action'), intervalSec: Number(flag('interval', '900')), eventMatch: flag('event') || null }) }, null, 2));
      else if (sub === 'run') console.log(JSON.stringify(runTriggerNow(db, positionals[1] || flag('id')), null, 2));
      else if (sub === 'delete') console.log(JSON.stringify(deleteTrigger(db, positionals[1] || flag('id')), null, 2));
      else throw new Error(`Unknown triggers subcommand "${sub}". Use: list | save | run | delete`);
    },
    'reconcile-stale'() {
      console.log(JSON.stringify(reconcileStaleTasks(db, {
        taskIds: flag('ids') ? String(flag('ids')).split(',').map((s) => s.trim()).filter(Boolean) : null,
        resolution: flag('resolution', 'cancelled'),
        note: flag('note', ''),
        confirmed: flags.confirm === true,
      }), null, 2));
    },
    async setup() {
      const profile = flag('profile', 'cockpit');
      const clients = flag('clients') ? String(flag('clients')).split(',').map((s) => s.trim()).filter(Boolean) : null;
      const installHud = flags['no-hud'] !== true;
      const installHooks = flags['no-hooks'] !== true;
      const hydrateWorkspace = flags.bootstrap === true;
      const regClis = flags['no-clis'] !== true;
      const out = flags.confirm === true
        ? await applySetup(db, {
          profile, clients, installClaudeStatusLine: installHud, installHooks, hydrateWorkspace, registerLocalClis: regClis, confirmed: true,
        })
        : await planSetup(db, {
          profile, clients, installClaudeStatusLine: installHud, installHooks, registerLocalClis: regClis,
        });
      if (flags.autostart === true && flags.confirm === true) {
        out.autostart = await installAutostart({ confirmed: true, force: flags.force === true });
      }
      console.log(JSON.stringify(out, null, 2));
    },
    async cockpit() {
      const targetPort = Number(flag('port', String(DASHBOARD_PORT))) || DASHBOARD_PORT;
      const baseUrl = `http://${DASHBOARD_HOST}:${targetPort}`;
      const isDock = flags.dock === true || cmd === 'cockpit';
      const targetUrl = isDock ? `${baseUrl}/cockpit?mode=dock` : baseUrl;
      const checkAlive = async () => {
        try {
          const r = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(900) });
          return r.ok;
        } catch { return false; }
      };
      let alive = await checkAlive();
      if (!alive && !flags['no-start']) {
        const child = spawn(process.execPath, [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/collab-hub.mjs'), 'start', '--port', String(targetPort)], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
        for (let i = 0; i < 15; i += 1) {
          await new Promise((r) => setTimeout(r, 200));
          alive = await checkAlive();
          if (alive) break;
        }
      }
      const trySpawn = (exe, args) => {
        try {
          const p = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
          p.unref();
          return true;
        } catch { return false; }
      };
      if (flags.split === true) {
        const cliSelf = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/collab-hub.mjs');
        let splitMode = 'manual';
        if (process.platform === 'win32') {
          if (trySpawn('wt.exe', ['-w', '0', 'sp', '-V', '-s', '0.28', process.execPath, cliSelf, 'hud', '--watch'])) {
            splitMode = 'windows-terminal-split';
          }
        } else if (process.env.TMUX) {
          if (trySpawn('tmux', ['split-window', '-h', '-l', '36', '-d', `${process.execPath} "${cliSelf}" hud --watch`])) {
            splitMode = 'tmux-sidebar';
          }
        }
        console.log(JSON.stringify({ ok: true, daemon_online: alive, url: targetUrl, mode: 'split-hud', launcher: splitMode }, null, 2));
      } else {
        let launcher = 'manual';
        if (!flags['no-launch']) {
          if (process.platform === 'win32') {
            const edge = [
              path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
              path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            ].find((p) => fs.existsSync(p));
            const chrome = [
              path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
              path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            ].find((p) => fs.existsSync(p));
            const browserExe = chrome || edge;
            if (browserExe && isDock && trySpawn(browserExe, [`--app=${targetUrl}`, '--window-size=440,860'])) {
              launcher = path.basename(browserExe) + ' --app';
              if (flags.pin === true) {
                const psPin = `Add-Type -Name W -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);'; for($i=0;$i -lt 16;$i++){ $p = Get-Process | Where-Object { $_.MainWindowTitle -like '*CollabHub*' } | Select-Object -First 1; if($p -and $p.MainWindowHandle -ne 0){ [N.W]::SetWindowPos($p.MainWindowHandle, [IntPtr](-1), 0, 0, 0, 0, 3); break }; Start-Sleep -Milliseconds 400 }`;
                trySpawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psPin]);
                launcher += ' --pin-topmost';
              }
            } else {
              trySpawn('cmd.exe', ['/c', 'start', '', targetUrl]);
              launcher = 'shell-open';
            }
          } else if (process.platform === 'darwin') {
            trySpawn('open', [targetUrl]);
            launcher = 'open';
          } else {
            trySpawn('xdg-open', [targetUrl]);
            launcher = 'xdg-open';
          }
        }
        console.log(JSON.stringify({ ok: true, daemon_online: alive, url: targetUrl, mode: isDock ? 'resident-dock' : 'workbench', launcher }, null, 2));
      }
    },
    async autostart() {
      const sub = positionals[0] || 'status';
      if (sub === 'status') console.log(JSON.stringify(await getAutostartStatus(), null, 2));
      else if (sub === 'install') console.log(JSON.stringify(await installAutostart({ confirmed: flags.confirm === true, force: flags.force === true }), null, 2));
      else if (sub === 'remove') console.log(JSON.stringify(await removeAutostart({ confirmed: flags.confirm === true }), null, 2));
      else throw new Error(`Unknown autostart subcommand "${sub}". Use: status | install | remove`);
    },
    async usage() {
      const out = flags.audit
        ? auditTokenEfficiency(db, { includeLocalScan: !flags['no-scan'] })
        : (flags.traces
          ? exportOtlpGenAiTraces(db, {
            batchId: flag('batch') || null,
            taskId: flag('task') || null,
            limit: Number(flag('limit', '50')),
          })
          : await getLiveAgentUsageAsync(db, {
            includeLocalScan: !flags['no-scan'],
            includeOllama: flags.ollama !== false,
          }));
      console.log(flag('format') === 'toon' ? encodeToon(out) : JSON.stringify(out, null, 2));
    },
    plan() {
      const planPrompt = flag('prompt', positionals.join(' '));
      const planOut = planDispatch(db, {
        role: flag('role', 'researcher'),
        prompt: planPrompt,
        title: flag('title', ''),
        taskCategory: flag('category'),
        complexity: flag('complexity'),
        strategy: flag('strategy', 'balanced'),
        requireBackgroundAuto: flags.bg === true,
      });
      if (flags.squad === true) {
        planOut.squad = decomposeFirstPrinciplesSquad(getMemberStatuses(db), {
          goal: planPrompt || '',
        });
      }
      if (flags['work-order'] === true) {
        planOut.work_order = planWorkOrder(getMemberStatuses(db), {
          goal: planPrompt || '',
          projectDir: flag('dir') || null,
          strategy: flag('strategy', 'balanced'),
        });
      }
      console.log(flag('format') === 'toon' ? encodeToon(planOut) : JSON.stringify(planOut, null, 2));
    },
    async evolve() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') {
        console.log(JSON.stringify(listImprovementItems(db, { status: flag('status') || null, category: flag('category') || null, limit: Number(flag('limit', '50')) }), null, 2));
      } else if (sub === 'record') {
        console.log(JSON.stringify(recordImprovementItem(db, {
          source: flag('source', 'manual'),
          category: flag('category', 'reliability'),
          severity: flag('severity', 'medium'),
          project: flag('project', '*'),
          component: flag('component', '*'),
          title: flag('title') || positionals.slice(1).join(' '),
          evidenceSummary: flag('evidence', ''),
          rootCause: flag('root-cause', ''),
          proposedFix: flag('fix', ''),
        }), null, 2));
      } else if (sub === 'analyze') {
        console.log(JSON.stringify(await analyzeEvolutionOpportunities(db, { syncBeads: Boolean(flags.beads), projectDir: flag('dir') || WORKSPACE_ROOT }), null, 2));
      } else if (sub === 'tune') {
        console.log(JSON.stringify(applyEvolutionTuning(db, { days: Number(flag('days', '30')) }), null, 2));
      } else if (sub === 'upgrade') {
        console.log(JSON.stringify(await dispatchUpgradeTask(db, { itemId: flag('id') || positionals[1], projectDir: flag('dir') || WORKSPACE_ROOT, member: flag('member') || null, waitSec: Number(flag('wait', '0')), approvalId: flag('approval') || null }), null, 2));
      } else if (sub === 'verify') {
        console.log(JSON.stringify(await verifyUpgradeTask(db, { itemId: flag('id') || positionals[1], preset: flag('preset', 'auto'), enqueue: flags['no-enqueue'] !== true }), null, 2));
      } else if (sub === 'resolve') {
        console.log(JSON.stringify(resolveImprovementItem(db, { itemId: flag('id') || positionals[1], status: flag('status', 'applied'), note: flag('note', '') }), null, 2));
      } else {
        throw new Error(`Unknown evolve subcommand "${sub}". Use: list | record | analyze | tune | upgrade | verify | resolve`);
      }
    },
    'install-plugins'() {
      const ides = flag('ides') ? String(flag('ides')).split(',').map((s) => s.trim()).filter(Boolean) : null;
      console.log(JSON.stringify(installNativePlugins({ confirmed: flags.confirm === true, ides }), null, 2));
    },
    async webhooks() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify({ webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] }, null, 2));
      else if (sub === 'save') console.log(JSON.stringify({ webhook: await saveWebhook(db, { name: flag('name') || positionals[1], format: flag('format', 'generic'), url: flag('url'), secretEnv: flag('secret-env'), events: flag('events') ? String(flag('events')).split(',') : ['*'] }) }, null, 2));
      else if (sub === 'delete') console.log(JSON.stringify(deleteWebhook(db, positionals[1] || flag('id')), null, 2));
      else if (sub === 'test') console.log(JSON.stringify(await deliverWebhook(db, positionals[1] || flag('id'), { event_type: 'webhook.test', actor: 'cli', payload: { message: 'CollabHub CLI webhook test' } }), null, 2));
      else throw new Error(`Unknown webhooks subcommand "${sub}". Use: list | save | delete | test`);
    },
    'merge-queue'() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') console.log(JSON.stringify({ queue: listMergeQueue(db) }, null, 2));
      else if (sub === 'enqueue') console.log(JSON.stringify(enqueueMergeQueue(db, { taskId: positionals[1] || flag('task'), priority: Number(flag('priority', '100')) }), null, 2));
      else if (sub === 'validate') console.log(JSON.stringify(validateMergeQueue(db), null, 2));
      else if (sub === 'process') console.log(JSON.stringify(processMergeQueue(db, { confirmed: flags.confirm === true }), null, 2));
      else throw new Error(`Unknown merge-queue subcommand "${sub}". Use: list | enqueue | validate | process`);
    },
    graph() {
      const sub = positionals[0] || 'coverage';
      if (sub === 'scan') {
        console.log(JSON.stringify(scanProjectAssets(db, {
          projectDir: flag('dir') || null,
          project: flag('project'),
          maxFiles: Number(flag('max', '200')),
        }), null, 2));
      } else if (sub === 'coverage') {
        console.log(JSON.stringify(computeAssetCoverage(db, {
          project: flag('project'),
          missionId: flag('mission'),
        }), null, 2));
      } else if (sub === 'rank') {
        const focusRaw = flag('focus', '');
        console.log(JSON.stringify(rankAssetsPageRank(db, {
          project: flag('project'),
          focusAssets: focusRaw ? String(focusRaw).split(',').map((s) => s.trim()).filter(Boolean) : [],
          limit: Number(flag('limit', '30')),
        }), null, 2));
      } else if (sub === 'impact') {
        const rawTargets = positionals[1] || flag('target') || '';
        const targetAssets = String(rawTargets).split(',').map((s) => s.trim()).filter(Boolean);
        console.log(JSON.stringify(computeBlastRadius(db, {
          project: flag('project'),
          targetAssets,
          maxDepth: Number(flag('depth', '4')),
        }), null, 2));
      } else if (sub === 'distill') {
        const focusRaw = flag('focus', '');
        console.log(distillGraphContext(db, {
          project: flag('project'),
          missionId: flag('mission'),
          focusFiles: focusRaw ? String(focusRaw).split(',').map((s) => s.trim()).filter(Boolean) : [],
          maxChars: Number(flag('max', '1800')),
        }));
      } else if (sub === 'stuck') {
        console.log(JSON.stringify(detectStuckPatterns(db, {
          windowMinutes: Number(flag('window', '120')),
          project: flag('project'),
          batchId: flag('batch'),
          missionId: flag('mission'),
        }), null, 2));
      } else {
        throw new Error(`Unknown graph subcommand "${sub}". Use: scan | coverage | rank | impact | distill | stuck`);
      }
    },
    async approvals() {
      const sub = positionals[0] || 'list';
      if (sub === 'list') {
        console.log(JSON.stringify(listApprovalRequests(db, { status: flag('status'), limit: Number(flag('limit', '50')) }), null, 2));
      } else if (sub === 'brakes') {
        console.log(JSON.stringify({ brakes: listExecutionBrakes(db, { project: flag('project') }) }, null, 2));
      } else if (sub === 'approve') {
        const approvalId = positionals[1] || flag('id');
        console.log(JSON.stringify({ approval: decideApprovalRequest(db, { approvalId, decision: 'approve', decidedBy: flag('by', 'cli'), note: flag('note', '') }) }, null, 2));
      } else if (sub === 'reject') {
        const approvalId = positionals[1] || flag('id');
        console.log(JSON.stringify({ approval: decideApprovalRequest(db, { approvalId, decision: 'reject', decidedBy: flag('by', 'cli'), note: flag('note', '') }) }, null, 2));
      } else if (sub === 'resume') {
        const approvalId = positionals[1] || flag('id');
        console.log(JSON.stringify(await approveAndResumeWithRuntime(db, {
          approvalId,
          decidedBy: flag('by', 'cli'),
          note: flag('note', ''),
          allowAlreadyApproved: flags['allow-approved'] === true,
        }), null, 2));
      } else if (sub === 'expire') {
        console.log(JSON.stringify(expireStaleApprovals(db), null, 2));
      } else {
        throw new Error(`Unknown approvals subcommand "${sub}". Use: list | brakes | approve | reject | resume | expire`);
      }
    },
    'a2a-card'() {
      console.log(JSON.stringify(buildA2AAgentCard(db), null, 2));
    },
    bootstrap() {
      console.log(JSON.stringify(bootstrapWorkspace(db, {
        workspaceRoot: flag('dir', WORKSPACE_ROOT),
        maxRepos: Number(flag('max-repos', '6')),
      }), null, 2));
    },
    brief() {
      const res = buildSessionBrief(db, {
        projectDir: flag('dir') || null,
        client: flag('client', 'cli'),
        mode: flag('mode', 'standard'),
      });
      console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
    },
    glance() {
      const res = buildGlanceState(db);
      if (flags.json === true || flag('format') === 'json') {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.compact_text);
      }
    },
    async dogfood() {
      const res = await runDogfoodAudit(db, {
        projectDir: flag('dir') ? path.resolve(flag('dir')) : process.cwd(),
        baseUrl: flag('url') || null,
        spawnEphemeralServer: flags.ephemeral === true || !flag('url'),
        recordItems: flags['no-record'] !== true,
        includeArchHealth: flags['arch-health'] === true,
      });
      console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
    },
    quality() {
      const rawFiles = flag('files', '');
      const files = rawFiles ? String(rawFiles).split(',').map((s) => s.trim()).filter(Boolean) : null;
      const res = auditDeliverableQuality(db, {
        projectDir: flag('dir') ? path.resolve(flag('dir')) : WORKSPACE_ROOT,
        files,
        project: flag('project') || null,
        maxFiles: Number(flag('max', '160')),
        strict: flags.strict === true,
        recordReceipt: flags.record === true,
        actor: flag('actor', 'cli'),
        taskId: flag('task') || null,
      });
      console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
    },
    'design-md'() {
      const res = scaffoldDesignSystemMd({
        projectDir: flag('dir') ? path.resolve(flag('dir')) : null,
        projectName: flag('name') || null,
        preset: flag('preset', 'precision-obsidian'),
        outputPath: flag('out', 'DESIGN.md'),
        write: flags.write === true,
        overwrite: flags.overwrite === true,
      });
      console.log(JSON.stringify(res, null, 2));
    },
    'vibe-spec'() {
      const res = scaffoldVibeSpecMd({
        projectDir: flag('dir') ? path.resolve(flag('dir')) : null,
        projectName: flag('name') || null,
        goal: flag('goal', positionals.join(' ')),
        outputPath: flag('out', 'SPEC.md'),
        write: flags.write === true,
        overwrite: flags.overwrite === true,
      });
      console.log(JSON.stringify(res, null, 2));
    },
    'arch-health'() {
      const res = analyzeArchitectureHealth(db, {
        projectDir: flag('dir') ? path.resolve(flag('dir')) : WORKSPACE_ROOT,
        project: flag('project') || null,
        maxFiles: Number(flag('max', '200')),
        persistScan: false,
      });
      console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
    },
    compress() {
      const targetFile = flag('file', '');
      let rawInput = flag('text', positionals.join(' '));
      if (targetFile) {
        const absFile = path.resolve(targetFile);
        const st = fs.statSync(absFile);
        if (st.size > 5 * 1024 * 1024) throw new Error('Input file exceeds 5MB limit');
        rawInput = fs.readFileSync(absFile, 'utf8');
      } else if (!rawInput && flags.stdin === true) {
        rawInput = fs.readFileSync(0, 'utf8');
      }
      const res = compressContextPayload(rawInput, {
        mode: flag('mode', 'auto'),
        maxChars: Number(flag('max-chars', '12000')),
      });
      console.log(JSON.stringify(res, null, 2));
    },
    inbox() {
      const res = buildReviewInbox(db, { projectDir: flag('dir') || process.cwd() });
      console.log(JSON.stringify(res, null, 2));
    },
    async steer() {
      const idempotencyKey = flag('idempotency-key') || `cli_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
      const expectedSteeringId = computeSteeringIdempotencyKey(idempotencyKey);
      const payload = {
        task_id: flag('task') || null,
        room_id: flag('room') || null,
        priority: flag('priority', 'high'),
        instruction: flag('instruction') || positionals.join(' '),
        idempotency_key: idempotencyKey,
      };
      let res = null;
      let httpFailure = null;
      if (process.platform !== 'win32' && !process.env.COLLAB_HUB_DB_PATH) {
        const base = `http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`;
        try {
          const r = await fetch(`${base}/api/tasks/steer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', Origin: base },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(4000),
          });
          if (r.ok) {
            res = { transport: 'wsl-single-writer-http', ...(await r.json()) };
          } else {
            httpFailure = `HTTP ${r.status}: ${await r.text().catch(() => r.statusText)}`;
          }
        } catch (err) {
          // Ambiguous network/timeout outcome: inspect original server state before retrying or falling back
          const qs = new URLSearchParams();
          if (payload.task_id) qs.set('task_id', payload.task_id);
          if (payload.room_id) qs.set('room_id', payload.room_id);
          try {
            const check = await fetch(`${base}/api/v4/steering?${qs.toString()}`, { signal: AbortSignal.timeout(2500) });
            if (check.ok) {
              const body = await check.json();
              const existing = (body?.notes || []).find((n) => n.steering_id === expectedSteeringId);
              if (existing) {
                res = { transport: 'wsl-single-writer-http', ok: true, deduplicated: true, note: existing };
              } else {
                const retry = await fetch(`${base}/api/tasks/steer`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', Origin: base },
                  body: JSON.stringify(payload),
                  signal: AbortSignal.timeout(4000),
                });
                if (retry.ok) {
                  res = { transport: 'wsl-single-writer-http', ...(await retry.json()) };
                } else {
                  httpFailure = `HTTP ${retry.status}: ${await retry.text().catch(() => retry.statusText)}`;
                }
              }
            }
          } catch {
            // Confirm daemon is truly offline via health check before local DB fallback
            try {
              const hc = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
              if (hc.ok) httpFailure = String(err?.message || err);
            } catch { /* daemon offline; safe to fall back to local write below */ }
          }
        }
      }
      if (httpFailure && !res) {
        console.error(JSON.stringify({ ok: false, error: httpFailure }, null, 2));
        process.exitCode = 1;
      } else {
        if (!res) {
          const writeDb = db || openHubDb();
          res = {
            ok: true,
            note: addSteeringNote(writeDb, {
              taskId: payload.task_id,
              roomId: payload.room_id,
              priority: payload.priority,
              instruction: payload.instruction,
              idempotencyKey,
            }),
          };
          if (!db) writeDb.close();
        }
        console.log(JSON.stringify(res, null, 2));
      }
    },
    handoffs() {
      console.log(JSON.stringify({ handoffs: listHandoffContracts(db, { batchId: flag('batch') || null, taskId: flag('task') || null }) }, null, 2));
    },
    trace() {
      console.log(JSON.stringify(buildTraceReplay(db, { batchId: flag('batch') || null, taskId: flag('task') || null }), null, 2));
    },
    'worktree-collisions'() {
      console.log(JSON.stringify(detectWorktreeCollisions(db, { projectDir: flag('dir') || process.cwd() }), null, 2));
    },
    'rule-parity'() {
      console.log(JSON.stringify(auditRuleParity({ projectDir: flag('dir') || process.cwd() }), null, 2));
    },
  };
  const aliases = new Map([['roster', 'probe'], ['agent', 'agents'], ['open', 'cockpit']]);
  try {
    const name = aliases.get(cmd) || cmd;
    if (!Object.hasOwn(commands, name)) {
      throw new Error(`Unknown command "${cmd}". Run collab-hub --help for usage.`);
    }
    if (!isReadOnlyCmd) ensureRuntimeDirs();
    if (name === 'tui' || name === 'hud') db = await openTerminalDbReadOnly();
    else db = isReadOnlyCmd ? openHubDbReadOnly() : (useWslHttpBridge ? null : openHubDb());
    if (readSession && !db) db = openHubDb(':memory:');
    await commands[name]();
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: String(err.message || err),
      ...(cmd === 'session' && { code: err.code, approval_id: err.approval?.approval_id, request_id: err.request_id, session: err.session }) }, null, 2));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
