/**
 * Shared two-step confirmation gate for destructive cockpit actions.
 *
 * The MCP App Cockpit Cancel button and the TUI `x` cancel (plain + forced retry)
 * and `Shift+H` self-heal all answer the same two questions, so they share one pair
 * of numbers here:
 *   - CONFIRM_MIN_AGE_MS : a second press is ignored until this much time passed, so
 *                          key repeat, paste or a fast double click can never fire;
 *   - CONFIRM_WINDOW_MS  : the arm stays valid for this long; after that the operator
 *                          has to confirm again.
 *
 * A verdict always compares the supplied wall clock with the arm's own timestamps.
 * It never trusts the arming timer: a slept laptop, a throttled background tab or a
 * suspended JS timer must not turn an overdue arm into a confirmation.
 *
 * This file is also inlined verbatim into the CSP-locked Cockpit document (see
 * `buildConfirmArmInlineScript` in mcp-app-ui.mjs), so it must stay a flat module
 * with only `export const` / `export function` declarations.
 */

export const CONFIRM_MIN_AGE_MS = 400;
export const CONFIRM_WINDOW_MS = 4000;

/**
 * Arm a confirmation window for `key` (a task id, or a constant action name).
 *
 * @param {string} key
 * @param {number} now epoch milliseconds
 * @returns {{key: string, armedAt: number, expiresAt: number}}
 */
export function armConfirm(key, now) {
  return { key: String(key), armedAt: now, expiresAt: now + CONFIRM_WINDOW_MS };
}

/**
 * Decide what a second press may do right now.
 *
 * - `idle`    nothing armed yet
 * - `other`   armed for a different task: the previous task can never be confirmed
 * - `expired` the window is over (measured on `now`, not on the timer): arm again
 * - `early`   inside the 400 ms dwell: ignore the press, keep the arm
 * - `ready`   between 400 ms and 4000 ms: confirm
 *
 * @param {{key: string, armedAt: number, expiresAt: number}|null|undefined} arm
 * @param {string} key
 * @param {number} now epoch milliseconds
 * @returns {'idle'|'other'|'expired'|'early'|'ready'}
 */
export function confirmVerdict(arm, key, now) {
  if (!arm) return 'idle';
  if (String(arm.key) !== String(key)) return 'other';
  if (now >= arm.expiresAt) return 'expired';
  if (now - arm.armedAt < CONFIRM_MIN_AGE_MS) return 'early';
  return 'ready';
}
