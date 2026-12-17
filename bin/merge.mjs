#!/usr/bin/env node
// Dedicated local operator. Never import this from a task or launch it through a server.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { REPO_ROOT } from '../core/config.mjs';
import { localDelivery } from '../core/gates.mjs';
import { mergeScope, mergeWorktree } from '../adapters/vcs.mjs';

function main([mode, name, expected, ...extra]) {
  if (!['--check', '--deliver', '--withdraw'].includes(mode) || !/^[a-z0-9-]{1,64}$/.test(name || '') ||
      extra.length || (mode === '--check' ? expected !== undefined : !/^[0-9a-f]{64}$/.test(expected))) {
    throw Error('Expected --check NAME or --deliver/--withdraw NAME DIGEST');
  }
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const { appRoot } = read(path.join(REPO_ROOT, '.collab-hub.local.json'));
  if (!path.isAbsolute(appRoot)) throw Error('Missing installation');
  const policy = read(path.join(appRoot, 'local', 'delivery-hosts.json'));
  const host = policy.hosts.find(h => h.entry === process.argv[1] && h.action === 'merge_worktree');
  const route = host?.routes?.find(r => r.name === name);
  if (!route || !path.isAbsolute(route.repoDir) || typeof route.fastForward !== 'boolean') throw Error('Unknown merge route');
  const { repoDir, branchName, baseRef, fastForward } = route;
  const scope = mergeScope(repoDir, branchName, baseRef, fastForward);
  const db = new DatabaseSync(path.join(appRoot, 'data', 'v10.db'), { readOnly: mode === '--check' });
  try {
    if (!isDeepStrictEqual(policy, read(path.join(appRoot, 'local', 'delivery-hosts.json')))) throw Error('Operator changed');
    if (mode === '--check') {
      localDelivery(db, 'merge_worktree', { ...scope, validateOnly: true });
      return scope;
    }
    if (scope.expectedHash !== expected) throw Error('Merge target changed');
    if (mode === '--withdraw') return localDelivery(db, 'merge_worktree', { ...scope, revoke: true });
    return mergeWorktree(db, { repoDir, branchName, baseRef, fastForward, expectedHash: expected, actor: 'local-merge' });
  } finally { db.close(); }
}

try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
catch (err) { console.error(err.code || err.message); process.exitCode = 1; }
