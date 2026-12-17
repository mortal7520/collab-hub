import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { assertSafeGitRev, makeError, resolveRuntimeConfig } from '../core/config.mjs';
import { listAgents } from '../core/db.mjs';
import { runEngineTurn, selectEngine } from '../drivers/index.mjs';
import { buildBlindReviewPacket, checkWriteHubFactLock, resolveGitSha } from './diff.mjs';

const AMBIGUOUS_FAMILIES = new Set(['multi', 'api-pool', 'muse', 'unknown']);

export function assertCrossFamily(authorFamily, reviewerFamily) {
  const a = String(authorFamily || '').trim().toLowerCase();
  const r = String(reviewerFamily || '').trim().toLowerCase();
  if (!a || !r) throw makeError('MISSING_FAMILY', 'Both author_family and reviewer_family are required');
  if (AMBIGUOUS_FAMILIES.has(a)) {
    throw makeError('AMBIGUOUS_AUTHOR_FAMILY', `Author family "${a}" is multi-vendor/ambiguous and cannot guarantee cross-family separation`);
  }
  if (AMBIGUOUS_FAMILIES.has(r)) {
    throw makeError('AMBIGUOUS_REVIEWER_FAMILY', `Reviewer family "${r}" is multi-vendor/ambiguous and cannot guarantee cross-family independence`);
  }
  if (a === r) {
    throw makeError('SAME_FAMILY_REVIEW_FORBIDDEN', `Cross-family review required: author family "${a}" cannot be reviewed by same family "${r}"`);
  }
  return true;
}

function inferAuthorFromGitCommit(repoDir, headRef) {
  try {
    const meta = execFileSync('git', ['log', '-1', '--format=%an%n%ae%n%(trailers:only)', headRef], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).toLowerCase();
    const hits = [];
    if (/\bclaude\b|anthropic/i.test(meta)) hits.push('claude');
    if (/\bcodex\b|openai/i.test(meta)) hits.push('codex');
    if (/\bantigravity\b|\bagy\b|\bgemini\b/i.test(meta)) hits.push('agy');
    return hits.length === 1 ? hits[0] : null;
  } catch { return null; }
}

function resolveServerAuthor(db, repoDir, { taskId = null, headRef = 'HEAD', authorMember = null, agents = [] } = {}) {
  let derived = null;
  let source = null;

  if (taskId) {
    const row = db.prepare('SELECT id, member, branch_name, project_dir FROM tasks WHERE id = ?').get(String(taskId));
    if (!row) throw makeError('TASK_NOT_FOUND', `Review task_id not found: ${taskId}`);
    if (realpathSync.native(row.project_dir) !== realpathSync.native(repoDir)) {
      throw makeError('AUTHOR_MISMATCH', 'Task belongs to another project');
    }
    if (!row.branch_name) {
      throw makeError('TASK_BRANCH_UNBOUND', `Task "${taskId}" has no recorded branch_name and cannot authorize head_ref "${headRef}"`, { status_code: 403 });
    }
    const reqSha = resolveGitSha(repoDir, headRef);
    const taskSha = resolveGitSha(repoDir, row.branch_name);
    if (!reqSha || !taskSha || reqSha !== taskSha) {
      throw makeError('AUTHOR_MISMATCH', `Requested head_ref "${headRef}" (${reqSha || 'missing'}) does not match task "${taskId}" branch "${row.branch_name}" (${taskSha || 'missing'})`, { status_code: 403 });
    }
    derived = row.member;
    source = 'task_db';
  } else {
    let branchName = headRef;
    if (headRef === 'HEAD') {
      try {
        branchName = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      } catch { /* detached */ }
    }
    const byBranch = branchName ? db.prepare('SELECT member FROM tasks WHERE branch_name = ? ORDER BY updated_at DESC LIMIT 1').get(branchName) : null;
    if (byBranch?.member) {
      derived = byBranch.member;
      source = 'branch_task_db';
    } else {
      const m = /^collab\/([a-z0-9_-]+)\//i.exec(String(branchName || ''));
      if (m) { derived = m[1].toLowerCase(); source = 'collab_branch'; }
      else {
        const fromGit = inferAuthorFromGitCommit(repoDir, headRef);
        if (fromGit) { derived = fromGit; source = 'git_commit_meta'; }
      }
    }
  }

  if (!derived) {
    throw makeError('AUTHOR_UNVERIFIABLE', 'Server cannot verify commit author (caller declaration is untrusted): pass task_id, review a collab/<member>/<task> branch, or commit with identifiable agent metadata', { status_code: 403 });
  }
  if (authorMember && String(authorMember) !== derived) {
    throw makeError('AUTHOR_MISMATCH', `Declared author "${authorMember}" contradicts server-derived author "${derived}" (${source})`, { status_code: 403 });
  }
  const author = agents.find((a) => a.id === derived);
  if (!author) throw makeError('UNKNOWN_AUTHOR', `Derived author "${derived}" is not a registered engine`);
  return { author, author_source: source };
}

function detectHostAuthorMember(env = process.env) {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_CI) return 'codex';
  if (env.GEMINI_CLI || env.GEMINI_CLI_SYSTEM_SETTINGS_PATH) return 'gemini';
  if (env.ANTIGRAVITY_AGENT || env.AGY_SESSION_ID) return 'agy';
  return null;
}

function resolveReviewAuthor(db, repoDir, { workingTree, taskId, headRef, authorMember, agents }) {
  if (!workingTree) {
    assertSafeGitRev(headRef);
    return resolveServerAuthor(db, repoDir, { taskId, headRef, authorMember, agents });
  }
  if (taskId) throw makeError('INVALID_REVIEW_MODE', 'working_tree review cannot be combined with tracked task_id verification', { status_code: 400 });
  const hostAuthor = detectHostAuthorMember();
  const declared = String(authorMember || '').trim().toLowerCase();
  if (hostAuthor && declared && declared !== hostAuthor) {
    throw makeError('AUTHOR_MISMATCH', `Declared author "${declared}" contradicts detected host environment "${hostAuthor}"`, { status_code: 403 });
  }
  const detected = hostAuthor || declared;
  if (!detected) throw makeError('AUTHOR_UNVERIFIABLE', 'Working-tree review requires --author <claude|codex|gemini|agy> or a detected host environment', { status_code: 403 });
  const author = agents.find((a) => a.id === detected);
  if (!author) throw makeError('UNKNOWN_AUTHOR', `Unknown author "${detected}"`);
  return { author, author_source: hostAuthor ? 'working_tree_host' : 'working_tree_declared' };
}

function selectAutoBlindReviewer(db, agents, authorFamily, excluded) {
  const normAuthorFamily = String(authorFamily || '').trim().toLowerCase();
  const codex = normAuthorFamily !== 'openai' ? agents.find((a) => a.id === 'codex') : null;
  if (codex && !excluded.includes('codex') && Array.isArray(codex.roles) && codex.roles.includes('reviewer')) {
    try {
      const otherIds = agents.filter((a) => a.id !== 'codex').map((a) => a.id);
      return selectEngine(db, { member: 'auto', role: 'reviewer', intent: 'review', exclude: otherIds }).agent;
    } catch { /* fall through to standard auto reviewer selection */ }
  }
  return selectEngine(db, { member: 'auto', role: 'reviewer', intent: 'review', exclude: excluded }).agent;
}

function requireReviewText(turn) {
  if (turn.dry_run || turn.ok === false || typeof turn.text !== 'string' || !turn.text.trim()) {
    throw makeError('REVIEW_INCOMPLETE', 'No completed review response');
  }
  return turn.text;
}

export async function runBlindReview(db, {
  repoDir, baseRef = 'HEAD~1', headRef = 'HEAD', spec = '', taskId = null, workingTree = false,
  authorMember = null, reviewerMember = 'auto', compressDiff = false,
  execute = false, verifyFactLock = false, testExecutor = null, cfg = resolveRuntimeConfig(),
} = {}) {
  const agents = listAgents(db);
  const { author, author_source } = resolveReviewAuthor(db, repoDir, { workingTree, taskId, headRef, authorMember, agents });
  const authorFamily = author.family;
  if (AMBIGUOUS_FAMILIES.has(authorFamily)) {
    throw makeError('AMBIGUOUS_AUTHOR_FAMILY', `Author "${author.id}" has ambiguous family "${authorFamily}" and cannot guarantee cross-family separation`);
  }

  let reviewer;
  if (reviewerMember && reviewerMember !== 'auto') {
    const picked = agents.find((a) => a.id === reviewerMember);
    if (!picked) throw makeError('REVIEWER_NOT_FOUND', `Unknown reviewer "${reviewerMember}"`);
    assertCrossFamily(authorFamily, picked.family);
    reviewer = selectEngine(db, { member: reviewerMember, role: 'reviewer', intent: 'review' }).agent;
  } else {
    const normAuthorFamily = String(authorFamily || '').trim().toLowerCase();
    const excluded = agents
      .filter((a) => {
        const fam = String(a.family || '').trim().toLowerCase();
        return fam === normAuthorFamily || AMBIGUOUS_FAMILIES.has(fam) || a.capabilities.includes('remote_cloud');
      })
      .map((a) => a.id);
    reviewer = selectAutoBlindReviewer(db, agents, authorFamily, excluded);
    assertCrossFamily(authorFamily, reviewer.family);
  }

  const packet = buildBlindReviewPacket({ repoDir, baseRef, headRef, spec, workingTree, compressDiff, cfg });
  const scope = {
    author: author.id, author_source, verified_commit_author: !workingTree, author_family: authorFamily,
    reviewer: reviewer.id, reviewer_family: reviewer.family, diff_truncated: packet.diff_truncated,
  };
  if (packet.diff_truncated) {
    return {
      ...scope, ok: false, executed: false, review_status: 'incomplete', packet,
      error_code: 'REVIEW_SCOPE_INCOMPLETE', error: 'Diff truncated. Split the changes and review each complete diff.',
    };
  }
  if (!execute) return { ...scope, ok: true, executed: false, review_status: 'prepared', packet };

  const turn = await runEngineTurn(db, reviewer, { cwd: repoDir, prompt: packet.prompt, intent: 'review', cfg, testExecutor });
  const route = turn.model_route ? { model_route: turn.model_route } : {};
  if (turn.pending_remote) {
    return {
      ...scope, ok: false, executed: false, review_status: 'pending',
      pending_remote: true, external_id: turn.external_id || null, ...route,
    };
  }
  const reviewText = requireReviewText(turn);
  const factLock = verifyFactLock ? await checkWriteHubFactLock({ draftText: reviewText, evidenceText: `${packet.stat}\n${packet.prompt}` }) : null;
  return {
    ...scope, ok: true, executed: true, review_status: 'executed', sem_ok: packet.sem.ok,
    contains_author_transcript: false,
    ...(factLock ? { fact_lock: factLock } : {}),
    review_text: reviewText, ...route,
  };
}
