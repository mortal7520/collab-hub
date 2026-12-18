#!/usr/bin/env node
import path from 'node:path';
import { openDb } from '../core/db.mjs';
import { resolveRuntimeConfig } from '../core/config.mjs';
import { recordDelivery } from '../core/gates.mjs';
import { mergeScope, mergeWorktree } from '../adapters/vcs.mjs';

// Explicit Git inputs, never a stored route or a grant. A reviewed commit
// protects against a moving source branch. No HTTP, MCP or model entry.
export function mergeExact(db, [mode, repoDir, baseRef, branchName, baseline, commit, ...extra]) {
  if (!['--check', '--deliver', '--withdraw'].includes(mode) ||
      !/^[a-f0-9]{40}$/.test(baseline || '') || !repoDir || !path.isAbsolute(repoDir) || !/^[a-f0-9]{40}$/.test(commit || '') ||
      extra.length || Object.keys(process.env).some(k => /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(k))) {
    throw Error('Expected --check|--deliver|--withdraw ABSOLUTE_REPO BASE BRANCH BASE_COMMIT HEAD_COMMIT');
  }
  const scope = mergeScope(repoDir, branchName, baseRef, true);
  if (scope.payload.base_sha !== baseline || scope.payload.head_sha !== commit || scope.payload.base_sha === commit) throw Error('Merge target changed');
  if (mode === '--deliver') return mergeWorktree(db, { repoDir, branchName, baseRef,
      fastForward: true, expectedHash: scope.expectedHash, actor: 'local-merge' });
  recordDelivery(db, 'merge_worktree', { ...scope, validateOnly: mode === '--check', revoke: mode === '--withdraw' });
  return scope;
}

if (import.meta.main) {
  const db = openDb(resolveRuntimeConfig().dbPath);
  try { console.log(JSON.stringify(mergeExact(db, process.argv.slice(2)))); }
  catch (err) { console.error(err.code || err.message); process.exitCode = 1; }
  finally { db.close(); }
}
