const { resolveTenant, dialTwiml, emptyTwiml } = require('../lib/twilio');
const { validateWebhook } = require('../lib/validate');
const { logCall } = require('../lib/firebase');

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'text/xml');

  if (req.method !== 'POST') return res.status(405).send(emptyTwiml());

  const to = req.body?.To;
  const { client, clientId, error } = await resolveTenant(to);

  if (error) {
    console.warn('[voice] Tenant resolution failed:', error);
    return res.status(200).send('<Response><Say>This number is not in service.</Say></Response>');
  }

  if (!validateWebhook(req, client.twilioAuthToken)) {
    console.warn('[voice] Invalid Twilio signature for', to);
    return res.status(403).send(emptyTwiml());
  }

  const callSid = req.body.CallSid;
  const from = req.body.From;

  // Log the call — merge: true so a Twilio retry doesn't wipe an existing record
  await logCall(clientId, callSid, {
    from,
    to,
    direction: 'inbound',
    status: 'initiated',
    forwardedTo: client.forwardTo ?? null,
  }).catch((err) => console.error('[voice] logCall failed:', err));

  const actionUrl = `${process.env.PUBLIC_BASE_URL}/api/dial-status`;
  const timeout = client.dialTimeout ?? 20;

  if (!client.forwardTo) {
    // No forward number configured — log and hang up cleanly
    console.warn('[voice] Client', clientId, 'has no forwardTo configured');
    await logCall(clientId, callSid, { status: 'no-forward-config', textBackSent: false }).catch(() => {});
    return res.status(200).send('<Response><Say>We\'re unable to connect your call right now. Please try again later.</Say></Response>');
  }

  return res.status(200).send(dialTwiml({ forwardTo: client.forwardTo, timeout, actionUrl }));
};
