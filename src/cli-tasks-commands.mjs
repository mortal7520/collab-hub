import fs from 'node:fs';
import { parseTaskRow } from './db.mjs';
import { cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, pollBatchTasks } from './executors.mjs';
import { runPlaybook } from './playbooks.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { verifyWorktree } from './worktree.mjs';

export const commands = {
  tasks({ db, flag, positionals }) {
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
  async dispatch({ db, flag, flags }) {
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
  async poll({ db, flag, positionals }) {
    console.log(JSON.stringify(await pollBackgroundTask(db, positionals[0] || flag('id'), { waitSec: Number(flag('wait', '10')) }), null, 2));
  },
  async 'poll-batch'({ db, flag, positionals }) {
    console.log(JSON.stringify(await pollBatchTasks(db, { batchId: positionals[0] || flag('batch'), waitSec: Number(flag('wait', '10')) }), null, 2));
  },
  async cancel({ db, flag, flags, positionals }) {
    console.log(JSON.stringify(await cancelTask(db, positionals[0] || flag('id'), {
      reason: flag('reason', 'Cancelled via CLI'),
      force: Boolean(flags.force),
    }), null, 2));
  },
  logs({ db, flag, positionals }) {
    console.log(JSON.stringify(getTaskLogs(positionals[0] || flag('id'), db), null, 2));
  },
  async resume({ db, flag, flags, positionals }) {
    console.log(JSON.stringify(await resumeDagWorkflow(db, {
      batchId: positionals[0] || flag('batch'),
      waitSec: Number(flag('wait', '15')),
      saveReportToMemory: !flags['no-memory'],
    }), null, 2));
  },
  async 'verify-worktree'({ db, flag, positionals }) {
    console.log(JSON.stringify(await verifyWorktree(db, {
      taskId: positionals[0] || flag('id'),
      preset: flag('preset', 'auto'),
    }), null, 2));
  },
  async playbook({ db, flag, positionals }) {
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
  recipes({ db, flag, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify(listRecipes(db), null, 2));
    else if (sub === 'save') console.log(JSON.stringify(saveRecipe(db, { recipeId: flag('id') || positionals[1], title: flag('title'), role: flag('role', 'researcher'), tags: flag('tags', ''), prompt: flag('prompt') }), null, 2));
    else if (sub === 'delete') console.log(JSON.stringify(deleteRecipe(db, flag('id') || positionals[1]), null, 2));
    else throw new Error(`Unknown recipes subcommand "${sub}". Use: list | save | delete`);
  },
  async workflow({ db, flag, positionals }) {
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
  'export-batch'({ db, flag, flags, positionals }) {
    const rep = buildBatchMarkdownReport(db, positionals[0] || flag('batch'));
    if (flags.json) console.log(JSON.stringify(rep, null, 2));
    else console.log(rep.markdown);
  },
};
