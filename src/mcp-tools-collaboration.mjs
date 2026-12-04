import { resolveToolAuthor, resolveToolOperator } from './mcp-tool-policy.mjs';
import { DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from './artifacts.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { dispatchWorktreeRework } from './merge-queue.mjs';
import { mergeQueueOps, worktreeCommentOps } from './worktree-ops.mjs';
import { exportOtlpGenAiTraces } from './interop.mjs';
import { auditTokenEfficiency, getLiveAgentUsage } from './live-usage.mjs';
import { deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';
import { roomOps } from './room-ops.mjs';
import * as v6Core from './collab-v6.mjs';
import { getProtocolConvergenceInfo } from './acp-bridge.mjs';

export const collaborationTools = {
  collab_worktree_comments(db, args, opts) {
    if (args.action === 'list') return worktreeCommentOps.list(db, args.task_id);
    if (args.action === 'add') return worktreeCommentOps.add(db, args, { author: resolveToolAuthor(opts, args.author, 'reviewer') });
    if (args.action === 'resolve') return worktreeCommentOps.resolve(db, args);
    if (args.action === 'dispatch_rework') return dispatchWorktreeRework(db, { taskId: args.task_id, member: args.member || null, extraNote: args.extra_note || '' });
    throw new Error(`Unsupported collab_worktree_comments action: ${args.action}`);
  },

  collab_merge_queue(db, args) {
    if (args.action === 'list') return mergeQueueOps.list(db, args);
    if (args.action === 'enqueue') return mergeQueueOps.enqueue(db, args);
    if (args.action === 'remove') return mergeQueueOps.remove(db, args);
    if (args.action === 'validate') return mergeQueueOps.validate(db, args);
    if (args.action === 'process') return mergeQueueOps.process(db, args);
    throw new Error(`Unsupported collab_merge_queue action: ${args.action}`);
  },

  collab_room(db, args) {
    return roomOps.dispatch(db, args.action, args);
  },

  collab_handoff_pack(db, args) {
    return buildHandoffPack(db, {
      projectDir: args.project_dir || WORKSPACE_ROOT,
      roomId: args.room_id || null,
      targetMember: args.target_member || null,
      saveArtifact: Boolean(args.save_artifact),
      format: args.format || 'markdown',
      compress: Boolean(args.compress),
      maxBytes: args.max_bytes ?? 24000,
    });
  },

  collab_consensus(db, args, opts) {
    const act = args.action;
    const trustedOperator = resolveToolOperator(opts, args);
    if (
      (act === 'arena_falsify' || (act === 'arena_list' && Boolean(args.reveal_blind)))
      && opts?.fromMcpProtocol === true
      && opts?.allowOperatorMutations !== true
    ) {
      throw Object.assign(
        new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_consensus.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
        { code: 'OPERATOR_AUTHORITY_REQUIRED' },
      );
    }
    if (act === 'arena_create') return { arena: v6Core.createArenaRun(db, args) };
    if (act === 'arena_candidate') return v6Core.submitBlindCandidate(db, args);
    if (act === 'arena_verify') return v6Core.verifyTruthLadder(db, args);
    if (act === 'arena_review_round') return v6Core.recordReviewRound(db, args);
    if (act === 'arena_falsify') return v6Core.falsifyArenaConsensus(db, { ...args, actor: trustedOperator });
    if (act === 'arena_list') return { runs: v6Core.listArenaRuns(db, { status: args.status || null, limit: args.limit ?? 30, revealBlind: Boolean(args.reveal_blind) }) };
    if (act === 'list') return { rounds: listConsensusRounds(db, { roomId: args.room_id || null, limit: args.limit ?? 20 }) };
    if (act === 'create') {
      if (args.auto_dispatch !== undefined && typeof args.auto_dispatch !== 'boolean') {
        throw new Error('auto_dispatch must be a strict boolean');
      }
      return createConsensusRound(db, {
        roundId: args.round_id || null,
        roomId: args.room_id || null,
        topic: args.topic,
        members: args.members,
        projectDir: args.project_dir || WORKSPACE_ROOT,
        autoDispatch: args.auto_dispatch === true,
      });
    }
    if (act === 'vote') {
      return {
        round: recordConsensusVote(db, {
          roundId: args.round_id,
          member: args.member,
          stance: args.stance,
          confidence: args.confidence ?? 0.85,
          rationale: args.rationale || '',
          blockers: args.blockers || [],
        }),
      };
    }
    if (act === 'sync') {
      return syncConsensusVotesFromTasks(db, args.round_id, {
        poll: Boolean(args.wait_sec !== undefined),
        waitSec: args.wait_sec ?? 0,
        autoSynthesize: Boolean(args.auto_synthesize),
      });
    }
    if (act === 'synthesize') return { round: synthesizeConsensus(db, args.round_id) };
    throw new Error(`Unsupported collab_consensus action: ${act}`);
  },

  collab_artifacts(db, args, opts) {
    const act = args.action;
    if (act === 'list') return { artifacts: listArtifacts(db, { roomId: args.room_id || null, project: args.project || null, limit: args.limit ?? 30 }) };
    if (act === 'get') {
      const artifact = getArtifact(db, args.artifact_id);
      if (!artifact) throw new Error(`Artifact not found or expired: ${args.artifact_id}`);
      return { artifact };
    }
    if (act === 'put') {
      return {
        artifact: putArtifact(db, {
          artifactId: args.artifact_id || null,
          roomId: args.room_id || null,
          project: args.project || null,
          name: args.name,
          content: args.content,
          mimeType: args.mime_type || 'text/markdown',
          author: resolveToolAuthor(opts, args.author, 'collab-hub'),
          tags: args.tags || [],
          ttlHours: args.ttl_hours ?? 72,
        }),
      };
    }
    if (act === 'delete') return deleteArtifact(db, args.artifact_id);
    if (act === 'prune') return pruneExpiredArtifacts(db);
    throw new Error(`Unsupported collab_artifacts action: ${act}`);
  },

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
