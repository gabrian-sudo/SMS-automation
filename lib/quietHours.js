// TCPA-mandated quiet window: no outbound SMS/calls before 8 AM or after 9 PM
// in the recipient's local time. Apply the client's configured timezone when
// the recipient's own timezone is unknown (typical for residential contractors).
const QUIET_START_HOUR = 21; // 9 PM
const QUIET_END_HOUR = 8;    // 8 AM

function getCurrentHour(timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    hour12: false,
  }).formatToParts(new Date());
  const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '0';
  return parseInt(hourStr, 10);
}

/**
 * Returns true if the current time in `timezone` falls outside the allowed
 * send window (before 8 AM or at/after 9 PM). Defaults to America/New_York
 * when no timezone is provided.
 */
function isQuietHours(timezone = 'America/New_York') {
  const hour = getCurrentHour(timezone);
  return hour < QUIET_END_HOUR || hour >= QUIET_START_HOUR;
}

module.exports = { isQuietHours };
