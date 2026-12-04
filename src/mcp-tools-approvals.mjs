import {
  createApprovalRequest,
  decideApprovalRequest,
  deleteExecutionBrake,
  evaluateExecutionGates,
  expireStaleApprovals,
  listApprovalRequests,
  listExecutionBrakes,
  saveExecutionBrake,
} from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { reconcileWorktreeMerge } from './worktree.mjs';
import * as v6Core from './collab-v6.mjs';

export const approvalsTools = {
  collab_approvals(db, args, opts) {
    const act = args.action;
    const PRIVILEGED_APPROVAL_ACTIONS = new Set([
      'approve', 'reject', 'approve_and_resume', 'save_brake', 'delete_brake', 'reconcile_merge',
      'decide_escalation_cluster', 'toggle_fleet_pause', 'save_charter_rule', 'set_governance_tier', 'approval_bind',
    ]);
    if (PRIVILEGED_APPROVAL_ACTIONS.has(act) && opts?.fromMcpProtocol === true && opts?.allowOperatorMutations !== true) {
      throw Object.assign(
        new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_approvals.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
        { code: 'OPERATOR_AUTHORITY_REQUIRED' },
      );
    }
    const trustedDecider = opts?.fromMcpProtocol === true
      ? `server:${String(opts.trustedSessionActor || 'mcp-operator').replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, 56) || 'mcp-operator'}`
      : (args.decided_by || args.actor || 'operator');
    if (act === 'governance_overview') return v6Core.getGovernanceOverview(db, { riskLevel: args.risk_level || 'low' });
    if (act === 'worthiness_check') return v6Core.evaluateProblemWorthiness(args);
    if (act === 'taint_check') return v6Core.tagDataTaint(args);
    if (act === 'escalation_clusters') return v6Core.listEscalationClusters(db, { status: args.status || 'open', severity: args.severity || null, limit: args.limit ?? 50 });
    if (act === 'ingest_escalation') return v6Core.ingestEscalation(db, args);
    if (act === 'decide_escalation_cluster') return v6Core.decideEscalationCluster(db, { ...args, decided_by: trustedDecider });
    if (act === 'toggle_fleet_pause') return v6Core.toggleFleetPause(db, { ...args, actor: trustedDecider });
    if (act === 'set_governance_tier') return v6Core.setGovernanceTierOverride(db, { ...args, actor: trustedDecider });
    if (act === 'save_charter_rule') return { rule: v6Core.saveCharterRule(db, { ...args, actor: trustedDecider }) };
    if (act === 'approval_bind') {
      if (args.mode === 'verify' || args.binding) {
        return v6Core.verifyRevisionApprovalBinding(args.binding, {
          db,
          currentPlanRevisionSha: args.current_plan_revision_sha ?? args.currentPlanRevisionSha ?? '',
          approverActor: trustedDecider,
          expectedActionType: args.expected_action_type ?? args.expectedActionType ?? null,
          expectedPayload: args.expected_payload ?? args.expectedPayload,
          consume: Boolean(args.consume),
        });
      }
      return v6Core.computeRevisionApprovalBinding(db, args);
    }
    if (act === 'save_brake') {
      return {
        brake: saveExecutionBrake(db, {
          brakeId: args.brake_id || null,
          name: args.name,
          kind: args.kind,
          scopeProject: args.scope_project || '*',
          targetPattern: args.target_pattern || '*',
          actionTypes: args.action_types || ['*'],
          riskLevel: args.risk_level || 'high',
          threshold: args.threshold ?? null,
          effect: args.effect || null,
          reason: args.reason || '',
          enabled: args.enabled !== false,
        }),
      };
    }
    if (act === 'list_brakes') return { brakes: listExecutionBrakes(db, { enabledOnly: Boolean(args.enabled_only), project: args.project || null }) };
    if (act === 'delete_brake') return deleteExecutionBrake(db, args.brake_id);
    if (act === 'evaluate') {
      return evaluateExecutionGates(db, {
        actionType: args.action_type || 'task_dispatch',
        member: args.member || '',
        role: args.role || '',
        projectDir: args.project_dir || '',
        title: args.title || '',
        prompt: args.prompt || '',
        batchId: args.batch_id || null,
        reservePaths: args.reserve_paths || [],
        approvalId: args.approval_id || null,
      });
    }
    if (act === 'request') {
      return {
        approval: createApprovalRequest(db, {
          actionType: args.action_type || 'task_dispatch',
          riskLevel: args.risk_level || 'high',
          actor: args.actor || 'collab-hub',
          member: args.member || null,
          projectDir: args.project_dir || '',
          batchId: args.batch_id || null,
          summary: args.summary,
          payloadSha256: args.payload_sha256 || '',
          payloadPreview: args.payload_preview || {},
          matchedBrakeId: args.matched_brake_id || null,
          ttlMinutes: args.ttl_minutes ?? 60,
        }),
      };
    }
    if (act === 'list') {
      return {
        ...listApprovalRequests(db, { status: args.status || null, limit: args.limit ?? 50, skipExpire: true }),
        brakes: listExecutionBrakes(db, { enabledOnly: false }),
      };
    }
    if (act === 'approve') {
      return { approval: decideApprovalRequest(db, { approvalId: args.approval_id, decision: 'approve', decidedBy: trustedDecider, note: args.note || '' }) };
    }
    if (act === 'reject') {
      return { approval: decideApprovalRequest(db, { approvalId: args.approval_id, decision: 'reject', decidedBy: trustedDecider, note: args.note || '' }) };
    }
    if (act === 'approve_and_resume') {
      return approveAndResumeWithRuntime(db, {
        approvalId: args.approval_id,
        decidedBy: trustedDecider,
        note: args.note || '',
        allowAlreadyApproved: Boolean(args.allow_already_approved),
      });
    }
    if (act === 'expire') return expireStaleApprovals(db);
    if (act === 'reconcile_merge') {
      if (args.cleanup !== undefined && typeof args.cleanup !== 'boolean') {
        throw new Error('cleanup must be a strict boolean');
      }
      return reconcileWorktreeMerge(db, {
        taskId: args.task_id,
        approvalId: args.approval_id || null,
        cleanup: args.cleanup === true,
      });
    }
    throw new Error(`Unsupported collab_approvals action: ${act}`);
  },
};
