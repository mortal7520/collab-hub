import { expireStaleApprovals } from './approval-gates.mjs';
import { pruneExpiredArtifacts } from './artifacts.mjs';
import { syncAllOpenConsensusRounds } from './consensus.mjs';
import { createHotBackup } from './doctor.mjs';
import { expireStaleIntentLeases } from './dual-graph.mjs';
import { validateMergeQueue } from './merge-queue.mjs';
import { applySelfHeal, diagnoseSystem } from './self-improve.mjs';
import { buildSkillsRulesSnapshot } from './skills-hub.mjs';
import { reconcileStaleClaimsInAllRooms } from './workspace-room.mjs';

export const maintenanceActions = {
  self_check(db, { worktreeDir }) {
    const res = diagnoseSystem(db, { worktreeDir });
    const summary = `Health ${res.health_score}/100 (${res.findings.length} findings)`;
    const detail = { health_score: res.health_score, findings: res.findings.length };
    return { summary, detail };
  },
  self_heal_preview(db, { worktreeDir }) {
    const res = applySelfHeal(db, { apply: false, worktreeDir });
    const summary = res.summary;
    const detail = { before_score: res.before_score, actions: res.actions_taken.length };
    return { summary, detail };
  },
  hot_backup(db, { deps }) {
    const res = createHotBackup(db, deps.backupDir ? { backupDir: deps.backupDir } : {});
    const summary = `Backup OK (${res.size_bytes} bytes)`;
    const detail = { backup_path: res.backup_path, size_bytes: res.size_bytes };
    return { summary, detail };
  },
  skills_drift_check(db, { workspaceRoot }) {
    const snap = buildSkillsRulesSnapshot({ projectDir: workspaceRoot, workspaceRoot });
    const summary = `${snap.summary.skills_total} skills | ${snap.summary.skill_drift_count} skill drift | ${snap.summary.rules_drifted} rule drift`;
    const detail = snap.summary;
    return { summary, detail };
  },
  prune_artifacts(db) {
    const res = pruneExpiredArtifacts(db);
    const summary = `Pruned ${res.pruned} expired artifact(s)`;
    const detail = res;
    return { summary, detail };
  },
  reconcile_stale_claims(db) {
    const res = reconcileStaleClaimsInAllRooms(db);
    const summary = `Expired ${res.expired} stale room claim(s) across ${res.rooms_updated} room(s)`;
    const detail = res;
    return { summary, detail };
  },
  validate_merge_queue(db) {
    const res = validateMergeQueue(db);
    const ready = res.results.filter((r) => r.status === 'ready').length;
    const conflict = res.results.filter((r) => r.status === 'conflict').length;
    const summary = `Validated ${res.results.length} queued worktree(s): ${ready} ready, ${conflict} conflict`;
    const detail = { total: res.results.length, ready, conflict };
    return { summary, detail };
  },
  sync_open_consensus(db) {
    const res = syncAllOpenConsensusRounds(db);
    const summary = `Checked ${res.checked} open consensus round(s), ingested ${res.ingested_votes} vote(s)`;
    const detail = res;
    return { summary, detail };
  },
  expire_stale_approvals(db, { now }) {
    const expApr = expireStaleApprovals(db, now);
    const expInt = expireStaleIntentLeases(db, now);
    const summary = `Expired ${expApr.expired_count} approval(s) and ${expInt.expired_count} stale intent lease(s)`;
    const detail = { approvals_expired: expApr.expired_count, intent_leases_expired: expInt.expired_count };
    return { summary, detail };
  },
};
