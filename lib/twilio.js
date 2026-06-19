const { db } = require('./firebase');

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

// ─── Raw REST helper ──────────────────────────────────────────────────────────

function basicAuth(accountSid, authToken) {
  return 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
}

async function twilioRequest({ accountSid, authToken, method = 'POST', path, params = {} }) {
  const url = `${TWILIO_API_BASE}/Accounts/${accountSid}/${path}`;
  const body = new URLSearchParams(params).toString();

  const res = await fetch(method === 'GET' ? `${url}?${body}` : url, {
    method,
    headers: {
      Authorization: basicAuth(accountSid, authToken),
      ...(method !== 'GET' && { 'Content-Type': 'application/x-www-form-urlencoded' }),
    },
    ...(method !== 'GET' && { body }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data?.message ?? `Twilio ${method} ${path} failed (${res.status})`);
  return data;
}

// ─── Tenant resolution ───────────────────────────────────────────────────────

/**
 * Resolves the client record from the inbound Twilio "To" number.
 * Every inbound webhook (voice, sms) calls this first to do tenant routing.
 * Returns { clientId, client } or { error: string }.
 */
async function resolveTenant(toNumber) {
  if (!toNumber) return { error: 'Missing To number' };
  const idxSnap = await db.collection('numberIndex').doc(toNumber).get();
  if (!idxSnap.exists) return { error: `No client mapped to ${toNumber}` };
  const { clientId } = idxSnap.data();
  const clientSnap = await db.collection('clients').doc(clientId).get();
  if (!clientSnap.exists) return { error: `Client ${clientId} not found` };
  return { clientId, client: { id: clientId, ...clientSnap.data() } };
}

// ─── SMS sending ──────────────────────────────────────────────────────────────

/**
 * Send an SMS using a client's subaccount credentials. Adds the status
 * callback URL automatically so delivery status flows to /api/message-status.
 */
async function sendSmsAsClient({ client, from, to, body, type = 'outbound', meta = {} }) {
  const statusCallback = `${process.env.PUBLIC_BASE_URL}/api/message-status`;

  const params = {
    From: from,
    To: to,
    Body: body,
    StatusCallback: statusCallback,
    StatusCallbackMethod: 'POST',
  };

  const data = await twilioRequest({
    accountSid: client.twilioSubaccountSid,
    authToken: client.twilioAuthToken,
    method: 'POST',
    path: 'Messages.json',
    params,
  });

  return { sid: data.sid, status: data.status };
}

// Kept for backward compatibility (follow-up cron uses this signature).
async function sendSms({ accountSid, authToken, from, to, body }) {
  const data = await twilioRequest({
    accountSid,
    authToken,
    method: 'POST',
    path: 'Messages.json',
    params: {
      From: from,
      To: to,
      Body: body,
      StatusCallback: `${process.env.PUBLIC_BASE_URL}/api/message-status`,
      StatusCallbackMethod: 'POST',
    },
  });
  return { sid: data.sid, status: data.status };
}

// ─── TwiML generators ─────────────────────────────────────────────────────────

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function emptyTwiml() {
  return '<Response/>';
}

function messageTwiml(body) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Message>${escapeXml(body)}</Message></Response>`;
}

/**
 * Builds a <Dial> TwiML that forwards an inbound call to the business line.
 * When the dial ends (answered, busy, no-answer, failed), Twilio POSTs the
 * outcome to `actionUrl` so dial-status.js can decide whether to text back.
 */
function dialTwiml({ forwardTo, timeout = 20, actionUrl }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="${timeout}" action="${escapeXml(actionUrl)}" method="POST">
    <Number>${escapeXml(forwardTo)}</Number>
  </Dial>
</Response>`;
}

// ─── Master-account provisioning helpers ──────────────────────────────────────

async function createSubaccount(friendlyName) {
  return twilioRequest({
    accountSid: process.env.TWILIO_MASTER_ACCOUNT_SID,
    authToken: process.env.TWILIO_MASTER_AUTH_TOKEN,
    method: 'POST',
    path: 'Accounts.json',
    params: { FriendlyName: friendlyName },
  });
}

async function searchAvailableNumber(subSid, subToken, areaCode) {
  const data = await twilioRequest({
    accountSid: subSid,
    authToken: subToken,
    method: 'GET',
    path: 'AvailablePhoneNumbers/US/Local.json',
    params: { SmsEnabled: 'true', VoiceEnabled: 'true', ...(areaCode && { AreaCode: areaCode }) },
  });
  return data.available_phone_numbers?.[0]?.phone_number ?? null;
}

async function buyNumber(subSid, subToken, phoneNumber) {
  const base = process.env.PUBLIC_BASE_URL;
  return twilioRequest({
    accountSid: subSid,
    authToken: subToken,
    method: 'POST',
    path: 'IncomingPhoneNumbers.json',
    params: {
      PhoneNumber: phoneNumber,
      VoiceUrl: `${base}/api/voice`,
      VoiceMethod: 'POST',
      SmsUrl: `${base}/api/sms-inbound`,
      SmsMethod: 'POST',
      StatusCallback: `${base}/api/message-status`,
      StatusCallbackMethod: 'POST',
    },
  });
}

module.exports = {
  twilioRequest,
  resolveTenant,
  sendSms,
  sendSmsAsClient,
  emptyTwiml,
  messageTwiml,
  dialTwiml,
  escapeXml,
  createSubaccount,
  searchAvailableNumber,
  buyNumber,
};
