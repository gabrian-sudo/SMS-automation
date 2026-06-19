const { resolveTenant, messageTwiml, emptyTwiml, escapeXml } = require('../lib/twilio');
const { validateWebhook } = require('../lib/validate');
const { logMessage } = require('../lib/firebase');
const { isOptedOut, recordOptOut, recordOptIn, isStopKeyword, isHelpKeyword, isStartKeyword } = require('../lib/optout');

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'text/xml');

  if (req.method !== 'POST') return res.status(405).send(emptyTwiml());

  const to = req.body?.To;
  const { client, clientId, error } = await resolveTenant(to);

  if (error) {
    console.warn('[sms-inbound] Tenant resolution failed:', error);
    return res.status(200).send(emptyTwiml());
  }

  if (!validateWebhook(req, client.twilioAuthToken)) {
    console.warn('[sms-inbound] Invalid Twilio signature for', to);
    return res.status(403).send(emptyTwiml());
  }

  const from = req.body.From;
  const body = (req.body.Body ?? '').trim();
  const messageSid = req.body.MessageSid;
  const word = body.toLowerCase();

  // Log every inbound message regardless of keyword (idempotent by SID)
  await logMessage(clientId, messageSid, {
    direction: 'inbound',
    from,
    to,
    body,
    type: 'inbound',
    status: 'received',
  }).catch((err) => console.error('[sms-inbound] logMessage failed:', err));

  // ── STOP / opt-out ────────────────────────────────────────────────────────
  if (isStopKeyword(word)) {
    await recordOptOut(clientId, from, { messageSid });
    const reply = `You've been unsubscribed from ${client.businessName ?? 'our'} messages. No further messages will be sent. Reply START to re-subscribe.`;
    return res.status(200).send(messageTwiml(reply));
  }

  // ── START / opt-in ────────────────────────────────────────────────────────
  if (isStartKeyword(word)) {
    await recordOptIn(clientId, from);
    const reply = `You've been re-subscribed to messages from ${client.businessName ?? 'us'}. Reply STOP to opt out again.`;
    return res.status(200).send(messageTwiml(reply));
  }

  // ── HELP ──────────────────────────────────────────────────────────────────
  if (isHelpKeyword(word)) {
    const phone = client.contactPhone ?? client.forwardTo ?? '';
    const reply = `${client.businessName ?? 'Help'}: For assistance, call ${phone}. Reply STOP to opt out of messages.`;
    return res.status(200).send(messageTwiml(reply));
  }

  // ── All other messages: log and acknowledge without auto-reply ───────────
  // (Future: forward to business dashboard / SMS inbox)
  return res.status(200).send(emptyTwiml());
};
