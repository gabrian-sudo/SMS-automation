const { resolveTenant, sendSmsAsClient, emptyTwiml } = require('../lib/twilio');
const { validateWebhook } = require('../lib/validate');
const { updateCall, logMessage } = require('../lib/firebase');
const { isOptedOut } = require('../lib/optout');
const { isQuietHours } = require('../lib/quietHours');
const { buildMessageBody } = require('../lib/messaging');

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'text/xml');

  if (req.method !== 'POST') return res.status(405).send(emptyTwiml());

  const to = req.body?.To;
  const { client, clientId, error } = await resolveTenant(to);

  if (error) {
    console.warn('[dial-status] Tenant resolution failed:', error);
    return res.status(200).send(emptyTwiml());
  }

  if (!validateWebhook(req, client.twilioAuthToken)) {
    console.warn('[dial-status] Invalid Twilio signature for', to);
    return res.status(403).send(emptyTwiml());
  }

  const callSid = req.body.CallSid;
  const dialStatus = req.body.DialCallStatus; // completed | busy | no-answer | canceled | failed
  const from = req.body.From; // original caller — the customer
  const missed = dialStatus !== 'completed';

  await updateCall(clientId, callSid, {
    dialStatus,
    missed,
    completedAt: new Date().toISOString(),
  }).catch((err) => console.error('[dial-status] updateCall failed:', err));

  if (!missed) {
    return res.status(200).send(emptyTwiml());
  }

  // ── Missed call: attempt text-back ───────────────────────────────────────

  // Guard: don't double-send if Twilio retried this webhook
  const { db } = require('../lib/firebase');
  const callSnap = await db.collection('clients').doc(clientId)
    .collection('calls').doc(callSid).get().catch(() => null);
  if (callSnap?.data()?.textBackSent) {
    return res.status(200).send(emptyTwiml());
  }

  // Mark textBackSent before sending to prevent race on concurrent retries
  await updateCall(clientId, callSid, { textBackSent: true }).catch(() => {});

  try {
    if (await isOptedOut(clientId, from)) {
      console.log('[dial-status] Caller opted out — no text-back:', from);
      await updateCall(clientId, callSid, { textBackSent: false, textBackSkippedReason: 'opted_out' });
      return res.status(200).send(emptyTwiml());
    }

    const tz = client.timezone ?? 'America/New_York';
    if (isQuietHours(tz)) {
      console.log('[dial-status] Quiet hours — no text-back for:', from);
      await updateCall(clientId, callSid, { textBackSent: false, textBackSkippedReason: 'quiet_hours' });
      return res.status(200).send(emptyTwiml());
    }

    const messageBody = client.textbackMessage ??
      `Hi! You recently missed a call with ${client.businessName ?? 'us'}. We'll call you back shortly. Reply STOP to opt out.`;

    const { sid } = await sendSmsAsClient({
      client,
      from: to,
      to: from,
      body: messageBody,
      type: 'text_back',
    });

    await logMessage(clientId, sid, {
      direction: 'outbound',
      from: to,
      to: from,
      body: messageBody,
      type: 'text_back',
      callSid,
      status: 'queued',
    });

    await updateCall(clientId, callSid, { textBackMessageSid: sid });
  } catch (err) {
    console.error('[dial-status] text-back failed:', err);
    await updateCall(clientId, callSid, { textBackSent: false, textBackError: err.message }).catch(() => {});
  }

  return res.status(200).send(emptyTwiml());
};
