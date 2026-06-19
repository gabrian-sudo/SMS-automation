/**
 * Creates a new contractor client end-to-end:
 *   1. Creates a Twilio subaccount under the master account.
 *   2. Searches for and buys a local phone number.
 *   3. Configures webhook URLs on the purchased number.
 *   4. Writes clients/{clientId} and numberIndex/{number} to Firestore.
 *
 * Protected by internal API key — call this once per new contractor onboard.
 * If partial failure occurs (subaccount created, number buy fails), the
 * subaccount will exist in Twilio without a Firestore record. Manual cleanup
 * or a retry with the same clientId is required in that case.
 *
 * POST body: {
 *   clientId, businessName, trade, contactEmail, contactPhone,
 *   forwardTo, areaCode, timezone, reportEmail, reviewLink
 * }
 */

const { withAuth } = require('../lib/auth');
const { db } = require('../lib/firebase');
const { createSubaccount, searchAvailableNumber, buyNumber } = require('../lib/twilio');
const admin = require('firebase-admin');

const SAFE_ID_RE = /^[\w-]{1,128}$/;
const E164_RE = /^\+[1-9]\d{1,14}$/;
const VALID_TRADES = ['hvac', 'plumbing', 'roofing', 'landscaping', 'treeService', 'pressureWashing', 'mechanic'];

module.exports = withAuth(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const {
      clientId,
      businessName,
      trade,
      contactEmail,
      contactPhone,
      forwardTo,
      areaCode,
      timezone = 'America/New_York',
      reportEmail,
      reviewLink,
    } = req.body ?? {};

    // ── Validate inputs ───────────────────────────────────────────────────
    if (!clientId || !SAFE_ID_RE.test(clientId))
      return res.status(400).json({ error: 'Invalid or missing clientId' });
    if (!businessName || typeof businessName !== 'string')
      return res.status(400).json({ error: 'businessName is required' });
    if (!forwardTo || !E164_RE.test(forwardTo))
      return res.status(400).json({ error: 'forwardTo must be E.164 format' });
    if (trade && !VALID_TRADES.includes(trade))
      return res.status(400).json({ error: `trade must be one of: ${VALID_TRADES.join(', ')}` });
    if (!process.env.TWILIO_MASTER_ACCOUNT_SID || !process.env.TWILIO_MASTER_AUTH_TOKEN)
      return res.status(500).json({ error: 'TWILIO_MASTER_ACCOUNT_SID / TWILIO_MASTER_AUTH_TOKEN not configured' });

    // ── Idempotency: skip if already provisioned ──────────────────────────
    const existing = await db.collection('clients').doc(clientId).get();
    if (existing.exists && existing.data().twilioSubaccountSid) {
      return res.status(200).json({
        message: 'Client already provisioned',
        clientId,
        twilioFromNumber: existing.data().twilioFromNumber,
      });
    }

    // ── Step 1: Create Twilio subaccount ──────────────────────────────────
    console.log('[provision] Creating subaccount for', businessName);
    const subaccount = await createSubaccount(businessName);
    const subSid = subaccount.sid;
    const subToken = subaccount.auth_token;

    // ── Step 2: Find and buy a local number ───────────────────────────────
    console.log('[provision] Searching for number in area code', areaCode ?? 'any');
    const phoneNumber = await searchAvailableNumber(subSid, subToken, areaCode);
    if (!phoneNumber) {
      return res.status(502).json({
        error: 'No available numbers found',
        hint: 'Try a different areaCode or omit it to search nationally',
        subaccountSid: subSid,
      });
    }

    console.log('[provision] Buying', phoneNumber);
    await buyNumber(subSid, subToken, phoneNumber);

    // ── Step 3: Write Firestore records ───────────────────────────────────
    const clientData = {
      businessName,
      ...(trade && { trade }),
      ...(contactEmail && { contactEmail }),
      ...(contactPhone && { contactPhone }),
      forwardTo,
      timezone,
      ...(reportEmail && { reportEmail }),
      ...(reviewLink && { reviewLink }),
      twilioSubaccountSid: subSid,
      twilioAuthToken: subToken,
      twilioFromNumber: phoneNumber,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const batch = db.batch();
    batch.set(db.collection('clients').doc(clientId), clientData, { merge: true });
    batch.set(db.collection('numberIndex').doc(phoneNumber), { clientId });
    await batch.commit();

    console.log('[provision] Complete — clientId:', clientId, 'number:', phoneNumber);

    return res.status(200).json({
      clientId,
      twilioSubaccountSid: subSid,
      twilioFromNumber: phoneNumber,
      // Never return twilioAuthToken — the client record stores it; callers don't need it
    });
  } catch (err) {
    console.error('[/api/provision-client]', err);
    return res.status(500).json({ error: err.message ?? 'Internal server error' });
  }
});
