import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';
import { addSteeringNote, auditRuleParity, buildReviewInbox, buildTraceReplay, computeSteeringIdempotencyKey, detectWorktreeCollisions, listHandoffContracts } from './collab-v4.mjs';
import { openHubDb } from './db.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from './artifacts.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { roomOps } from './room-ops.mjs';

export const commands = {
  async room({ db, flag, flags, positionals }) {
    const sub = positionals[0] || 'list';
    let result;
    if (sub === 'create') {
      result = await roomOps.create(db, {
        name: positionals[1] || flag('name'), goal: flag('goal', ''), project_dir: flag('dir') || null,
        write_agent_pointers: flags['no-pointers'] !== true,
        agents: flag('agents') ? String(flag('agents')).split(',').map((s) => s.trim()).filter(Boolean) : ['agy', 'codex', 'claude', 'dsh', 'muse'],
        create_git_repo: flags['no-git'] !== true,
        auto_register_clis: flag('cli') ? String(flag('cli')).split(',').map((s) => s.trim()).filter(Boolean) : [],
        launch_apps: flag('launch') ? String(flag('launch')).split(',').map((s) => s.trim()).filter(Boolean) : [],
        confirmed: flags.confirm === true,
      }, { workspaceRoot: flag('root') || WORKSPACE_ROOT });
    } else if (sub === 'list') {
      result = roomOps.list(db);
    } else if (sub === 'status') {
      result = roomOps.status(db, positionals[1] || flag('room') || flag('id'));
    } else if (sub === 'claim') {
      result = roomOps.claim(db, {
        room_id: flag('room') || positionals[1], path_glob: flag('path') || positionals[2],
        owner_agent: flag('agent') || flag('owner') || positionals[3],
        ttl_minutes: Number(flag('ttl', '30')), notes: flag('notes', ''),
      }, { projectDir: false, alias: false, scope: false, spread: false });
    } else if (sub === 'renew') {
      result = roomOps.renew(db, {
        claim_id: flag('claim') || positionals[1], owner_agent: flag('agent') || null, ttl_minutes: Number(flag('ttl', '30')),
      }, { alias: false, scope: false });
    } else if (sub === 'release') {
      result = roomOps.release(db, {
        claim_id: flag('claim') || null, room_id: flag('room') || null, path_glob: flag('path') || null, owner_agent: flag('agent') || null,
      }, { projectDir: false, alias: false, scope: false });
    } else if (sub === 'log') {
      result = roomOps.log(db, {
        room_id: flag('room') || positionals[1], actor: flag('actor', 'cli'), kind: flag('kind', 'note'),
        message: flag('message') || positionals.slice(2).join(' '),
      }, { projectDir: false });
    } else if (sub === 'stage') {
      result = roomOps.stage(db, {
        room_id: flag('room') || positionals[1], agent: flag('agent') || positionals[2], rel_path: flag('file') || positionals[3],
        content: flag('content') || (flag('src-file') ? fs.readFileSync(flag('src-file'), 'utf8') : ''),
        overwrite: flags['no-overwrite'] !== true,
      });
    } else if (sub === 'promote') {
      result = roomOps.promote(db, {
        room_id: flag('room') || positionals[1], agent: flag('agent') || positionals[2], rel_path: flag('file') || positionals[3],
        dest_rel_path: flag('dest') || null, task_scope: flag('scope', ''),
        confirmed: flags.confirm === true, approval_id: flag('approval') || null,
      }, { projectDir: false });
    } else if (sub === 'reconcile-stale') {
      result = roomOps.reconcileStale(db);
    } else {
      throw new Error(`Unknown room subcommand "${sub}". Use: create | list | status | claim | renew | release | log | stage | promote | reconcile-stale`);
    }
    console.log(JSON.stringify(result, null, 2));
  },
  handoff({ db, flag, flags }) {
    console.log(JSON.stringify(buildHandoffPack(db, {
      projectDir: flag('dir') || WORKSPACE_ROOT,
      roomId: flag('room') || null,
      targetMember: flag('member') || null,
      saveArtifact: Boolean(flags.save),
    }), null, 2));
  },
  async consensus({ db, flag, flags, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify({ rounds: listConsensusRounds(db, { roomId: flag('room') || null }) }, null, 2));
    else if (sub === 'create') console.log(JSON.stringify(await createConsensusRound(db, { roomId: flag('room') || null, topic: flag('topic') || positionals.slice(1).join(' '), autoDispatch: Boolean(flags.dispatch) }), null, 2));
    else if (sub === 'vote') console.log(JSON.stringify({ round: recordConsensusVote(db, { roundId: flag('round') || positionals[1], member: flag('member'), stance: flag('stance'), confidence: Number(flag('confidence', '0.85')), rationale: flag('rationale', '') }) }, null, 2));
    else if (sub === 'sync') console.log(JSON.stringify(await syncConsensusVotesFromTasks(db, flag('round') || positionals[1], { poll: Boolean(flags.poll), waitSec: Number(flag('wait', '0')), autoSynthesize: Boolean(flags['auto-synthesize']) }), null, 2));
    else if (sub === 'synthesize') console.log(JSON.stringify({ round: synthesizeConsensus(db, flag('round') || positionals[1]) }, null, 2));
    else throw new Error(`Unknown consensus subcommand "${sub}". Use: list | create | vote | sync | synthesize`);
  },
  artifacts({ db, flag, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify({ artifacts: listArtifacts(db, { roomId: flag('room') || null }) }, null, 2));
    else if (sub === 'get') console.log(JSON.stringify({ artifact: getArtifact(db, positionals[1] || flag('id')) }, null, 2));
    else if (sub === 'put') console.log(JSON.stringify({ artifact: putArtifact(db, { roomId: flag('room') || null, name: flag('name') || positionals[1], content: flag('content') || fs.readFileSync(flag('file'), 'utf8'), author: flag('author', 'cli') }) }, null, 2));
    else if (sub === 'delete') console.log(JSON.stringify(deleteArtifact(db, positionals[1] || flag('id')), null, 2));
    else if (sub === 'prune') console.log(JSON.stringify(pruneExpiredArtifacts(db), null, 2));
    else throw new Error(`Unknown artifacts subcommand "${sub}". Use: list | get | put | delete | prune`);
  },
  inbox({ db, flag }) {
    const res = buildReviewInbox(db, { projectDir: flag('dir') || process.cwd() });
    console.log(JSON.stringify(res, null, 2));
  },
  async steer({ db, flag, positionals }) {
    const idempotencyKey = flag('idempotency-key') || `cli_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const expectedSteeringId = computeSteeringIdempotencyKey(idempotencyKey);
    const payload = {
      task_id: flag('task') || null,
      room_id: flag('room') || null,
      priority: flag('priority', 'high'),
      instruction: flag('instruction') || positionals.join(' '),
      idempotency_key: idempotencyKey,
    };
    let res = null;
    let httpFailure = null;
    if (process.platform !== 'win32' && !process.env.COLLAB_HUB_DB_PATH) {
      const base = `http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`;
      try {
        const r = await fetch(`${base}/api/tasks/steer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', Origin: base },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(4000),
        });
        if (r.ok) {
          res = { transport: 'wsl-single-writer-http', ...(await r.json()) };
        } else {
          httpFailure = `HTTP ${r.status}: ${await r.text().catch(() => r.statusText)}`;
        }
      } catch (err) {
        // Ambiguous network/timeout outcome: inspect original server state before retrying or falling back
        const qs = new URLSearchParams();
        if (payload.task_id) qs.set('task_id', payload.task_id);
        if (payload.room_id) qs.set('room_id', payload.room_id);
        try {
          const check = await fetch(`${base}/api/v4/steering?${qs.toString()}`, { signal: AbortSignal.timeout(2500) });
          if (check.ok) {
            const body = await check.json();
            const existing = (body?.notes || []).find((n) => n.steering_id === expectedSteeringId);
            if (existing) {
              res = { transport: 'wsl-single-writer-http', ok: true, deduplicated: true, note: existing };
            } else {
              const retry = await fetch(`${base}/api/tasks/steer`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', Origin: base },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(4000),
              });
              if (retry.ok) {
                res = { transport: 'wsl-single-writer-http', ...(await retry.json()) };
              } else {
                httpFailure = `HTTP ${retry.status}: ${await retry.text().catch(() => retry.statusText)}`;
              }
            }
          }
        } catch {
          // Confirm daemon is truly offline via health check before local DB fallback
          try {
            const hc = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
            if (hc.ok) httpFailure = String(err?.message || err);
          } catch { /* daemon offline; safe to fall back to local write below */ }
        }
      }
    }
    if (httpFailure && !res) {
      console.error(JSON.stringify({ ok: false, error: httpFailure }, null, 2));
      process.exitCode = 1;
    } else {
      if (!res) {
        const writeDb = db || openHubDb();
        res = {
          ok: true,
          note: addSteeringNote(writeDb, {
            taskId: payload.task_id,
            roomId: payload.room_id,
            priority: payload.priority,
            instruction: payload.instruction,
            idempotencyKey,
          }),
        };
        if (!db) writeDb.close();
      }
      console.log(JSON.stringify(res, null, 2));
    }
  },
  handoffs({ db, flag }) {
    console.log(JSON.stringify({ handoffs: listHandoffContracts(db, { batchId: flag('batch') || null, taskId: flag('task') || null }) }, null, 2));
  },
  trace({ db, flag }) {
    console.log(JSON.stringify(buildTraceReplay(db, { batchId: flag('batch') || null, taskId: flag('task') || null }), null, 2));
  },
  'worktree-collisions'({ db, flag }) {
    console.log(JSON.stringify(detectWorktreeCollisions(db, { projectDir: flag('dir') || process.cwd() }), null, 2));
  },
  'rule-parity'({ flag }) {
    console.log(JSON.stringify(auditRuleParity({ projectDir: flag('dir') || process.cwd() }), null, 2));
  },
};
