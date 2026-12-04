import { WORKSPACE_ROOT } from './config.mjs';
import { analyzeArchitectureHealth, getEvidenceReceipt, listAssets, scanProjectAssets } from './dual-graph.mjs';
import { evidenceActions, graphActions } from './graph-actions.mjs';
import {
  analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask,
  getEvolutionSummary, listImprovementItems, resolveImprovementItem, verifyUpgradeTask,
} from './evolution-api.mjs';
import {
  auditDeliverableQuality,
  buildAdversarialReviewBrief,
  scaffoldDesignSystemMd,
  scaffoldVibeSpecMd,
} from './quality-gate.mjs';
import { runDogfoodAudit } from './dogfood.mjs';
import * as v6Core from './collab-v6.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';

export const qualityTools = {
  collab_evolve(db, args, opts) {
    const act = args.action;
    const trustedOperator = opts?.fromMcpProtocol === true
      ? `server:${String(opts.trustedSessionActor || 'mcp-operator').replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, 56) || 'mcp-operator'}`
      : (args.actor || 'operator');
    if (
      (act === 'compile_institution' || act === 'falsify_institution')
      && opts?.fromMcpProtocol === true
      && opts?.allowOperatorMutations !== true
    ) {
      throw Object.assign(
        new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_evolve.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
        { code: 'OPERATOR_AUTHORITY_REQUIRED' },
      );
    }
    if (act === 'compile_institution') return { institution: v6Core.compileJudgment(db, { ...args, actor: trustedOperator }) };
    if (act === 'list_institutions') return { institutions: v6Core.listInstitutions(db, { status: args.status || null, tier: args.tier || null, limit: args.limit ?? 50 }) };
    if (act === 'falsify_institution') return { institution: v6Core.falsifyInstitution(db, { ...args, actor: trustedOperator }) };
    if (act === 'audit_rule_rot') return v6Core.auditRuleRot(db, { maxFpRate: args.max_fp_rate ?? 0.25, staleDays: args.stale_days ?? 30 });
    if (act === 'list') return { items: listImprovementItems(db, { status: args.status || null, category: args.category || null, limit: args.limit ?? 50 }), summary: getEvolutionSummary(db) };
    if (act === 'record') {
      ensureKernelPacksBooted();
      const rec = callCapabilitySync('self-evolution:record-item', {
        db,
        source: args.source || 'manual',
        category: args.category || 'reliability',
        severity: args.severity || 'medium',
        project: args.project || '*',
        component: args.component || '*',
        title: args.title,
        evidenceSummary: args.evidence_summary || '',
        rootCause: args.root_cause || '',
        proposedFix: args.proposed_fix || '',
      });
      if (rec?.detached) {
        return { ok: false, detached: true, module: 'self-evolution', item: null };
      }
      return { item: rec };
    }
    if (act === 'analyze') return analyzeEvolutionOpportunities(db, { syncBeads: Boolean(args.sync_beads), projectDir: args.project_dir || WORKSPACE_ROOT });
    if (act === 'apply_tuning') return applyEvolutionTuning(db, { days: args.days ?? 30 });
    if (act === 'dispatch_upgrade') return dispatchUpgradeTask(db, { itemId: args.item_id, projectDir: args.project_dir || null, member: args.member || null, approvalId: args.approval_id || null });
    if (act === 'verify_upgrade') return verifyUpgradeTask(db, { itemId: args.item_id, preset: args.preset || 'auto', enqueue: args.enqueue !== false });
    if (act === 'resolve') return { item: resolveImprovementItem(db, { itemId: args.item_id, status: args.status || 'applied', note: args.note || '' }) };
    if (act === 'dogfood') {
      return runDogfoodAudit(db, {
        projectDir: args.project_dir || WORKSPACE_ROOT,
        baseUrl: args.base_url || null,
        spawnEphemeralServer: args.ephemeral === true || !args.base_url,
        recordItems: args.record_items !== false,
        includeArchHealth: Boolean(args.include_arch_health),
        authorFamily: args.author_family || 'gemini',
        reviewerFamily: args.reviewer_family || 'auto',
      });
    }
    throw new Error(`Unsupported collab_evolve action: ${act}`);
  },

  collab_graph(db, args) {
    const act = args.action;
    if (act === 'scan_assets') {
      return scanProjectAssets(db, {
        projectDir: args.project_dir || null,
        project: args.project || null,
        maxFiles: args.max_files ?? 200,
      });
    }
    if (typeof act === 'string' && Object.hasOwn(graphActions, act)) return graphActions[act](db, args);
    if (act === 'list_assets') return listAssets(db, { project: args.project || null, kind: args.kind || null, limit: args.limit ?? 200 });
    if (act === 'arch_health') {
      return analyzeArchitectureHealth(db, {
        projectDir: args.project_dir || null,
        project: args.project || null,
        maxFiles: args.max_files ?? 200,
        persistScan: args.persist_scan !== false,
      });
    }
    throw new Error(`Unsupported collab_graph action: ${act}`);
  },

  collab_evidence(db, args) {
    const act = args.action;
    if (typeof act === 'string' && Object.hasOwn(evidenceActions, act)) return evidenceActions[act](db, args);
    if (act === 'get') return { receipt: getEvidenceReceipt(db, args.receipt_id) };
    if (act === 'quality_audit') {
      if (args.strict !== undefined && typeof args.strict !== 'boolean') throw new Error('strict must be a strict boolean');
      if (args.record_receipt !== undefined && typeof args.record_receipt !== 'boolean') throw new Error('record_receipt must be a strict boolean');
      return auditDeliverableQuality(db, {
        projectDir: args.project_dir || WORKSPACE_ROOT,
        files: args.files ?? null,
        project: args.project || null,
        maxFiles: args.limit ?? 160,
        strict: args.strict === true,
        recordReceipt: args.record_receipt === true,
        includeArchHealth: Boolean(args.include_arch_health),
        actor: args.actor || 'collab-hub',
        taskId: args.task_id || null,
      });
    }
    if (act === 'adversarial_brief') {
      return buildAdversarialReviewBrief({
        projectDir: args.project_dir || WORKSPACE_ROOT,
        summary: args.summary || '',
        files: args.files || [],
        authorFamily: args.author_family || 'gemini',
        reviewerFamily: args.reviewer_family || 'auto',
        strictScope: args.strict_scope || 'local-tool',
      });
    }
    if (act === 'scaffold_design_md') {
      if (args.write !== undefined && typeof args.write !== 'boolean') throw new Error('write must be a strict boolean');
      if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be a strict boolean');
      return scaffoldDesignSystemMd({
        projectDir: args.project_dir || null,
        projectName: args.project || null,
        preset: args.preset || 'precision-obsidian',
        write: args.write === true,
        overwrite: args.overwrite === true,
        outputPath: args.output_path || 'DESIGN.md',
      });
    }
    if (act === 'scaffold_vibe_spec') {
      if (args.write !== undefined && typeof args.write !== 'boolean') throw new Error('write must be a strict boolean');
      if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be a strict boolean');
      return scaffoldVibeSpecMd({
        projectDir: args.project_dir || null,
        projectName: args.project || null,
        goal: args.goal || args.summary || '',
        write: args.write === true,
        overwrite: args.overwrite === true,
        outputPath: args.output_path || 'SPEC.md',
      });
    }
    throw new Error(`Unsupported collab_evidence action: ${act}`);
  },
};
