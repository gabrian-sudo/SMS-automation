const { withAuth } = require('../lib/auth');
const { getClient, createReviewRequest, logMessage, getFirstContactRecord, markFirstContactSent } = require('../lib/firebase');
const { sendSmsAsClient } = require('../lib/twilio');
const { isOptedOut } = require('../lib/optout');
const { isQuietHours } = require('../lib/quietHours');
const { OPT_IN_DISCLOSURE } = require('../lib/messaging');

const SAFE_ID_RE = /^[\w-]{1,128}$/;
const E164_RE = /^\+[1-9]\d{1,14}$/;

module.exports = withAuth(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { clientId, customerPhone, customerName, jobType, jobId, reviewLink } = req.body ?? {};

    if (!clientId || !SAFE_ID_RE.test(clientId))
      return res.status(400).json({ error: 'Invalid or missing clientId' });
    if (!customerPhone || !E164_RE.test(customerPhone))
      return res.status(400).json({ error: 'customerPhone must be E.164 format' });
    if (!reviewLink || typeof reviewLink !== 'string')
      return res.status(400).json({ error: 'reviewLink is required' });

    const client = await getClient(clientId);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    if (!client.twilioSubaccountSid || !client.twilioAuthToken || !client.twilioFromNumber)
      return res.status(400).json({ error: 'Client Twilio credentials not configured' });

    // ── Compliance checks ─────────────────────────────────────────────────
    if (await isOptedOut(clientId, customerPhone))
      return res.status(200).json({ sent: false, reason: 'opted_out' });

    const tz = client.timezone ?? 'America/New_York';
    if (isQuietHours(tz))
      return res.status(200).json({ sent: false, reason: 'quiet_hours' });

    // ── Deduplication: one active request per (clientId, phone, jobId) ───
    // Review requests use clientId+phone+jobId as the natural dedupe key.
    // No extra index needed — the create step will be the last write.
    const dedupeKey = jobId ? `${clientId}_${customerPhone}_${jobId}` : null;
    if (dedupeKey) {
      const { db } = require('../lib/firebase');
      const existing = await db.collection('clients').doc(clientId)
        .collection('reviewRequests')
        .where('dedupeKey', '==', dedupeKey)
        .limit(1)
        .get();
      if (!existing.empty)
        return res.status(200).json({ sent: false, reason: 'already_sent', requestId: existing.docs[0].id });
    }

    // ── Build message ──────────────────────────────────────────────────────
    // Review requests go directly to the review platform (no sentiment gate —
    // gating violates Google ToS and is an FTC risk).
    const consent = await getFirstContactRecord(clientId, customerPhone);
    const includeDisclosure = !consent?.optInDisclosureSentAt;
    const businessName = client.businessName ?? 'us';
    const name = customerName ? `, ${customerName}` : '';
    let body = `Hi${name}! Thanks for choosing ${businessName}. We'd love your feedback — please leave us a review: ${reviewLink}`;
    if (includeDisclosure) body += OPT_IN_DISCLOSURE;

    // ── Send ──────────────────────────────────────────────────────────────
    const { sid } = await sendSmsAsClient({
      client,
      from: client.twilioFromNumber,
      to: customerPhone,
      body,
      type: 'review_request',
    });

    if (includeDisclosure) await markFirstContactSent(clientId, customerPhone);

    // ── Log ───────────────────────────────────────────────────────────────
    const requestId = await createReviewRequest(clientId, {
      customerPhone,
      customerName: customerName ?? null,
      jobType: jobType ?? null,
      jobId: jobId ?? null,
      reviewLink,
      messageSid: sid,
      dedupeKey: dedupeKey ?? null,
      sent: true,
      sentAt: new Date().toISOString(),
      clicked: false,
      nudgeSentAt: null,
    });

    await logMessage(clientId, sid, {
      direction: 'outbound',
      from: client.twilioFromNumber,
      to: customerPhone,
      body,
      type: 'review_request',
      reviewRequestId: requestId,
      status: 'queued',
    });

    return res.status(200).json({ sent: true, messageSid: sid, requestId });
  } catch (err) {
    console.error('[/api/review-request]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});
