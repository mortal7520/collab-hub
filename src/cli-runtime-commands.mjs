import fs from 'node:fs';
import path from 'node:path';
import { runSub, splitCsv } from './cli-args.mjs';
import { APP_ROOT, WORKSPACE_ROOT } from './config.mjs';

const mod = (name) => import(`./${name}.mjs`);
const resolveOptDir = (flag, fallback) => (flag('dir') ? path.resolve(flag('dir')) : fallback);
const sub = (name, group, def, build) => async (ctx) => runSub(group, ctx.positionals[0] || def, build(await mod(name), ctx));

export const commands = {
  init: () => ({ ok: true, app_root: APP_ROOT, workspace_root: WORKSPACE_ROOT, initialized: true }),
  async probe({ db }) {
    const [{ probeAllMembers }, { getToolkitStatus }] = await Promise.all([mod('prober'), mod('toolkit')]);
    return { ...(await probeAllMembers(db)), toolkit: getToolkitStatus() };
  },
  agents: sub('registry', 'agents', 'list', (r, { db, flag, positionals }) => ({
    list: () => r.listAgents(db, { includeDisabled: true }),
    add: () => {
      const agentId = flag('id') || positionals[1];
      return r.registerAgent(db, { agentId, name: flag('name') || positionals[2] || agentId, driver: flag('driver') || positionals[3], roles: splitCsv(flag('roles', 'researcher,reviewer')), config: JSON.parse(flag('config', '{}')) });
    },
    remove: () => r.removeAgent(db, flag('id') || positionals[1]),
  })),
  discover: async ({ db }) => (await mod('discovery')).discoverLocalAgents(db),
  async doctor({ db, flags }) {
    const d = await mod('doctor');
    const rep = await d.runSystemDoctor(db);
    if (flags.backup) rep.backup = d.createHotBackup(db);
    return rep;
  },
  'self-check': async ({ db }) => (await mod('self-improve')).diagnoseSystem(db),
  async 'self-heal'({ db, flags }) {
    if (flags.apply !== undefined && ![true, 'true', 'false'].includes(flags.apply)) throw new Error('--apply accepts only true/false or bare flag');
    return (await mod('self-improve')).applySelfHeal(db, { apply: flags.apply === true || flags.apply === 'true', recordLessons: !flags['no-lessons'] });
  },
  lessons: sub('self-improve', 'lessons', 'list', (si, { db, flag, flags, positionals }) => ({
    list: () => ({ lessons: si.listIncidentLessons(db) }),
    save: () => ({ lesson: si.saveIncidentLesson(db, { project: flag('project', '*'), member: flag('member', '*'), role: flag('role', '*'), errorCode: flag('code', ''), pattern: flag('pattern'), guardrail: flag('guardrail') }) }),
    toggle: () => ({ lesson: si.toggleIncidentLesson(db, Number(positionals[1] || flag('id')), flags.active !== 'false' && !flags.disable) }),
  })),
  backup: async ({ db }) => (await mod('doctor')).createHotBackup(db),
  metrics: async ({ db, flag }) => (await mod('telemetry')).computeAgentTelemetry(db, { days: Number(flag('days', '30')) }),
  workspaces: async () => (await mod('doctor')).listWorkspaceProjects(),
  'reconcile-stale': async ({ db, flag, flags }) => (await mod('self-improve')).reconcileStaleTasks(db, { taskIds: flag('ids') ? splitCsv(flag('ids')) : null, resolution: flag('resolution', 'cancelled'), note: flag('note', ''), confirmed: flags.confirm === true }),

  memory: sub('memory', 'memory', 'list', (m, { db, flag, positionals }) => ({
    list: () => m.listMemoryNotes(db, { project: flag('project'), limit: Number(flag('limit', '20')) }),
    search: () => m.searchMemoryNotes(db, { query: positionals.slice(1).join(' ') || flag('query', ''), project: flag('project'), limit: Number(flag('limit', '15')) }),
    write: () => m.writeMemoryNote(db, { project: flag('project', 'workspace'), slug: flag('slug'), title: flag('title'), content: flag('content'), tags: splitCsv(flag('tags', '')), author: flag('author', 'cli') }),
  })),
  pack: async ({ flag, positionals }) => (await mod('toolkit')).packRepoRepomix({ projectDir: positionals[0] || flag('dir') || process.cwd(), include: flag('include'), ignore: flag('ignore'), maxChars: Number(flag('max-chars', '24000')) }),
  ast: async ({ flag, positionals }) => (await mod('toolkit')).searchAstGrep({ projectDir: flag('dir') || process.cwd(), pattern: positionals[0] || flag('pattern'), lang: flag('lang'), maxMatches: Number(flag('max', '40')) }),
  sessions: async ({ flag, positionals }) => (await mod('toolkit')).searchSessionsCass({ query: positionals.join(' ') || flag('query', ''), limit: Number(flag('limit', '8')), agent: flag('agent') }),
  'cass-index': async ({ flags }) => (await mod('toolkit')).reindexSessionsCass({ full: Boolean(flags.full) }),
  doc2md: async ({ flag, positionals }) => (await mod('toolkit')).convertDocToMd({ filePath: positionals[0] || flag('file'), maxChars: Number(flag('max-chars', '32000')) }),
  beads: async ({ flag, positionals }) => (await mod('toolkit')).runBeads({ projectDir: flag('dir') || process.cwd(), action: positionals[0] || 'list', title: flag('title'), description: flag('desc'), issueId: flag('id') }),
  async toolkit() {
    const t = await mod('toolkit');
    return { ...t.getToolkitStatus(), cass_archive: await t.getCassStats() };
  },
  'mcp-hub': sub('mcp-hub', 'mcp-hub', 'snapshot', (m, { db, flag, flags, positionals }) => ({
    snapshot: () => m.buildMcpHubSnapshot(db),
    import: () => m.importDiscoveredMcpServers(db, { clientId: flag('client') }),
    probe: () => m.probeMcpServer(db, positionals[1] || flag('id')),
    'find-tools': () => m.findMcpTools(db, { query: positionals.slice(1).join(' ') || flag('q', '') }),
    sync: () => m.syncMcpToClient(db, { clientId: flag('client') || positionals[1], confirmed: flags.confirm === true }),
  })),
  'skills-hub': sub('skills-hub', 'skills-hub', 'snapshot', (s, { db, flag, flags, positionals }) => {
    const dir = flag('dir') || WORKSPACE_ROOT;
    return {
      snapshot: () => s.buildSkillsRulesSnapshot({ projectDir: dir }),
      'sync-skill': () => s.syncSkillAcrossClients(db, { skillName: flag('skill') || positionals[1], sourceClient: flag('from'), targetClients: flag('to') ? String(flag('to')).split(',') : [], confirmed: flags.confirm === true }),
      'sync-rule': () => s.syncRuleAcrossTargets(db, { projectDir: dir, sourceRuleId: flag('from', 'agents-md'), targetRuleIds: flag('to') ? String(flag('to')).split(',') : [], confirmed: flags.confirm === true }),
      guide: () => s.recommendSkillsAndGuides({ query: flag('query', positionals.slice(1).join(' ')), topic: flag('topic', ''), projectDir: dir, limit: Number(flag('limit', '10')) }),
    };
  }),

  budget: sub('budget', 'budget', 'evaluate', (b, { db, flag, positionals }) => ({
    list: () => ({ policies: b.listBudgetPolicies(db) }),
    evaluate: () => b.evaluateBudget(db, { member: flag('member') || null, projectDir: flag('dir') || null }),
    set: () => ({ policy: b.setBudgetPolicy(db, { scopeType: flag('scope', 'agent'), scopeId: flag('id', '*'), dailyCallLimit: flag('calls') ? Number(flag('calls')) : null, dailyTokenLimit: flag('tokens') ? Number(flag('tokens')) : null, onExceed: flag('on-exceed', 'warn') }) }),
    delete: () => b.deleteBudgetPolicy(db, positionals[1] || flag('id')),
  })),
  triggers: sub('triggers', 'triggers', 'list', (t, { db, flag, positionals }) => ({
    list: () => ({ triggers: t.listTriggers(db) }),
    save: () => ({ trigger: t.saveTrigger(db, { name: flag('name') || positionals[1], kind: flag('kind', 'interval'), action: flag('action'), intervalSec: Number(flag('interval', '900')), eventMatch: flag('event') || null }) }),
    run: () => t.runTriggerNow(db, positionals[1] || flag('id')),
    delete: () => t.deleteTrigger(db, positionals[1] || flag('id')),
  })),
  approvals: sub('approval-gates', 'approvals', 'list', (g, { db, flag, flags, positionals }) => {
    const id = positionals[1] || flag('id');
    return {
      list: () => g.listApprovalRequests(db, { status: flag('status'), limit: Number(flag('limit', '50')) }),
      brakes: () => ({ brakes: g.listExecutionBrakes(db, { project: flag('project') }) }),
      approve: () => ({ approval: g.decideApprovalRequest(db, { approvalId: id, decision: 'approve', decidedBy: flag('by', 'cli'), note: flag('note', '') }) }),
      reject: () => ({ approval: g.decideApprovalRequest(db, { approvalId: id, decision: 'reject', decidedBy: flag('by', 'cli'), note: flag('note', '') }) }),
      resume: async () => (await mod('approval-resume')).approveAndResumeWithRuntime(db, { approvalId: id, decidedBy: flag('by', 'cli'), note: flag('note', ''), allowAlreadyApproved: flags['allow-approved'] === true }),
      expire: () => g.expireStaleApprovals(db),
    };
  }),
  webhooks: sub('webhooks', 'webhooks', 'list', (w, { db, flag, positionals }) => ({
    list: () => ({ webhooks: w.listWebhooks(db), formats: [...w.VALID_WEBHOOK_FORMATS] }),
    save: async () => ({ webhook: await w.saveWebhook(db, { name: flag('name') || positionals[1], format: flag('format', 'generic'), url: flag('url'), secretEnv: flag('secret-env'), events: flag('events') ? String(flag('events')).split(',') : ['*'] }) }),
    delete: () => w.deleteWebhook(db, positionals[1] || flag('id')),
    test: () => w.deliverWebhook(db, positionals[1] || flag('id'), { event_type: 'webhook.test', actor: 'cli', payload: { message: 'CollabHub CLI webhook test' } }),
  })),
  'merge-queue': sub('merge-queue', 'merge-queue', 'list', (mq, { db, flag, flags, positionals }) => ({
    list: () => ({ queue: mq.listMergeQueue(db) }),
    enqueue: () => mq.enqueueMergeQueue(db, { taskId: positionals[1] || flag('task'), priority: Number(flag('priority', '100')) }),
    validate: () => mq.validateMergeQueue(db),
    process: () => mq.processMergeQueue(db, { confirmed: flags.confirm === true }),
  })),
  evolve: sub('evolution-api', 'evolve', 'list', (ev, { db, flag, flags, positionals }) => {
    const id = flag('id') || positionals[1];
    return {
      list: () => ev.listImprovementItems(db, { status: flag('status') || null, category: flag('category') || null, limit: Number(flag('limit', '50')) }),
      record: () => ev.recordImprovementItem(db, { source: flag('source', 'manual'), category: flag('category', 'reliability'), severity: flag('severity', 'medium'), project: flag('project', '*'), component: flag('component', '*'), title: flag('title') || positionals.slice(1).join(' '), evidenceSummary: flag('evidence', ''), rootCause: flag('root-cause', ''), proposedFix: flag('fix', '') }),
      analyze: () => ev.analyzeEvolutionOpportunities(db, { syncBeads: Boolean(flags.beads), projectDir: flag('dir') || WORKSPACE_ROOT }),
      tune: () => ev.applyEvolutionTuning(db, { days: Number(flag('days', '30')) }),
      upgrade: () => ev.dispatchUpgradeTask(db, { itemId: id, projectDir: flag('dir') || WORKSPACE_ROOT, member: flag('member') || null, waitSec: Number(flag('wait', '0')), approvalId: flag('approval') || null }),
      verify: () => ev.verifyUpgradeTask(db, { itemId: id, preset: flag('preset', 'auto'), enqueue: flags['no-enqueue'] !== true }),
      resolve: () => ev.resolveImprovementItem(db, { itemId: id, status: flag('status', 'applied'), note: flag('note', '') }),
    };
  }),

  async usage({ db, flag, flags }) {
    if (flags.audit) return (await mod('live-usage')).auditTokenEfficiency(db, { includeLocalScan: !flags['no-scan'] });
    if (flags.traces) return (await mod('interop')).exportOtlpGenAiTraces(db, { batchId: flag('batch') || null, taskId: flag('task') || null, limit: Number(flag('limit', '50')) });
    return (await mod('live-usage')).getLiveAgentUsageAsync(db, { includeLocalScan: !flags['no-scan'], includeOllama: flags.ollama !== false });
  },
  async plan({ db, flag, flags, positionals }) {
    const [{ planDispatch }, { getMemberStatuses }] = await Promise.all([mod('prober'), mod('db')]);
    const prompt = flag('prompt', positionals.join(' '));
    const out = planDispatch(db, { role: flag('role', 'researcher'), prompt, title: flag('title', ''), taskCategory: flag('category'), complexity: flag('complexity'), strategy: flag('strategy', 'balanced'), requireBackgroundAuto: flags.bg === true });
    if (flags.squad === true || flags['work-order'] === true) {
      const r = await mod('router');
      const members = getMemberStatuses(db);
      if (flags.squad === true) out.squad = r.decomposeFirstPrinciplesSquad(members, { goal: prompt || '' });
      if (flags['work-order'] === true) out.work_order = r.planWorkOrder(members, { goal: prompt || '', projectDir: flag('dir') || null, strategy: flag('strategy', 'balanced') });
    }
    return out;
  },
  graph: sub('dual-graph', 'graph', 'coverage', (dg, { db, flag, positionals }) => ({
    scan: () => dg.scanProjectAssets(db, { projectDir: flag('dir') || null, project: flag('project'), maxFiles: Number(flag('max', '200')) }),
    coverage: () => dg.computeAssetCoverage(db, { project: flag('project'), missionId: flag('mission') }),
    rank: () => dg.rankAssetsPageRank(db, { project: flag('project'), focusAssets: splitCsv(flag('focus', '')), limit: Number(flag('limit', '30')) }),
    impact: () => dg.computeBlastRadius(db, { project: flag('project'), targetAssets: splitCsv(positionals[1] || flag('target') || ''), maxDepth: Number(flag('depth', '4')) }),
    distill: () => { console.log(dg.distillGraphContext(db, { project: flag('project'), missionId: flag('mission'), focusFiles: splitCsv(flag('focus', '')), maxChars: Number(flag('max', '1800')) })); },
    stuck: async () => (await mod('stuck-detector')).detectStuckPatterns(db, { windowMinutes: Number(flag('window', '120')), project: flag('project'), batchId: flag('batch'), missionId: flag('mission') }),
  })),
  bootstrap: async ({ db, flag }) => (await mod('bootstrap')).bootstrapWorkspace(db, { workspaceRoot: flag('dir', WORKSPACE_ROOT), maxRepos: Number(flag('max-repos', '6')) }),
  brief: async ({ db, flag }) => (await mod('session-hooks')).buildSessionBrief(db, { projectDir: flag('dir') || null, client: flag('client', 'cli'), mode: flag('mode', 'standard') }),
  'arch-health': async ({ db, flag }) => (await mod('dual-graph')).analyzeArchitectureHealth(db, { projectDir: resolveOptDir(flag, WORKSPACE_ROOT), project: flag('project') || null, maxFiles: Number(flag('max', '200')), persistScan: false }),
  'a2a-card': async ({ db }) => (await mod('interop')).buildA2AAgentCard(db),

  async dogfood({ db, flag, flags }) {
    const res = await (await mod('dogfood')).runDogfoodAudit(db, { projectDir: resolveOptDir(flag, process.cwd()), baseUrl: flag('url') || null, spawnEphemeralServer: flags.ephemeral === true || !flag('url'), recordItems: flags['no-record'] !== true, includeArchHealth: flags['arch-health'] === true });
    if (!res.ok) process.exitCode = 1;
    return res;
  },
  quality: async ({ db, flag, flags }) => (await mod('quality-gate')).auditDeliverableQuality(db, { projectDir: resolveOptDir(flag, WORKSPACE_ROOT), files: flag('files') ? splitCsv(flag('files')) : null, project: flag('project') || null, maxFiles: Number(flag('max', '160')), strict: flags.strict === true, recordReceipt: flags.record === true, actor: flag('actor', 'cli'), taskId: flag('task') || null }),
  'design-md': async ({ flag, flags }) => (await mod('quality-gate')).scaffoldDesignSystemMd({ projectDir: resolveOptDir(flag, null), projectName: flag('name') || null, preset: flag('preset', 'precision-obsidian'), outputPath: flag('out', 'DESIGN.md'), write: flags.write === true, overwrite: flags.overwrite === true }),
  'vibe-spec': async ({ flag, flags, positionals }) => (await mod('quality-gate')).scaffoldVibeSpecMd({ projectDir: resolveOptDir(flag, null), projectName: flag('name') || null, goal: flag('goal', positionals.join(' ')), outputPath: flag('out', 'SPEC.md'), write: flags.write === true, overwrite: flags.overwrite === true }),
  async compress({ flag, flags, positionals }) {
    const targetFile = flag('file', '');
    let rawInput = flag('text', positionals.join(' '));
    if (targetFile) {
      const absFile = path.resolve(targetFile);
      if (fs.statSync(absFile).size > 5 * 1024 * 1024) throw new Error('Input file exceeds 5MB limit');
      rawInput = fs.readFileSync(absFile, 'utf8');
    } else if (!rawInput && flags.stdin === true) rawInput = fs.readFileSync(0, 'utf8');
    return (await mod('context-compressor')).compressContextPayload(rawInput, { mode: flag('mode', 'auto'), maxChars: Number(flag('max-chars', '12000')) });
  },
};
