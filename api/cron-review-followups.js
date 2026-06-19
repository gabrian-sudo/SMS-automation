/**
 * Vercel Cron — daily nudge for review requests that were delivered but not
 * clicked after a configurable delay (default 3 days).
 *
 * Auth: same CRON_SECRET / Bearer-token pattern as other cron handlers.
 */

const { setSecurityHeaders, timingSafeEqual } = require('../lib/auth');
const { getAllClients, getPendingNudges, updateReviewRequest, logMessage, getFirstContactRecord, markFirstContactSent } = require('../lib/firebase');
const { sendSmsAsClient } = require('../lib/twilio');
const { isOptedOut } = require('../lib/optout');
const { isQuietHours } = require('../lib/quietHours');
const { OPT_IN_DISCLOSURE } = require('../lib/messaging');

module.exports = async (req, res) => {
  setSecurityHeaders(res);

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const authHeader = req.headers['authorization'] ?? '';
  const expected = `Bearer ${process.env.CRON_SECRET ?? ''}`;
  if (!process.env.CRON_SECRET || !timingSafeEqual(authHeader, expected))
    return res.status(401).json({ error: 'Unauthorized' });

  const summary = { clients: 0, nudgesSent: 0, skipped: 0, errors: 0 };

  try {
    const clients = await getAllClients();

    for (const client of clients) {
      summary.clients += 1;

      if (!client.twilioSubaccountSid || !client.twilioAuthToken || !client.twilioFromNumber) continue;

      let pendingNudges;
      try {
        pendingNudges = await getPendingNudges(client.id);
      } catch (err) {
        console.error(`[cron-review-followups] getPendingNudges failed for ${client.id}:`, err);
        summary.errors += 1;
        continue;
      }

      for (const request of pendingNudges) {
        try {
          if (await isOptedOut(client.id, request.customerPhone)) {
            summary.skipped += 1;
            continue;
          }

          const tz = client.timezone ?? 'America/New_York';
          if (isQuietHours(tz)) {
            summary.skipped += 1;
            continue;
          }

          const consent = await getFirstContactRecord(client.id, request.customerPhone);
          const includeDisclosure = !consent?.optInDisclosureSentAt;
          const name = request.customerName ? `, ${request.customerName}` : '';
          let body = `Hi${name}! Just a friendly reminder from ${client.businessName ?? 'us'} — we'd really appreciate your review: ${request.reviewLink}`;
          if (includeDisclosure) body += OPT_IN_DISCLOSURE;

          const { sid } = await sendSmsAsClient({
            client,
            from: client.twilioFromNumber,
            to: request.customerPhone,
            body,
            type: 'review_nudge',
          });

          if (includeDisclosure) await markFirstContactSent(client.id, request.customerPhone);

          await updateReviewRequest(client.id, request.id, {
            nudgeSentAt: new Date().toISOString(),
            nudgeMessageSid: sid,
          });

          await logMessage(client.id, sid, {
            direction: 'outbound',
            from: client.twilioFromNumber,
            to: request.customerPhone,
            body,
            type: 'review_nudge',
            reviewRequestId: request.id,
            status: 'queued',
          });

          summary.nudgesSent += 1;
        } catch (err) {
          console.error(`[cron-review-followups] nudge failed for request ${request.id}:`, err);
          summary.errors += 1;
        }
      }
    }

    return res.status(200).json(summary);
  } catch (err) {
    console.error('[/api/cron-review-followups]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
