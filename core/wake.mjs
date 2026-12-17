import { makeError, safeJsonParse } from './config.mjs';
import { kvSetLossless, runInTx } from './db.mjs';
import { getSelfIdentityAsync, isProcessIdentityAliveAsync } from './proc.mjs';
import { receiveLocal } from './delivery.mjs';
import { digest, projectScope } from './run-request.mjs';
import { runGoal } from './goal.mjs';
import { readProgress } from './task-poll.mjs';

// A failed local commit may leave our own ticket after the caller returned.
// Distinguish that case from another in-flight invocation in the same process.
const running = new Set();

// Read the owner outside the transaction. Following a crash, only a still
// identical ticket may be adopted. No expiration can evict a live owner.
async function claim(db) {
  const rows = db.prepare("SELECT key,value_json FROM kv WHERE key GLOB 'wake:goal:*' ORDER BY updated_at, key").all();
  for (const row of rows) {
    const job = safeJsonParse(row.value_json);
    if (!job?.input || (typeof job.until === 'string' && Date.parse(job.until) > Date.now())) continue;
    const old = job.owner;
    if (old && (old.pid === process.pid ? running.has(row.value_json) :
      await isProcessIdentityAliveAsync(old.pid, old.start_time, {failSafeOnProbeError:true}))) continue;
    const owner = await getSelfIdentityAsync();
    if (!owner.start_time) return null;
    const owned = { input: job.input, store: job.store, generation: job.generation + 1, owner };
    const ticket = row.key, key = ticket.slice(5);
    const lookup = db.prepare('SELECT value_json FROM kv WHERE key=?');
    const raw = id => lookup.get(id)?.value_json;
    const held = runInTx(db, () => {
      if (raw(ticket) !== row.value_json) return null;
      kvSetLossless(db,ticket,owned);
      return { token: raw(ticket), parent: raw(key) };
    });
    if (!held) continue;
    const assert = () => {
      if (raw(ticket) !== held.token || raw(key) !== held.parent) {
        throw makeError('GOAL_INPUT_CHANGED','The claim or source changed.');
      }
      return true;
    };
    const save = (id, data) => runInTx(db, () => {
      assert();
      kvSetLossless(db,id,data);
      if (id === key) held.parent = raw(key);
    });
    const finish = ({ again, until, reason, completed }) => runInTx(db, () => {
      if (raw(ticket) !== held.token) return;
      if (raw(key) !== held.parent) reason = 'GOAL_INPUT_CHANGED';
      if (!reason && (again || until)) {
        kvSetLossless(db,ticket,{...owned,owner:undefined,until});
        return;
      }
      if (reason) {
        kvSetLossless(db,'notice:'+key,{
          completed: completed ?? 0, reason: /^[a-z0-9_]{1,64}$/i.test(reason) ? reason : 'INSPECT_ORIGINAL',
          options: ['inspect_original','keep_verified_work'],
          decision: reason === 'capability_gap' ? 'supply_input' : 'resolve_blocker',
        });
      }
      db.prepare('DELETE FROM kv WHERE key=?').run(ticket);
    });
    running.add(held.token);
    return { key, input: owned.input, store: owned.store, assert, save, finish,
      release: () => running.delete(held.token) };
  }
}

// Only a new, explicitly queued, read-only team goal may enter this loop.
// Polls, old reservations, implementation and external deliveries never do.
export async function advanceBackground(db, cfg, {testExecutor,checkProvider} = {}) {
  const lease = await claim(db);
  if (!lease) return;
  const {projectDir,requestId,prompt,member,reviewer,outputCheck} = lease.input;
  let completed = 0;
  const read = () => {
    lease.assert();
    const source = readProgress(db,projectDir,requestId,true);
    if (source.key !== lease.key) throw makeError('GOAL_INPUT_CHANGED','No matching source.');
    return source;
  };
  try {
    if (lease.store !== digest(projectScope(cfg.dataDir))) {
      throw makeError('GOAL_INPUT_CHANGED','The local receiving store changed.');
    }
    const prior = read();
    const before = prior.task.handoff;
    completed = before.evidence.filter(e=>e.valid).length;
    if (prior.pending || (prior.task.active && !prior.executing)) {
      return lease.finish({reason:'INSPECT_ORIGINAL',completed});
    }
    // Follow the original running step. A bare reservation has no such owner.
    if (prior.executing) return lease.finish({again:true});
    let state;
    if (!prior.receipt) {
      // Already checked? Only compare the retired input to the current
      // host. No execution lease or execute permission goes to inspection.
      const execute = before.next !== 'collect';
      state = await runGoal(db, {projectDir,requestId,prompt,member,reviewer,outputCheck,
        cfg,testExecutor,checkProvider,lease:execute ? lease : undefined,team:true,background:true,execute});
    }
    const current = read();
    const handoff = current.task.handoff;
    const previous = completed;
    completed = handoff.evidence.filter(e=>e.valid).length;
    if (current.pending || state?.stop) return lease.finish({reason:state?.stop || 'INSPECT_ORIGINAL',completed});
    if (current.receipt || handoff.next === 'collect') {
      await receiveLocal(db,cfg,read);
      return lease.finish({});
    }
    if (state?.status === 'incomplete' && !state.delivery &&
        !state.inspection_only && completed > previous) {
      return lease.finish({again:true});
    }
    return lease.finish({reason:state?.status || 'INSPECT_ORIGINAL',completed});
  } catch (err) {
    // A competing SQLite writer cannot decide this goal. Leave the ticket
    // intact. The next claim must re-read both the turn and file receipts.
    if (err.code === 'ERR_SQLITE_ERROR' && [5,6].includes(err.errcode & 255)) return;
    if (err.deferredUntil) return lease.finish({until:err.deferredUntil});
    return lease.finish({reason:err.code || 'INSPECT_ORIGINAL',completed});
  } finally {
    lease.release();
  }
}
