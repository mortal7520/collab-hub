export function assertFleetNotPaused(db) {
  let pauseRow = null;
  try {
    pauseRow = db.prepare("SELECT value_json FROM v6_governance_state WHERE key = 'global_pause'").get();
  } catch (err) {
    if (/no such table:\s*v6_governance_state/i.test(String(err?.message || ''))) return;
    throw Object.assign(
      new Error(`FLEET_PAUSE_STATE_UNREADABLE: ${err.message}`),
      { code: 'FLEET_PAUSE_STATE_UNREADABLE' },
    );
  }
  if (!pauseRow) return;
  let parsedPause;
  try {
    parsedPause = JSON.parse(String(pauseRow.value_json ?? ''));
  } catch (parseErr) {
    throw Object.assign(
      new Error(`FLEET_PAUSE_STATE_CORRUPT: Invalid JSON in v6_governance_state.global_pause (${parseErr.message})`),
      { code: 'FLEET_PAUSE_STATE_CORRUPT' },
    );
  }
  if (!parsedPause || typeof parsedPause !== 'object' || Array.isArray(parsedPause) || typeof parsedPause.paused !== 'boolean') {
    throw Object.assign(
      new Error('FLEET_PAUSE_STATE_CORRUPT: global_pause must decode to an object with a boolean paused field'),
      { code: 'FLEET_PAUSE_STATE_CORRUPT' },
    );
  }
  if (parsedPause.paused === true) {
    throw Object.assign(
      new Error(`FLEET_PAUSED: ${parsedPause.reason || 'Global Fleet Pause is active'}`),
      { code: 'FLEET_PAUSED' },
    );
  }
}
