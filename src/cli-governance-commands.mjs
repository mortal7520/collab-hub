import { WORKSPACE_ROOT } from './config.mjs';
import { decideApprovalRequest, expireStaleApprovals, listApprovalRequests, listExecutionBrakes } from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { enqueueMergeQueue, listMergeQueue, processMergeQueue, validateMergeQueue } from './merge-queue.mjs';
import { analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask, listImprovementItems, recordImprovementItem, resolveImprovementItem, verifyUpgradeTask } from './evolution-api.mjs';
import { deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';

export const commands = {
  budget({ db, flag, positionals }) {
    const sub = positionals[0] || 'evaluate';
    if (sub === 'list') console.log(JSON.stringify({ policies: listBudgetPolicies(db) }, null, 2));
    else if (sub === 'evaluate') console.log(JSON.stringify(evaluateBudget(db, { member: flag('member') || null, projectDir: flag('dir') || null }), null, 2));
    else if (sub === 'set') console.log(JSON.stringify({ policy: setBudgetPolicy(db, { scopeType: flag('scope', 'agent'), scopeId: flag('id', '*'), dailyCallLimit: flag('calls') ? Number(flag('calls')) : null, dailyTokenLimit: flag('tokens') ? Number(flag('tokens')) : null, onExceed: flag('on-exceed', 'warn') }) }, null, 2));
    else if (sub === 'delete') console.log(JSON.stringify(deleteBudgetPolicy(db, positionals[1] || flag('id')), null, 2));
    else throw new Error(`Unknown budget subcommand "${sub}". Use: list | evaluate | set | delete`);
  },
  triggers({ db, flag, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify({ triggers: listTriggers(db) }, null, 2));
    else if (sub === 'save') console.log(JSON.stringify({ trigger: saveTrigger(db, { name: flag('name') || positionals[1], kind: flag('kind', 'interval'), action: flag('action'), intervalSec: Number(flag('interval', '900')), eventMatch: flag('event') || null }) }, null, 2));
    else if (sub === 'run') console.log(JSON.stringify(runTriggerNow(db, positionals[1] || flag('id')), null, 2));
    else if (sub === 'delete') console.log(JSON.stringify(deleteTrigger(db, positionals[1] || flag('id')), null, 2));
    else throw new Error(`Unknown triggers subcommand "${sub}". Use: list | save | run | delete`);
  },
  async approvals({ db, flag, flags, positionals }) {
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
  async webhooks({ db, flag, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify({ webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] }, null, 2));
    else if (sub === 'save') console.log(JSON.stringify({ webhook: await saveWebhook(db, { name: flag('name') || positionals[1], format: flag('format', 'generic'), url: flag('url'), secretEnv: flag('secret-env'), events: flag('events') ? String(flag('events')).split(',') : ['*'] }) }, null, 2));
    else if (sub === 'delete') console.log(JSON.stringify(deleteWebhook(db, positionals[1] || flag('id')), null, 2));
    else if (sub === 'test') console.log(JSON.stringify(await deliverWebhook(db, positionals[1] || flag('id'), { event_type: 'webhook.test', actor: 'cli', payload: { message: 'CollabHub CLI webhook test' } }), null, 2));
    else throw new Error(`Unknown webhooks subcommand "${sub}". Use: list | save | delete | test`);
  },
  'merge-queue'({ db, flag, flags, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify({ queue: listMergeQueue(db) }, null, 2));
    else if (sub === 'enqueue') console.log(JSON.stringify(enqueueMergeQueue(db, { taskId: positionals[1] || flag('task'), priority: Number(flag('priority', '100')) }), null, 2));
    else if (sub === 'validate') console.log(JSON.stringify(validateMergeQueue(db), null, 2));
    else if (sub === 'process') console.log(JSON.stringify(processMergeQueue(db, { confirmed: flags.confirm === true }), null, 2));
    else throw new Error(`Unknown merge-queue subcommand "${sub}". Use: list | enqueue | validate | process`);
  },
  async evolve({ db, flag, flags, positionals }) {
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
};
