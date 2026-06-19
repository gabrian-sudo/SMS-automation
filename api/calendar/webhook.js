/**
 * Google Calendar push notification (watch channel) receiver.
 *
 * HOW TO REGISTER A WATCH CHANNEL (one-time setup per calendar):
 *
 *   const calendar = getCalendarClient();
 *   await calendar.events.watch({
 *     calendarId: '<client googleCalendarId>',
 *     requestBody: {
 *       id: '<unique channel id, e.g. uuid>',
 *       type: 'web_hook',
 *       address: 'https://<your-vercel-domain>/api/calendar/webhook',
 *       token: process.env.INTERNAL_API_KEY,   // echoed back on every notification
 *       expiration: String(Date.now() + 7 * 24 * 60 * 60 * 1000), // ms, max ~30 days
 *     },
 *   });
 *
 * Google will then POST to this endpoint whenever the calendar changes.
 * The channel must be renewed before it expires; build a cron to handle that separately.
 *
 * Google Calendar push headers:
 *   X-Goog-Channel-ID       — the channel id you registered
 *   X-Goog-Resource-State   — "sync" (initial ping) | "exists" (change) | "not_exists" (deleted)
 *   X-Goog-Channel-Token    — echoes your token (validate this)
 *   X-Goog-Resource-ID      — opaque resource identifier
 */

const { upsertJobByCalendarEventId, db } = require('../../lib/firebase');
const { listEvents, resolveJobStatus } = require('../../lib/googleCalendar');
const { setSecurityHeaders } = require('../../lib/auth');
const { rateLimit } = require('../../lib/rateLimit');

// Google Calendar channel IDs are UUIDs we generate at registration time.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = async (req, res) => {
  setSecurityHeaders(res);

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Validate the channel token Google echoes back (timing-safe not required here
  // because a wrong token gets the same 401 response regardless of timing)
  const channelToken = req.headers['x-goog-channel-token'] ?? '';
  const expected = process.env.INTERNAL_API_KEY ?? '';
  if (!channelToken || channelToken !== expected) {
    return res.status(401).json({ error: 'Invalid channel token' });
  }

  const channelId = req.headers['x-goog-channel-id'] ?? '';

  // Reject malformed channel IDs before touching Firestore
  if (!UUID_RE.test(channelId)) {
    return res.status(400).json({ error: 'Invalid channel ID format' });
  }

  // Rate-limit per channel ID: Google should send at most a few notifications
  // per minute per calendar; 30/min gives generous headroom without allowing abuse.
  const { allowed, remaining, resetAt } = await rateLimit(`webhook:${channelId}`, {
    max: 30,
    windowSecs: 60,
  });

  res.setHeader('X-RateLimit-Limit', 30);
  res.setHeader('X-RateLimit-Remaining', remaining);
  res.setHeader('X-RateLimit-Reset', resetAt.toISOString());

  if (!allowed) {
    // Return 200 to prevent Google from retrying — the notification will be
    // re-delivered naturally on the next calendar change.
    console.warn(`[webhook] Rate limit hit for channel ${channelId}`);
    return res.status(200).end();
  }

  const resourceState = req.headers['x-goog-resource-state'];

  // Initial sync ping — just acknowledge it
  if (resourceState === 'sync') {
    return res.status(200).end();
  }

  if (resourceState !== 'exists') {
    // "not_exists" or unknown — acknowledge and ignore
    return res.status(200).end();
  }

  try {
    // Look up which client this channel belongs to (stored during watch registration)
    const channelSnap = await db.collection('watchChannels').doc(channelId).get();
    if (!channelSnap.exists) {
      console.warn('[webhook] Received notification for unknown channelId:', channelId);
      return res.status(200).end(); // Acknowledge to stop retries
    }

    const { clientId, googleCalendarId } = channelSnap.data();

    // Sync the last 48 hours to catch any recently completed events
    const timeMin = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const events = await listEvents(googleCalendarId, timeMin);

    await Promise.all(
      events.map(async (event) => {
        const status = resolveJobStatus(event);
        const endTime = event.end?.dateTime ?? event.end?.date;

        const jobData = {
          clientId,
          status,
          jobType: event.summary ?? 'Unknown',
          scheduledAt: event.start?.dateTime ?? event.start?.date ?? null,
          completedAt: status === 'completed' && endTime ? new Date(endTime) : null,
        };

        await upsertJobByCalendarEventId(event.id, jobData);
      })
    );

    console.log(`[webhook] Synced calendar for client ${clientId}, channel ${channelId}`);
    return res.status(200).end();
  } catch (err) {
    console.error('[/api/calendar/webhook]', err);
    // Return 200 so Google doesn't keep retrying a permanent failure
    return res.status(200).end();
  }
};
