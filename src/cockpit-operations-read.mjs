import { WORKSPACE_ROOT } from './config.mjs';
import { listArtifacts } from './artifacts.mjs';
import { evaluateBudget } from './budget.mjs';
import { listConsensusRounds } from './consensus.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { listTriggers } from './triggers.mjs';
import { listWebhooks } from './webhooks.mjs';
import { listCollabRooms } from './workspace-room.mjs';

export function readCockpitOperations(db, projectDir) {
  const rooms = listCollabRooms(db, { skipExpire: true });
  const artifacts = listArtifacts(db, { limit: 20 });
  const budget_summary = evaluateBudget(db, { projectDir: projectDir || WORKSPACE_ROOT });
  const triggers = listTriggers(db);
  const consensus = listConsensusRounds(db, { limit: 12 });
  const webhooks = listWebhooks(db);
  const live_usage = getLiveAgentUsage(db, { includeLocalScan: true });
  return { rooms, artifacts, budget_summary, triggers, consensus, webhooks, live_usage };
}
