const { withAuth } = require('../../lib/auth');
const { getClient, upsertClient } = require('../../lib/firebase');

const VALID_TRADES = ['hvac', 'plumbing', 'roofing', 'landscaping', 'treeService', 'pressureWashing', 'mechanic'];
const SAFE_ID_RE = /^[\w-]{1,128}$/;
const E164_RE = /^\+[1-9]\d{1,14}$/;

// Field length caps to prevent oversized strings reaching Firestore
const FIELD_LIMITS = {
  businessName: 256,
  contactEmail: 254,   // RFC 5321 maximum
  contactPhone: 20,
  twilioSubaccountSid: 64,
  twilioAuthToken: 64,
  twilioFromNumber: 20,
  googleCalendarId: 256,
};

function validateStringField(name, value) {
  if (typeof value !== 'string') return `${name} must be a string`;
  const limit = FIELD_LIMITS[name];
  if (limit && value.length > limit) return `${name} must be ${limit} characters or fewer`;
  return null;
}

module.exports = withAuth(async (req, res) => {
  const { clientId } = req.query;

  if (!clientId) {
    return res.status(400).json({ error: 'Missing clientId' });
  }
  if (!SAFE_ID_RE.test(clientId)) {
    return res.status(400).json({ error: 'Invalid clientId format' });
  }

  // ── GET ──────────────────────────────────────────────────────────────────────
  if (req.method === 'GET') {
    try {
      const client = await getClient(clientId);
      if (!client) {
        return res.status(404).json({ error: 'Client not found' });
      }

      // twilioAuthToken is a secret — write-only, never echoed back in responses
      const { twilioAuthToken, ...rest } = client;

      const serialized = {
        ...rest,
        createdAt: client.createdAt?.toDate?.()?.toISOString() ?? client.createdAt,
      };

      return res.status(200).json(serialized);
    } catch (err) {
      console.error('[/api/clients GET]', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  // ── POST (create / update) ───────────────────────────────────────────────────
  if (req.method === 'POST') {
    try {
      const {
        businessName,
        trade,
        contactEmail,
        contactPhone,
        twilioSubaccountSid,
        twilioAuthToken,
        twilioFromNumber,
        googleCalendarId,
      } = req.body ?? {};

      // Validate only fields that were actually provided
      const provided = {
        businessName,
        trade,
        contactEmail,
        contactPhone,
        twilioSubaccountSid,
        twilioAuthToken,
        twilioFromNumber,
        googleCalendarId,
      };
      for (const [field, value] of Object.entries(provided)) {
        if (value === undefined) continue;
        if (field === 'trade') {
          if (!VALID_TRADES.includes(value)) {
            return res.status(400).json({ error: `Invalid trade. Must be one of: ${VALID_TRADES.join(', ')}` });
          }
        } else if (field === 'twilioFromNumber') {
          if (typeof value !== 'string' || !E164_RE.test(value)) {
            return res.status(400).json({ error: 'twilioFromNumber must be in E.164 format, e.g. +15555550100' });
          }
        } else {
          const err = validateStringField(field, value);
          if (err) return res.status(400).json({ error: err });
        }
      }

      const data = {};
      if (businessName !== undefined) data.businessName = businessName;
      if (trade !== undefined) data.trade = trade;
      if (contactEmail !== undefined) data.contactEmail = contactEmail;
      if (contactPhone !== undefined) data.contactPhone = contactPhone;
      if (twilioSubaccountSid !== undefined) data.twilioSubaccountSid = twilioSubaccountSid;
      if (twilioAuthToken !== undefined) data.twilioAuthToken = twilioAuthToken;
      if (twilioFromNumber !== undefined) data.twilioFromNumber = twilioFromNumber;
      if (googleCalendarId !== undefined) data.googleCalendarId = googleCalendarId;

      const client = await upsertClient(clientId, data);

      // twilioAuthToken is a secret — write-only, never echoed back in responses
      const { twilioAuthToken: _omit, ...rest } = client;

      return res.status(200).json(rest);
    } catch (err) {
      console.error('[/api/clients POST]', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
});
