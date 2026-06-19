const { db } = require('./firebase');
const admin = require('firebase-admin');

// Full CTIA keyword list — all must be handled per carrier/TCPA requirements.
const STOP_KEYWORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit']);
const HELP_KEYWORDS = new Set(['help', 'info']);
const START_KEYWORDS = new Set(['start', 'unstop', 'yes']);

function optoutRef(clientId, phone) {
  return db.collection('clients').doc(clientId).collection('optouts').doc(phone);
}

/**
 * Returns true if the phone number has opted out for this client.
 * Opt-outs are scoped per client — one contractor's opt-out doesn't affect another's.
 */
async function isOptedOut(clientId, phone) {
  const snap = await optoutRef(clientId, phone).get();
  return snap.exists;
}

async function recordOptOut(clientId, phone, { messageSid } = {}) {
  await optoutRef(clientId, phone).set({
    phone,
    optedOutAt: admin.firestore.FieldValue.serverTimestamp(),
    messageSid: messageSid ?? null,
  });
}

async function recordOptIn(clientId, phone) {
  await optoutRef(clientId, phone).delete();
}

function isStopKeyword(text) {
  return STOP_KEYWORDS.has(text.trim().toLowerCase());
}

function isHelpKeyword(text) {
  return HELP_KEYWORDS.has(text.trim().toLowerCase());
}

function isStartKeyword(text) {
  return START_KEYWORDS.has(text.trim().toLowerCase());
}

module.exports = { isOptedOut, recordOptOut, recordOptIn, isStopKeyword, isHelpKeyword, isStartKeyword };
