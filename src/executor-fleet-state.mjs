import { isPlainObject, makeError } from './kernel/util.mjs';

export function assertFleetNotPaused(db) {
  let row = null;
  try {
    row = db.prepare("SELECT value_json FROM v6_governance_state WHERE key = 'global_pause'").get();
  } catch (err) {
    if (/no such table:\s*v6_governance_state/i.test(String(err?.message || ''))) return;
    throw makeError('FLEET_PAUSE_STATE_UNREADABLE', `FLEET_PAUSE_STATE_UNREADABLE: ${err.message}`);
  }
  if (!row) return;
  let parsed;
  try {
    parsed = JSON.parse(String(row.value_json ?? ''));
  } catch (err) {
    throw makeError('FLEET_PAUSE_STATE_CORRUPT', `FLEET_PAUSE_STATE_CORRUPT: Invalid JSON in v6_governance_state.global_pause (${err.message})`);
  }
  if (!isPlainObject(parsed) || typeof parsed.paused !== 'boolean') {
    throw makeError('FLEET_PAUSE_STATE_CORRUPT', 'FLEET_PAUSE_STATE_CORRUPT: global_pause must decode to an object with a boolean paused field');
  }
  if (parsed.paused === true) {
    throw makeError('FLEET_PAUSED', `FLEET_PAUSED: ${parsed.reason || 'Global Fleet Pause is active'}`);
  }
}
