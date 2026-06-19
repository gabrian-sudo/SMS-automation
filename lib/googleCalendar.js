const { google } = require('googleapis');

function getCalendarClient() {
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
  });

  return google.calendar({ version: 'v3', auth });
}

/**
 * Fetch events from a calendar within a time window.
 * @param {string} calendarId - The Google Calendar ID to query.
 * @param {Date} timeMin - Start of the window (defaults to 24 hours ago).
 * @param {Date} timeMax - End of the window (defaults to now).
 * @returns {Promise<import('googleapis').calendar_v3.Schema$Event[]>}
 */
async function listEvents(calendarId, timeMin, timeMax) {
  const calendar = getCalendarClient();

  const now = new Date();
  const params = {
    calendarId,
    timeMin: (timeMin ?? new Date(now.getTime() - 24 * 60 * 60 * 1000)).toISOString(),
    timeMax: (timeMax ?? now).toISOString(),
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 250,
  };

  const res = await calendar.events.list(params);
  return res.data.items ?? [];
}

/**
 * Map a Google Calendar event status + end time to a job status.
 * Returns "cancelled" | "completed" | "scheduled".
 */
function resolveJobStatus(event) {
  if (event.status === 'cancelled') return 'cancelled';
  const end = event.end?.dateTime ?? event.end?.date;
  if (end && new Date(end) < new Date()) return 'completed';
  return 'scheduled';
}

module.exports = { getCalendarClient, listEvents, resolveJobStatus };
