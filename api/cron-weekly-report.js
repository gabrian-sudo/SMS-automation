/**
 * Vercel Cron — sends a weekly summary email to each client (contractor).
 *
 * Email delivery: writes to Firestore's `mail` collection, which is processed
 * by the Firebase Trigger Email extension. Install the extension and configure
 * your SMTP provider in the Firebase console before enabling this cron.
 * See: https://firebase.google.com/products/extensions/firebase-firestore-send-email
 *
 * Auth: same CRON_SECRET / Bearer-token pattern as other cron handlers.
 */

const { setSecurityHeaders, timingSafeEqual } = require('../lib/auth');
const { getAllClients, db } = require('../lib/firebase');
const admin = require('firebase-admin');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function getWeeklyStats(clientId, since) {
  const [callsSnap, messagesSnap, reviewsSnap, optoutsSnap] = await Promise.all([
    db.collection('clients').doc(clientId).collection('calls')
      .where('createdAt', '>=', since).get(),
    db.collection('clients').doc(clientId).collection('messages')
      .where('createdAt', '>=', since).get(),
    db.collection('clients').doc(clientId).collection('reviewRequests')
      .where('createdAt', '>=', since).get(),
    db.collection('clients').doc(clientId).collection('optouts')
      .where('optedOutAt', '>=', since).get(),
  ]);

  const calls = callsSnap.docs.map((d) => d.data());
  const messages = messagesSnap.docs.map((d) => d.data());
  const reviews = reviewsSnap.docs.map((d) => d.data());

  return {
    totalCalls: calls.length,
    missedCalls: calls.filter((c) => c.missed).length,
    answeredCalls: calls.filter((c) => !c.missed).length,
    textBacksSent: calls.filter((c) => c.textBackSent).length,
    outboundMessages: messages.filter((m) => m.direction === 'outbound').length,
    inboundMessages: messages.filter((m) => m.direction === 'inbound').length,
    deliveredMessages: messages.filter((m) => m.status === 'delivered').length,
    failedMessages: messages.filter((m) => m.status === 'failed' || m.status === 'undelivered').length,
    reviewRequestsSent: reviews.filter((r) => r.sent).length,
    reviewsDelivered: reviews.filter((r) => r.deliveredAt).length,
    reviewsClicked: reviews.filter((r) => r.clicked).length,
    newOptOuts: optoutsSnap.size,
  };
}

function buildReportHtml(client, stats, weekStart) {
  const fmt = (d) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const weekEnd = new Date(weekStart.getTime() + SEVEN_DAYS_MS);
  const missedRate = stats.totalCalls > 0
    ? `${Math.round((stats.missedCalls / stats.totalCalls) * 100)}%` : 'N/A';

  return `
<html><body style="font-family:sans-serif;max-width:600px;margin:auto;padding:24px">
<h2 style="color:#1a1a2e">Weekly Summary — ${client.businessName ?? client.id}</h2>
<p style="color:#666">${fmt(weekStart)} – ${fmt(weekEnd)}</p>

<h3>📞 Calls</h3>
<table style="width:100%;border-collapse:collapse">
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Total inbound calls</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><b>${stats.totalCalls}</b></td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Answered</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.answeredCalls}</td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Missed</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.missedCalls} (${missedRate})</td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Text-backs sent</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.textBacksSent}</td></tr>
</table>

<h3>💬 Messages</h3>
<table style="width:100%;border-collapse:collapse">
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Outbound sent</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><b>${stats.outboundMessages}</b></td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Delivered</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.deliveredMessages}</td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Failed / Undelivered</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.failedMessages}</td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Inbound replies received</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.inboundMessages}</td></tr>
</table>

<h3>⭐ Reviews</h3>
<table style="width:100%;border-collapse:collapse">
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Requests sent</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right"><b>${stats.reviewRequestsSent}</b></td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Delivered</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.reviewsDelivered}</td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">Link clicked</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.reviewsClicked}</td></tr>
  <tr><td style="padding:8px;border-bottom:1px solid #eee">New opt-outs</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right">${stats.newOptOuts}</td></tr>
</table>

<hr style="margin-top:32px;border:none;border-top:1px solid #eee">
<p style="color:#999;font-size:12px">Blackbear Creative · Automated weekly report · Reply to this email to reach support.</p>
</body></html>`.trim();
}

module.exports = async (req, res) => {
  setSecurityHeaders(res);

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const authHeader = req.headers['authorization'] ?? '';
  const expected = `Bearer ${process.env.CRON_SECRET ?? ''}`;
  if (!process.env.CRON_SECRET || !timingSafeEqual(authHeader, expected))
    return res.status(401).json({ error: 'Unauthorized' });

  const summary = { clients: 0, emailsQueued: 0, skipped: 0, errors: 0 };
  const weekStart = new Date(Date.now() - SEVEN_DAYS_MS);

  try {
    const clients = await getAllClients();

    for (const client of clients) {
      summary.clients += 1;

      if (!client.reportEmail) {
        summary.skipped += 1;
        continue;
      }

      try {
        const stats = await getWeeklyStats(client.id, weekStart);
        const html = buildReportHtml(client, stats, weekStart);
        const subject = `Weekly Summary — ${client.businessName ?? client.id} (${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})`;

        // Firebase Trigger Email extension reads from the `mail` collection.
        // Install and configure it in Firebase console with your SMTP provider.
        await db.collection('mail').add({
          to: client.reportEmail,
          message: { subject, html },
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        summary.emailsQueued += 1;
      } catch (err) {
        console.error(`[cron-weekly-report] failed for client ${client.id}:`, err);
        summary.errors += 1;
      }
    }

    return res.status(200).json(summary);
  } catch (err) {
    console.error('[/api/cron-weekly-report]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

