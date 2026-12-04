import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Conductor-inspired 10-port contiguous block allocator per isolated worktree.
 * Avoids collisions between frontend, backend, WebSocket, DB proxy, and preview ports.
 */
export function allocateWorktreePortBlock({ worktree_id, base_min = 41000, block_count = 700 } = {}) {
  const digest = createHash('sha256').update(String(worktree_id || 'default'), 'utf8').digest();
  const slotIdx = digest.readUInt16BE(0) % block_count;
  const startPort = base_min + slotIdx * 10;
  return {
    base_port: startPort,
    end_port: startPort + 9,
    ports: Array.from({ length: 10 }, (_, idx) => startPort + idx),
    named: {
      web: startPort,
      api: startPort + 1,
      ws: startPort + 2,
      preview_proxy: startPort + 3,
      db_tunnel: startPort + 4,
    },
  };
}

function globToRegExp(pattern) {
  const escaped = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/**
 * Evaluates .worktreeinclude rules with wildcard globs and `!` negation patterns.
 */
export function matchWorktreeIncludeFiles({ candidate_files = [], include_patterns = [] } = {}) {
  const rules = [];
  for (const rawLine of include_patterns) {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const negated = trimmed.startsWith('!');
    const clean = (negated ? trimmed.slice(1) : trimmed).replace(/^\/+/, '');
    if (!clean) continue;
    rules.push({ negated, re: globToRegExp(clean) });
  }

  const matched = [];
  for (const file of candidate_files) {
    const norm = String(file || '').replaceAll('\\', '/').replace(/^\/+/, '');
    let included = false;
    for (const rule of rules) {
      if (rule.re.test(norm)) {
        included = !rule.negated;
      }
    }
    if (included) matched.push(norm);
  }
  return { matched_files: matched };
}

export function detectWorkspaceVcsCapabilities({ repo_dir = null } = {}) {
  let jjAvailable = false;
  try {
    execFileSync('jj', ['--version'], { stdio: 'ignore', timeout: 1500, windowsHide: true });
    jjAvailable = true;
  } catch {
    jjAvailable = false;
  }

  const jjColocated = Boolean(repo_dir && fs.existsSync(path.join(repo_dir, '.jj')));
  return {
    default_driver: jjColocated && jjAvailable ? 'jj-workspace' : 'git-worktree',
    jj_available: jjAvailable,
    jj_colocated: jjColocated,
    cow_strategy: process.platform === 'win32' ? 'hardlink_or_refs_clone' : 'reflink_auto',
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('workspace-vcs:port-block', allocateWorktreePortBlock);
  registerCapability('workspace-vcs:filter-includes', matchWorktreeIncludeFiles);
  registerCapability('workspace-vcs:vcs-info', detectWorkspaceVcsCapabilities);
}
