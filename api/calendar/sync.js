const { withAuth } = require('../../lib/auth');
const { getClient, upsertJobByCalendarEventId } = require('../../lib/firebase');
const { listEvents, resolveJobStatus } = require('../../lib/googleCalendar');

// Firestore document IDs we generate: alphanumeric + hyphens/underscores, max 128 chars
const SAFE_ID_RE = /^[\w-]{1,128}$/;

function isValidIsoDate(str) {
  if (typeof str !== 'string' || str.length > 64) return false;
  const d = new Date(str);
  return !isNaN(d.getTime());
}

module.exports = withAuth(async (req, res) => {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const clientId = req.query.clientId ?? req.body?.clientId;
    const since = req.query.since ?? req.body?.since;
    const until = req.query.until ?? req.body?.until;

    if (!clientId) {
      return res.status(400).json({ error: 'clientId is required' });
    }
    if (!SAFE_ID_RE.test(clientId)) {
      return res.status(400).json({ error: 'Invalid clientId format' });
    }
    if (since !== undefined && !isValidIsoDate(since)) {
      return res.status(400).json({ error: 'Invalid since: must be an ISO 8601 date string' });
    }
    if (until !== undefined && !isValidIsoDate(until)) {
      return res.status(400).json({ error: 'Invalid until: must be an ISO 8601 date string' });
    }
    if (since && until && new Date(since) > new Date(until)) {
      return res.status(400).json({ error: 'since must be before until' });
    }

    const client = await getClient(clientId);
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }
    if (!client.googleCalendarId) {
      return res.status(400).json({ error: 'Client has no googleCalendarId configured' });
    }

    const timeMin = since ? new Date(since) : undefined;
    const timeMax = until ? new Date(until) : undefined;

    const events = await listEvents(client.googleCalendarId, timeMin, timeMax);

    const results = await Promise.all(
      events.map(async (event) => {
        const status = resolveJobStatus(event);
        const endTime = event.end?.dateTime ?? event.end?.date;

        const jobData = {
          clientId,
          trade: client.trade,
          status,
          // Map Calendar event title → jobType; callers can refine this mapping
          jobType: event.summary ?? 'Unknown',
          scheduledAt: event.start?.dateTime ?? event.start?.date ?? null,
          completedAt: status === 'completed' && endTime ? new Date(endTime) : null,
        };

        const upserted = await upsertJobByCalendarEventId(event.id, jobData);
        return { googleCalendarEventId: event.id, jobId: upserted.id, status };
      })
    );

    return res.status(200).json({ synced: results.length, results });
  } catch (err) {
    console.error('[/api/calendar/sync]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});
