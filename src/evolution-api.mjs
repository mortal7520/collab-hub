import { fileURLToPath } from 'node:url';
import { loadBridgeModule } from './kernel/bridge-loader.mjs';
export { listImprovementItems, getSkillCalibrationMap, getEvolutionSummary } from './evolution-read-model.mjs';

const entrypoint = fileURLToPath(new URL('./self-evolution.mjs', import.meta.url));
// Keep optional operations lazy while preserving the public synchronous and asynchronous APIs.
const operations = () => loadBridgeModule('self-evolution', entrypoint);
export function recordImprovementItem(db, ...args) { return operations().recordImprovementItem(db, ...args); }
export function resolveImprovementItem(db, ...args) { return operations().resolveImprovementItem(db, ...args); }
export function computeAndSaveSkillCalibration(db, ...args) { return operations().computeAndSaveSkillCalibration(db, ...args); }
export async function analyzeEvolutionOpportunities(db, ...args) { return operations().analyzeEvolutionOpportunities(db, ...args); }
export function applyEvolutionTuning(db, ...args) { return operations().applyEvolutionTuning(db, ...args); }
export async function dispatchUpgradeTask(db, ...args) { return operations().dispatchUpgradeTask(db, ...args); }
export async function verifyUpgradeTask(db, ...args) { return operations().verifyUpgradeTask(db, ...args); }
export function markUpgradesAppliedForWorktree(db, taskId, ...args) { return operations().markUpgradesAppliedForWorktree(db, taskId, ...args); }
