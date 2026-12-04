import {
  createApprovalRequest, decideApprovalRequest, deleteExecutionBrake,
  expireStaleApprovals, listApprovalRequests, listExecutionBrakes, saveExecutionBrake,
} from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { approvalRequiredBody } from './http-json-result.mjs';
import { reconcileWorktreeMerge } from './worktree.mjs';

export const governanceRoutes = {
  "GET /api/approvals": function getApprovals({ db, url, res, sendJson }) {
    const status = url.searchParams.get('status') || null;
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJson(res, 200, {
      ...listApprovalRequests(db, { status, limit }),
      brakes: listExecutionBrakes(db, { enabledOnly: false }),
    });
    return true;
  },

  "POST /api/approvals/brakes": function postApprovalsBrakes({ db, postJson }) {
    return postJson(parsed => ({
      brake: saveExecutionBrake(db, {
        brakeId: parsed.brake_id || null,
        name: parsed.name,
        kind: parsed.kind,
        scopeProject: parsed.scope_project || '*',
        targetPattern: parsed.target_pattern || '*',
        actionTypes: parsed.action_types || ['*'],
        riskLevel: parsed.risk_level || 'high',
        threshold: parsed.threshold ?? null,
        effect: parsed.effect || null,
        reason: parsed.reason || '',
        enabled: parsed.enabled !== false,
      }),
    }));
  },

  "POST /api/approvals/brakes/delete": function postApprovalsBrakesDelete({ db, postJson }) {
    return postJson(parsed => deleteExecutionBrake(db, parsed.brake_id || parsed.id), 404);
  },

  "POST /api/approvals/request": function postApprovalsRequest({ db, postJson }) {
    return postJson(parsed => ({
      approval: createApprovalRequest(db, {
        actionType: parsed.action_type || 'task_dispatch',
        riskLevel: parsed.risk_level || 'high',
        actor: parsed.actor || 'collab-hub',
        member: parsed.member || null,
        projectDir: parsed.project_dir || '',
        batchId: parsed.batch_id || null,
        summary: parsed.summary,
        payloadSha256: parsed.payload_sha256 || '',
        payloadPreview: parsed.payload_preview || {},
        matchedBrakeId: parsed.matched_brake_id || null,
        ttlMinutes: parsed.ttl_minutes ?? 60,
      }),
    }));
  },

  "POST /api/approvals/decide": async function postApprovalsDecide({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, {
        approval: decideApprovalRequest(db, {
          approvalId: parsed.approval_id,
          decision: parsed.decision,
          decidedBy: parsed.decided_by || 'operator',
          note: parsed.note || '',
        }),
      });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined }); }
    return true;
  },

  "POST /api/approvals/resume": async function postApprovalsResume({ db, req, res, dispatchDeps, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, await approveAndResumeWithRuntime(db, {
        approvalId: parsed.approval_id,
        decidedBy: parsed.decided_by || 'operator',
        note: parsed.note || '',
        allowAlreadyApproved: Boolean(parsed.allow_already_approved),
      }, dispatchDeps));
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') {
        sendJson(res, 202, approvalRequiredBody(err));
      } else {
        sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
      }
    }
    return true;
  },

  "POST /api/approvals/expire": async function postApprovalsExpire({ db, req, res, readBoundedJson, sendJson }) {
    await readBoundedJson(req);
    sendJson(res, 200, expireStaleApprovals(db));
    return true;
  },

  "POST /api/worktrees/reconcile-merge": async function postWorktreesReconcileMerge({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.cleanup !== undefined && typeof parsed.cleanup !== 'boolean') {
      sendJson(res, 400, { error: 'cleanup must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, reconcileWorktreeMerge(db, {
        taskId: parsed.task_id,
        approvalId: parsed.approval_id || null,
        cleanup: parsed.cleanup === true,
      }));
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
    }
    return true;
  },
};
