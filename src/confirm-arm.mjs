/** 400 ms dwell / 4 s window for destructive cockpit actions, shared by the MCP App
 * Cockpit (inlined with toString()) and the TUI. Expiry uses the supplied clock, so a
 * throttled or slept timer can never confirm a stale arm. */
export const CONFIRM_MIN_AGE_MS = 400;
export const CONFIRM_WINDOW_MS = 4000;
export const armConfirm = (key, now, windowMs = CONFIRM_WINDOW_MS) => ({ key: String(key), armedAt: now, expiresAt: now + windowMs });
/** idle | other | expired | early | ready */
export const confirmVerdict = (arm, key, now) => {
  if (!arm) return 'idle';
  if (String(arm.key) !== String(key)) return 'other';
  if (now >= arm.expiresAt) return 'expired';
  return now - arm.armedAt < CONFIRM_MIN_AGE_MS ? 'early' : 'ready';
};
