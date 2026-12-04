import { resolveToolAuthor } from './mcp-tool-policy.mjs';
import { WORKSPACE_ROOT } from './config.mjs';
import { cancelTask } from './executors.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, runSystemDoctor } from './doctor.mjs';
import { postMailUpdate, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { runPlaybook } from './playbooks.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import {
  applySelfHeal,
  diagnoseSystem,
  listIncidentLessons,
  reconcileStaleTasks,
  saveIncidentLesson,
  toggleIncidentLesson,
} from './self-improve.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import { convertDocToMd, packRepoRepomix, runBeads, searchAstGrep, searchSessionsCass } from './toolkit.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { cleanupWorktree, createWorktree, mergeWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';

export const workspaceTools = {
  async collab_worktree_create(db, args) {
    const wt = createWorktree(db, { repoDir: args.repo_dir, taskId: args.task_id, member: args.member, baseRef: args.base_ref });
    const paths = Array.isArray(args.reserve_paths) && args.reserve_paths.length ? args.reserve_paths : [`worktree:${wt.branch_name}`];
    const mail_lease = await reserveMailPaths({ projectDir: wt.repo_dir, member: wt.member, paths, reason: `Worktree ${wt.branch_name}` });
    return { ...wt, mail_lease };
  },

  collab_worktree_review(db, args) {
    return reviewWorktree(db, { taskId: args.task_id, maxDiffChars: args.max_diff_chars || 12000 });
  },

  collab_worktree_verify(db, args) {
    return verifyWorktree(db, { taskId: args.task_id, preset: args.preset || 'auto', timeoutSec: args.timeout_sec || 90 });
  },

  async collab_worktree_merge(db, args) {
    const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(args.task_id);
    const merged = mergeWorktree(db, { taskId: args.task_id, confirmed: args.confirmed, cleanup: args.cleanup ?? true, approvalId: args.approval_id || null });
    const mail_release = wtBefore ? await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }) : { synced: false };
    return { ...merged, mail_release };
  },

  async collab_worktree_cleanup(db, args) {
    const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(args.task_id);
    const cleaned = cleanupWorktree(db, { taskId: args.task_id, force: Boolean(args.force), deleteBranch: Boolean(args.delete_branch) });
    const mail_release = wtBefore ? await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }) : { synced: false };
    return { ...cleaned, mail_release };
  },

  async collab_memory_write(db, args, opts) {
    const note = writeMemoryNote(db, {
      project: args.project, slug: args.slug, title: args.title, content: args.content,
      tags: args.tags || [], author: resolveToolAuthor(opts, args.author, 'coordinator'),
      trustTier: args.trust_tier || 'observed',
      supersedesSlug: args.supersedes_slug || null,
    });
    const mail_notice = await postMailUpdate({
      projectDir: WORKSPACE_ROOT,
      fromMember: resolveToolAuthor(opts, args.author, 'agy'),
      threadId: `memory-${note.project}`,
      subject: `[Memory] ${note.title}`,
      bodyMd: `Shared memory updated (${note.project}/${note.slug}, trust=${note.trust_tier}):\n\n${String(args.content).slice(0, 1200)}`,
    });
    return { ...note, mail_notice };
  },

  collab_memory_search(db, args) {
    return {
      results: searchMemoryNotes(db, {
        query: args.query,
        project: args.project,
        limit: args.limit || 15,
        includeSuperseded: Boolean(args.include_superseded),
        minTrustTier: args.min_trust_tier || null,
      }),
    };
  },

  collab_memory_list(db, args) {
    return {
      notes: listMemoryNotes(db, {
        project: args.project,
        limit: args.limit || 30,
        includeSuperseded: Boolean(args.include_superseded),
        minTrustTier: args.min_trust_tier || null,
      }),
    };
  },

  collab_session_search(db, args) {
    return searchSessionsCass({ query: args.query, limit: args.limit || 10, agent: args.agent || null });
  },

  collab_repo_pack(db, args) {
    return packRepoRepomix({
      projectDir: args.project_dir, include: args.include || null, ignore: args.ignore || null,
      style: args.style || 'markdown', compress: args.compress ?? true, maxChars: args.max_chars || 48000,
    });
  },

  collab_ast_search(db, args) {
    return searchAstGrep({
      projectDir: args.project_dir, pattern: args.pattern, lang: args.lang || null, maxMatches: args.max_matches || 40,
    });
  },

  collab_beads(db, args) {
    return runBeads({
      projectDir: args.project_dir, action: args.action, title: args.title || null,
      description: args.description || null, issueId: args.issue_id || null,
      status: args.status || null, priority: args.priority ?? null,
    });
  },

  collab_doc_to_md(db, args) {
    return convertDocToMd({ filePath: args.file_path, maxChars: args.max_chars || 32000 });
  },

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
