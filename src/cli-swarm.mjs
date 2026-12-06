import { getFlag, splitCsv } from './cli-args.mjs';
import { ensureRuntimeDirs } from './config.mjs';
import { openHubDb } from './db.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';

const DETACHED = Object.freeze({ ok: true, detached: true, status: 'detached', module_id: 'swarm-cortex' });

export function runSwarmCli(rawArgs = [], { db: injectedDb = null } = {}) {
  const sub = String(rawArgs[0] || 'list').trim().toLowerCase();
  const rest = rawArgs.slice(1);
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return {
      ok: true,
      usage: 'collab-hub swarm <list|admit|create|status|fanout|post|board|claim|review|verify|land|monitor|swap|salvage|retire|set-state|replay> [flags]',
    };
  }
  const ownDb = !injectedDb;
  if (ownDb) ensureRuntimeDirs();
  const db = injectedDb || openHubDb();
  try {
    ensureKernelPacksBooted({ db });
    const call = (cap, payload) => callCapabilitySync(cap, payload, { fallback: DETACHED });
    const id = getFlag(rest, '--id', null) || getFlag(rest, '--swarm', null) || (rest[0] && !rest[0].startsWith('-') ? rest[0] : null);
    if (sub === 'list') return call('swarm-cortex:lifecycle', { db, action: 'list' });
    if (sub === 'status') return call('swarm-cortex:lifecycle', { db, action: 'status', swarm_id: id, reader: getFlag(rest, '--reader', null), mode: getFlag(rest, '--mode', 'summary') });
    if (sub === 'admit') {
      const files = splitCsv(getFlag(rest, '--files', ''));
      return call('swarm-cortex:admit', {
        db,
        project_dir: getFlag(rest, '--dir', process.cwd()),
        goal: getFlag(rest, '--goal', ''),
        candidate_files: files,
        max_workers: Number(getFlag(rest, '--max-workers', '4')) || 4,
      });
    }
    if (sub === 'create') {
      return call('swarm-cortex:create', {
        db,
        swarm_id: getFlag(rest, '--id', null) || undefined,
        title: getFlag(rest, '--title', 'Swarm Run'),
        goal: getFlag(rest, '--goal', ''),
        project_dir: getFlag(rest, '--dir', process.cwd()),
        coordinator: getFlag(rest, '--coordinator', 'coordinator'),
        mode: getFlag(rest, '--mode', 'swarm'),
      });
    }
    if (sub === 'fanout') {
      const rawShards = getFlag(rest, '--shards-json', '');
      const prefix = getFlag(rest, '--prefix', 'worker');
      const provider = getFlag(rest, '--provider', 'codex');
      const model = getFlag(rest, '--model', '');
      const shards = rawShards
        ? JSON.parse(rawShards)
        : [{
          title: getFlag(rest, '--title', 'Swarm Shard'),
          handle: getFlag(rest, '--handle', `${prefix}-1`),
          provider,
          model,
          owned_paths: splitCsv(getFlag(rest, '--files', '')),
          depends_on: splitCsv(getFlag(rest, '--depends-on', '')),
        }];
      return call('swarm-cortex:fanout', { db, swarm_id: id, shards });
    }
    if (sub === 'post') {
      return call('swarm-cortex:post', {
        db, swarm_id: id,
        sender: getFlag(rest, '--sender', 'coordinator'),
        kind: getFlag(rest, '--kind', 'signal'),
        body: getFlag(rest, '--body', ''),
        mentions: splitCsv(getFlag(rest, '--mentions', '')),
        ticket_id: getFlag(rest, '--ticket', ''),
      });
    }
    if (sub === 'board') {
      return call('swarm-cortex:board', {
        db, swarm_id: id,
        reader: getFlag(rest, '--reader', null),
        mode: getFlag(rest, '--mode', 'summary'),
        sender: getFlag(rest, '--sender', null),
        recipient: getFlag(rest, '--recipient', null),
        mark_read: rest.includes('--mark-read'),
      });
    }
    if (sub === 'claim') {
      return call('swarm-cortex:claim-next', {
        db, swarm_id: id,
        handle: getFlag(rest, '--handle', 'worker-1'),
        ticket_id: getFlag(rest, '--ticket', null),
        worktree_path: getFlag(rest, '--worktree', ''),
      });
    }
    if (sub === 'review') {
      return call('swarm-cortex:verify-ticket', {
        db, swarm_id: id, action: 'submit_review',
        ticket_id: getFlag(rest, '--ticket', ''),
        author: getFlag(rest, '--author', getFlag(rest, '--handle', 'worker-1')),
        diff_summary: getFlag(rest, '--summary', ''),
        files_modified: splitCsv(getFlag(rest, '--files', '')),
      });
    }
    if (sub === 'verify') {
      return call('swarm-cortex:verify-ticket', {
        db, swarm_id: id,
        ticket_id: getFlag(rest, '--ticket', ''),
        verifier: getFlag(rest, '--verifier', 'verifier'),
        verdict: getFlag(rest, '--verdict', 'pass'),
        summary: getFlag(rest, '--summary', ''),
        test_cmd: getFlag(rest, '--test-cmd', ''),
        require_cross_family: !rest.includes('--allow-same-family'),
      });
    }
    if (sub === 'land') {
      return call('swarm-cortex:land-ticket', {
        db, swarm_id: id,
        ticket_id: getFlag(rest, '--ticket', ''),
        actor: getFlag(rest, '--actor', 'coordinator'),
        head_sha: getFlag(rest, '--sha', ''),
        rebased_on_main: rest.includes('--rebased'),
      });
    }
    if (sub === 'monitor') {
      return call('swarm-cortex:monitor', { db, swarm_id: id, auto_nudge: rest.includes('--nudge') });
    }
    if (['swap', 'salvage', 'retire'].includes(sub)) {
      const modelFlag = getFlag(rest, '--model', null);
      return call('swarm-cortex:lifecycle', {
        db, action: sub, swarm_id: id,
        handle: getFlag(rest, '--handle', ''),
        new_provider: getFlag(rest, '--provider', ''),
        ...(modelFlag !== null ? { new_model: modelFlag } : {}),
        progress_summary: getFlag(rest, '--summary', ''),
        reason: getFlag(rest, '--reason', ''),
      });
    }
    if (sub === 'set-state') {
      const compactions = getFlag(rest, '--compactions', null);
      return call('swarm-cortex:lifecycle', {
        db, action: 'set_state', swarm_id: id,
        handle: getFlag(rest, '--handle', ''),
        state: getFlag(rest, '--state', 'waiting'),
        ...(compactions !== null ? { compaction_count: Number(compactions) } : {}),
      });
    }
    if (sub === 'replay') {
      const upTo = getFlag(rest, '--up-to', null);
      return call('swarm-cortex:lifecycle', { db, action: 'replay', swarm_id: id, ...(upTo ? { up_to_post_id: Number(upTo) } : {}) });
    }
    throw new Error(`Unsupported swarm subcommand: ${sub}`);
  } finally {
    if (ownDb) {
      try { db.close(); } catch (err) { void err; }
    }
  }
}
