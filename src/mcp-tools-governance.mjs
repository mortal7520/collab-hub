import { DASHBOARD_HOST, DASHBOARD_PORT } from './config.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { exportOtlpGenAiTraces } from './interop.mjs';
import { auditTokenEfficiency, getLiveAgentUsage } from './live-usage.mjs';
import { deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';
import * as v6Core from './collab-v6.mjs';
import { getProtocolConvergenceInfo } from './acp-bridge.mjs';

export const governanceTools = {
  collab_budget(db, args) {
    const act = args.action;
    if (act === 'list') return { policies: listBudgetPolicies(db) };
    if (act === 'evaluate') return evaluateBudget(db, { member: args.member || null, projectDir: args.project_dir || null });
    if (act === 'set') {
      return {
        policy: setBudgetPolicy(db, {
          policyId: args.policy_id || null,
          scopeType: args.scope_type || 'agent',
          scopeId: args.scope_id || '*',
          dailyTokenLimit: args.daily_token_limit ?? null,
          dailyCallLimit: args.daily_call_limit ?? null,
          softWarnPct: args.soft_warn_pct ?? 80,
          onExceed: args.on_exceed || 'warn',
          enabled: args.enabled !== false,
        }),
      };
    }
    if (act === 'delete') return deleteBudgetPolicy(db, args.policy_id);
    throw new Error(`Unsupported collab_budget action: ${act}`);
  },
  collab_triggers(db, args) {
    const act = args.action;
    if (act === 'routine_save') return { routine: v6Core.saveRoutine(db, args) };
    if (act === 'routine_trigger') return v6Core.triggerRoutine(db, args);
    if (act === 'routine_list') return { routines: v6Core.listRoutines(db, { triggerMode: args.trigger_mode || null, limit: args.limit ?? 50 }) };
    if (act === 'war_room_create') return { war_room: v6Core.createWarRoom(db, args) };
    if (act === 'war_room_artifact') return v6Core.postWarRoomArtifact(db, args);
    if (act === 'war_room_list') return { war_rooms: v6Core.listWarRooms(db, { status: args.status || null, limit: args.limit ?? 50 }) };
    if (act === 'microapp_save') return { microapp: v6Core.saveMicroapp(db, args) };
    if (act === 'microapp_list') return { microapps: v6Core.listMicroapps(db, { limit: args.limit ?? 50 }) };
    if (act === 'list') return { triggers: listTriggers(db) };
    if (act === 'save') {
      const action = args.trigger_action || args.operation;
      if (!action) throw new Error('trigger_action is required when saving a trigger');
      return {
        trigger: saveTrigger(db, {
          triggerId: args.trigger_id || null,
          name: args.name,
          kind: args.kind || 'interval',
          action,
          intervalSec: args.interval_sec ?? 900,
          eventMatch: args.event_match || null,
          enabled: args.enabled !== false,
        }),
      };
    }
    if (act === 'delete') return deleteTrigger(db, args.trigger_id || args.id);
    if (act === 'run') return runTriggerNow(db, args.trigger_id || args.id);
    throw new Error(`Unsupported collab_triggers action: ${act}`);
  },
  async collab_webhooks(db, args) {
    const act = args.action;
    if (act === 'list') return { webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] };
    if (act === 'save') {
      return {
        webhook: await saveWebhook(db, {
          webhookId: args.webhook_id || null,
          name: args.name,
          format: args.format || 'generic',
          url: args.url,
          secretEnv: args.secret_env || null,
          events: args.events || ['*'],
          enabled: args.enabled !== false,
        }),
      };
    }
    if (act === 'delete') return deleteWebhook(db, args.webhook_id);
    if (act === 'test') {
      return deliverWebhook(db, args.webhook_id, {
        event_type: 'webhook.test',
        actor: 'collab-hub',
        payload: { message: 'CollabHub v3.0 webhook test via MCP' },
      });
    }
    throw new Error(`Unsupported collab_webhooks action: ${act}`);
  },
  collab_usage(db, args) {
    if (args.action === 'compress_context') {
      const target = args.payload !== undefined ? args.payload : (args.text ?? '');
      return compressContextPayload(target, {
        mode: args.mode || 'auto',
        maxChars: args.max_chars ?? 12000,
      });
    }
    if (args.action === 'audit') {
      return auditTokenEfficiency(db, { includeLocalScan: args.include_local_scan !== false });
    }
    if (args.action === 'traces') {
      return exportOtlpGenAiTraces(db, {
        batchId: args.batch_id || null,
        taskId: args.task_id || null,
        limit: args.limit ?? 50,
      });
    }
    if (args.action === 'cache_flamegraph') return v6Core.computePromptCacheFlamegraph(db);
    if (args.action === 'fleet_overview') return v6Core.getFleetOverview(db);
    if (args.action === 'protocols') return getProtocolConvergenceInfo(`http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`);
    const snap = getLiveAgentUsage(db, { includeLocalScan: args.include_local_scan !== false });
    return args.action === 'summary' ? { scanned_at: snap.scanned_at, totals: snap.totals, privacy_note: snap.privacy_note } : snap;
  },
};
