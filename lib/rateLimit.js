const crypto = require('crypto');
const { db } = require('./firebase');

/**
 * Fixed-window rate limiter backed by Firestore.
 *
 * Each (identifier + time window) maps to a single Firestore doc that holds a
 * counter. A Firestore transaction makes the read-increment atomic across
 * concurrent serverless invocations.
 *
 * Firestore TTL cleanup: enable TTL on the `_rateLimits` collection using the
 * `resetAt` field in the Firebase console (Firestore → Indexes → TTL policies).
 * Without it, old docs accumulate but never cause errors.
 *
 * Fails open: if Firestore is unreachable the request is allowed through rather
 * than taking down the API.
 */
async function rateLimit(identifier, { max = 100, windowSecs = 60 } = {}) {
  const windowMs = windowSecs * 1000;
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
  const resetAt = new Date(windowStart + windowMs);

  // Hash so raw IPs / keys are never stored in Firestore
  const hash = crypto
    .createHash('sha256')
    .update(`${identifier}:${windowStart}`)
    .digest('hex')
    .slice(0, 40);

  const ref = db.collection('_rateLimits').doc(hash);

  try {
    const { count, allowed } = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? (snap.data().count ?? 0) : 0;

      if (current >= max) {
        return { count: current, allowed: false };
      }

      tx.set(ref, { count: current + 1, windowStart, resetAt }, { merge: false });
      return { count: current + 1, allowed: true };
    });

    return { allowed, remaining: Math.max(0, max - count), resetAt };
  } catch (err) {
    console.error('[rateLimit] Firestore error — failing open:', err.message);
    return { allowed: true, remaining: max, resetAt };
  }
}

module.exports = { rateLimit };
