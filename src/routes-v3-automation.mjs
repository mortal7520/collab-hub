import { reconcileStaleTasks } from './self-improve.mjs';
import { ALLOWED_TRIGGER_ACTIONS, deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';

export const automationRoutes = {
  "GET /api/triggers": function getTriggers({ db, res, sendJson }) {
    sendJson(res, 200, {
      triggers: listTriggers(db),
      allowed_actions: [...ALLOWED_TRIGGER_ACTIONS],
    });
    return true;
  },

  "POST /api/triggers/save": function postTriggersSave({ db, postJson }) {
    return postJson(parsed => ({
      trigger: saveTrigger(db, {
        triggerId: parsed.trigger_id || null,
        name: parsed.name,
        kind: parsed.kind || 'interval',
        action: parsed.action || parsed.trigger_action,
        intervalSec: parsed.interval_sec ?? 900,
        eventMatch: parsed.event_match || null,
        enabled: parsed.enabled !== false,
      }),
    }));
  },

  "POST /api/triggers/delete": function postTriggersDelete({ db, postJson }) {
    return postJson(parsed => deleteTrigger(db, parsed.trigger_id || parsed.id), 404);
  },

  "POST /api/triggers/run": function postTriggersRun({ db, postJson }) {
    return postJson(parsed => runTriggerNow(db, parsed.trigger_id || parsed.id), 404);
  },

  "POST /api/tasks/reconcile-stale": async function postTasksReconcileStale({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, reconcileStaleTasks(db, {
        taskIds: Array.isArray(parsed.task_ids) ? parsed.task_ids : null,
        resolution: parsed.resolution || 'cancelled',
        note: parsed.note || '',
        confirmed: parsed.confirmed === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },

  "GET /api/webhooks": function getWebhooks({ db, res, sendJson }) {
    sendJson(res, 200, { webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] });
    return true;
  },

  "POST /api/webhooks/save": async function postWebhooksSave({ db, dispatchDeps, postJson }) {
    return postJson(async parsed => ({
      webhook: await saveWebhook(db, {
        webhookId: parsed.webhook_id || null,
        name: parsed.name,
        format: parsed.format || 'generic',
        url: parsed.url,
        secretEnv: parsed.secret_env || null,
        events: parsed.events || ['*'],
        enabled: parsed.enabled !== false,
      }, dispatchDeps.webhookDeps || {}),
    }));
  },

  "POST /api/webhooks/delete": function postWebhooksDelete({ db, postJson }) {
    return postJson(parsed => deleteWebhook(db, parsed.webhook_id || parsed.id), 404);
  },

  "POST /api/webhooks/test": function postWebhooksTest({ db, dispatchDeps, postJson }) {
    return postJson(parsed => deliverWebhook(db, parsed.webhook_id || parsed.id, {
      event_type: 'webhook.test',
      actor: 'collab-hub',
      payload: { message: 'CollabHub v3.0 webhook delivery test' },
    }, dispatchDeps.webhookDeps || {}));
  },
};
