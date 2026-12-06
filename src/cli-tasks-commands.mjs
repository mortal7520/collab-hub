import fs from 'node:fs';
import { runSub, splitCsv } from './cli-args.mjs';
import { parseTaskRow } from './db.mjs';
import { cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, pollBatchTasks } from './executors.mjs';
import { clampInt } from './kernel/util.mjs';
import { runPlaybook } from './playbooks.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { verifyWorktree } from './worktree.mjs';

export const commands = {
  tasks({ db, flag, positionals }) {
    const taskId = positionals[0] || flag('id');
    if (taskId) {
      const task = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
      return { task, events: task ? db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 30').all(taskId) : [] };
    }
    const tasks = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(clampInt(flag('limit', '20'), 1, 100, 20)).map(parseTaskRow);
    return { count: tasks.length, tasks };
  },
  dispatch: ({ db, flag, flags }) => dispatchBackgroundTask(db, {
    member: flag('member') || 'auto', role: flag('role', 'researcher'), projectDir: flag('dir') || process.cwd(),
    title: flag('title'), prompt: flag('prompt'), batchId: flag('batch'), autoFallback: Boolean(flags.fallback),
    injectGraphContext: Boolean(flags['graph-context']), approvalId: flag('approval') || null,
    intentId: flag('intent') || null, missionId: flag('mission') || null, waitSec: Number(flag('wait', '0')),
  }),
  poll: ({ db, flag, positionals }) => pollBackgroundTask(db, positionals[0] || flag('id'), { waitSec: Number(flag('wait', '10')) }),
  'poll-batch': ({ db, flag, positionals }) => pollBatchTasks(db, { batchId: positionals[0] || flag('batch'), waitSec: Number(flag('wait', '10')) }),
  cancel: ({ db, flag, flags, positionals }) => cancelTask(db, positionals[0] || flag('id'), { reason: flag('reason', 'Cancelled via CLI'), force: Boolean(flags.force) }),
  logs: ({ db, flag, positionals }) => getTaskLogs(positionals[0] || flag('id'), db),
  resume: ({ db, flag, flags, positionals }) => resumeDagWorkflow(db, { batchId: positionals[0] || flag('batch'), waitSec: Number(flag('wait', '15')), saveReportToMemory: !flags['no-memory'] }),
  'verify-worktree': ({ db, flag, positionals }) => verifyWorktree(db, { taskId: positionals[0] || flag('id'), preset: flag('preset', 'auto') }),
  playbook: ({ db, flag, positionals }) => runPlaybook(db, {
    playbook: positionals[0], projectDir: flag('dir') || positionals[1] || process.cwd(), goal: flag('goal', ''),
    members: flag('members') ? splitCsv(flag('members')) : null, include: flag('include'),
    astPattern: flag('ast'), astLang: flag('lang'), docPath: flag('doc'), sessionQuery: flag('sessions') || flag('query'),
  }),
  recipes: ({ db, flag, positionals }) => runSub('recipes', positionals[0] || 'list', {
    list: () => listRecipes(db),
    save: () => saveRecipe(db, { recipeId: flag('id') || positionals[1], title: flag('title'), role: flag('role', 'researcher'), tags: flag('tags', ''), prompt: flag('prompt') }),
    delete: () => deleteRecipe(db, flag('id') || positionals[1]),
  }),
  workflow({ db, flag, positionals }) {
    const wfFile = positionals[0] || flag('file');
    if (!wfFile) throw new Error('Pass a workflow JSON file path: collab-hub workflow <file.json>');
    const spec = JSON.parse(fs.readFileSync(wfFile, 'utf8'));
    return runDagWorkflow(db, {
      name: spec.name || 'cli-dag', batchId: spec.batch_id || null, projectDir: flag('dir') || spec.project_dir || process.cwd(),
      steps: spec.steps || [], waitSec: Number(flag('wait', String(spec.wait_sec ?? 15))), saveReportToMemory: spec.save_report_to_memory !== false,
    });
  },
  'export-batch'({ db, flag, flags, positionals }) {
    const rep = buildBatchMarkdownReport(db, positionals[0] || flag('batch'));
    if (flags.json) return rep;
    console.log(rep.markdown);
  },
};
