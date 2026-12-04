import { resolveToolAuthor } from './mcp-tool-policy.mjs';
import { WORKSPACE_ROOT } from './config.mjs';
import { postMailUpdate, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { convertDocToMd, packRepoRepomix, runBeads, searchAstGrep, searchSessionsCass } from './toolkit.mjs';
import { cleanupWorktree, createWorktree, mergeWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';

export const projectMaterialTools = {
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
};
