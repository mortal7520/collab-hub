import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const cliRequestTaskId = (project, provider, runtime, requestId) =>
  'cli-session-' + hash([project, provider, runtime, requestId]);

const coordinates = origin => [origin.project_dir, origin.provider, 'cli-session/' + origin.runtime, origin.session_id];
const failure = (code, message) => Object.assign(new Error(message), { code });

export function bindSessionReturn(db, taskId, origin, {autoReceive=false} = {}) {
  const key = coordinates(origin);
  const requestId = 'handoff-return-' + hash(taskId);
  const deliveryTaskId = cliRequestTaskId(origin.project_dir, origin.provider, origin.runtime, requestId);
  if (taskId === origin.task_id || taskId === deliveryTaskId) {
    throw failure('INVALID_RETURN_SOURCE', 'A conversation cannot receive its own origin or delivery turn');
  }
  db.prepare(`INSERT INTO session_returns
    (task_id,origin_project,origin_provider,origin_channel,origin_session,delivery_request_id,delivery_task_id,auto_receive,attached_at)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO NOTHING`)
    .run(taskId, ...key, requestId, deliveryTaskId, Number(autoReceive), new Date().toISOString());
  const record = db.prepare(`SELECT delivery_request_id FROM session_returns
    WHERE task_id=? AND origin_project=? AND origin_provider=? AND origin_channel=? AND origin_session=?`)
    .get(taskId, ...key);
  if (!record) throw failure('SESSION_RETURN_CONFLICT', 'This task already has a different original conversation');
}

export function readSessionReturns(db, origin, taskId) {
  const fields = `r.task_id,r.delivery_request_id,r.delivery_task_id,r.attached_at,r.auto_error_code,
    w.member AS worker,w.channel AS worker_channel,w.project_dir AS worker_project,
    w.state AS worker_state,${taskId === undefined ? 'NULL' : 'w.result_text'} AS result_text,
    w.result_text IS NOT NULL AND length(trim(w.result_text))>0 AS worker_has_result,w.error_code,
    CASE WHEN json_valid(w.meta_json) THEN json_extract(w.meta_json,'$.ephemeral') END AS worker_ephemeral,
    CASE WHEN json_valid(w.meta_json) THEN json_extract(w.meta_json,'$.return_source_task_id') END AS worker_return_source,
    d.state AS delivery_state,d.error_code AS delivery_error_code,
    CASE WHEN json_valid(d.meta_json) THEN json_extract(d.meta_json,'$.retryable_before_send') END AS delivery_retryable,
    CASE WHEN json_valid(d.meta_json) THEN json_extract(d.meta_json,'$.return_source_task_id') END AS delivery_source`;
  const filters = `r.origin_project=? AND r.origin_provider=? AND r.origin_channel=? AND r.origin_session=?`;
  const where = taskId === undefined ? filters : filters + ' AND r.task_id=?';
  return db.prepare(`SELECT ${fields} FROM session_returns r
    LEFT JOIN tasks w ON w.task_id=r.task_id LEFT JOIN tasks d ON d.task_id=r.delivery_task_id
    WHERE ${where} ORDER BY r.attached_at DESC,r.task_id DESC LIMIT 100`)
    .all(...coordinates(origin), ...(taskId === undefined ? [] : [taskId]));
}

export function pendingAutomaticReturns(db) {
  return db.prepare(`SELECT r.task_id,r.origin_project AS project_dir,r.origin_provider AS provider,
      substr(r.origin_channel,13) AS runtime,r.origin_session AS session_id
    FROM session_returns r JOIN tasks w ON w.task_id=r.task_id
    LEFT JOIN tasks d ON d.task_id=r.delivery_task_id
    WHERE r.auto_receive=1 AND d.task_id IS NULL AND w.state='completed' AND length(trim(w.result_text))>0
      AND NOT EXISTS (SELECT 1 FROM member_status m WHERE m.member=r.origin_provider AND m.cooldown_until>?
        AND (m.cooldown_channel IS NULL OR m.cooldown_channel='' OR m.cooldown_channel=r.origin_channel
          OR m.cooldown_channel=r.origin_provider||'-cli'))
      AND (SELECT state FROM tasks o WHERE o.project_dir=r.origin_project AND o.channel=r.origin_channel
        AND o.member=r.origin_provider AND o.session_id=r.origin_session
        ORDER BY COALESCE(o.attempted_at,o.created_at) DESC,o.rowid DESC LIMIT 1) NOT IN ('running','uncertain')
    ORDER BY r.attached_at,r.task_id LIMIT 6`).all(new Date().toISOString());
}
