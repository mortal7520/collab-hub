import { reserveAndDispatch } from './executor-dispatch-reservation.mjs';
import { prepareDispatch } from './executor-dispatch-prepare.mjs';

export { callBatonTool, canonicalGoJson, sha256Hex, uuidv5Url } from './executor-drivers.mjs';
export { awaitActiveRuns, cancelTask, recordNativeHandoff, reconcileTask, sweepOrphanTasks } from './executor-task-control.mjs';
export { appendTaskLog, getTaskLogs } from './executor-task-log.mjs';
export { pollBackgroundTask, pollBatchTasks } from './executor-poll.mjs';
export { reconcilePreSendDispatchRollbacks } from './executor-lease-recovery.mjs';
export { assertFleetNotPaused } from './executor-fleet-state.mjs';

export async function dispatchBackgroundTask(db, input, deps = {}) {
  return reserveAndDispatch(db, prepareDispatch(db, input, deps), deps);
}
