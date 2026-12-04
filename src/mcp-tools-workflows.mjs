import { cancelTask } from './executors.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, runSystemDoctor } from './doctor.mjs';
import { runPlaybook } from './playbooks.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson } from './self-improve.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';

export const workflowTools = {
  collab_playbook_run(db, args) {
    return runPlaybook(db, {
      playbook: args.playbook, batchId: args.batch_id || null, projectDir: args.project_dir, goal: args.goal || '',
      members: args.members || null, include: args.include || null,
      astPattern: args.ast_pattern || null, astLang: args.ast_lang || null,
      docPath: args.doc_path || null, sessionQuery: args.session_query || null,
      initRoom: args.init_room !== false, openConsensus: args.open_consensus !== false,
    });
  },
  collab_agent_discover(db) {
    return discoverLocalAgents(db);
  },
  collab_workflow_run(db, args) {
    return runDagWorkflow(db, {
      name: args.name || 'custom-dag',
      batchId: args.batch_id || null,
      projectDir: args.project_dir,
      steps: args.steps || [],
      waitSec: args.wait_sec ?? 15,
      saveReportToMemory: args.save_report_to_memory !== false,
    });
  },
  collab_batch_report(db, args) {
    return buildBatchMarkdownReport(db, args.batch_id);
  },
  collab_metrics(db, args) {
    return computeAgentTelemetry(db, { days: args.days || 30 });
  },
  collab_recipes(db, args) {
    if (args.action === 'list') return { recipes: listRecipes(db) };
    if (args.action === 'save') return saveRecipe(db, { recipeId: args.recipe_id, title: args.title, role: args.role || 'researcher', tags: args.tags || '', prompt: args.prompt });
    if (args.action === 'delete') return deleteRecipe(db, args.recipe_id);
    throw new Error(`Invalid recipes action: ${args.action}`);
  },
  async collab_doctor(db, args) {
    const report = await runSystemDoctor(db);
    if (args.backup) report.backup = createHotBackup(db);
    return report;
  },
  collab_cancel(db, args) {
    return cancelTask(db, args.task_id, { reason: args.reason || 'Cancelled via MCP', force: Boolean(args.force) });
  },
  collab_workflow_resume(db, args) {
    return resumeDagWorkflow(db, {
      batchId: args.batch_id,
      waitSec: args.wait_sec ?? 15,
      saveReportToMemory: args.save_report_to_memory !== false,
    });
  },
  collab_self_check(db) {
    return diagnoseSystem(db);
  },
  collab_self_heal(db, args) {
    if (args.action === 'reconcile_stale') {
      if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') {
        throw new Error('confirmed must be a strict boolean (true or false)');
      }
      return reconcileStaleTasks(db, {
        taskIds: Array.isArray(args.task_ids) ? args.task_ids : null,
        resolution: args.resolution || 'cancelled',
        note: args.note || '',
        confirmed: args.confirmed === true,
      });
    }
    if (args.apply !== undefined && typeof args.apply !== 'boolean') {
      throw new Error('apply must be a strict boolean (true or false)');
    }
    return applySelfHeal(db, {
      apply: args.apply === true,
      recordLessons: args.record_lessons !== false,
    });
  },
  collab_lessons(db, args) {
    if (args.action === 'list') {
      return { lessons: listIncidentLessons(db, { member: args.member || null }) };
    }
    if (args.action === 'save') {
      return {
        lesson: saveIncidentLesson(db, {
          project: args.project || '*',
          member: args.member || '*',
          role: args.role || '*',
          errorCode: args.error_code || '',
          pattern: args.pattern,
          guardrail: args.guardrail,
          active: args.active !== false,
          autoLearned: false,
        }),
      };
    }
    if (args.action === 'toggle') {
      return { lesson: toggleIncidentLesson(db, args.id, Boolean(args.active)) };
    }
    throw new Error(`Unsupported collab_lessons action: ${args.action}`);
  },
};
