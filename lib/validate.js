const crypto = require('crypto');

/**
 * Validates an incoming Twilio webhook request.
 *
 * Algorithm (per Twilio docs):
 *   1. Start with the full request URL.
 *   2. Sort POST body parameters alphabetically by key.
 *   3. Append each key + value (no delimiter) to the URL string.
 *   4. HMAC-SHA1 the result with the account's auth token as the key.
 *   5. Base64-encode — must match X-Twilio-Signature header.
 *
 * Must be called with the auth token for whichever account owns the resource
 * (the subaccount's token for subaccount phone numbers).
 *
 * Returns false (don't throw) so callers can respond with 403 without
 * crashing the function and causing Twilio to retry.
 */
function validateTwilioSignature(authToken, url, params, signature) {
  if (!authToken || !signature) return false;

  let str = url;
  for (const key of Object.keys(params).sort()) {
    str += key + (params[key] ?? '');
  }

  const expected = crypto.createHmac('sha1', authToken).update(str, 'utf8').digest('base64');

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Extracts and validates the Twilio signature on a Vercel serverless request.
 *
 * The URL is reconstructed from PUBLIC_BASE_URL + req.url (the path Vercel
 * provides). This must match the URL Twilio was configured to call exactly —
 * make sure PUBLIC_BASE_URL has no trailing slash.
 */
function validateWebhook(req, authToken) {
  const signature = req.headers['x-twilio-signature'] ?? '';
  const url = `${process.env.PUBLIC_BASE_URL}${req.url}`;
  const params = req.body ?? {};
  return validateTwilioSignature(authToken, url, params, signature);
}

module.exports = { validateWebhook, validateTwilioSignature };
