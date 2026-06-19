const crypto = require('crypto');
const { rateLimit } = require('./rateLimit');

// Applied to every response — suitable for a JSON-only API with no HTML output.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // Explicitly disable the broken XSS auditor in older browsers
  'X-XSS-Protection': '0',
  'Referrer-Policy': 'no-referrer',
  // API returns no resources, so block everything
  'Content-Security-Policy': "default-src 'none'",
  // Auth-protected responses must never be cached by proxies or browsers
  'Cache-Control': 'no-store',
};

function setSecurityHeaders(res) {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(header, value);
  }
}

// Constant-time string comparison to prevent timing-based key enumeration.
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const maxLen = Math.max(Buffer.byteLength(a), Buffer.byteLength(b));
  const aBuf = Buffer.alloc(maxLen);
  const bBuf = Buffer.alloc(maxLen);
  Buffer.from(a).copy(aBuf);
  Buffer.from(b).copy(bBuf);
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = forwarded ? forwarded.split(',')[0] : (req.socket?.remoteAddress ?? 'unknown');
  return raw.trim();
}

/**
 * Middleware that authenticates via x-api-key header, enforces a per-IP
 * fixed-window rate limit, and sets security headers on every response.
 *
 * @param {Function} handler  - The route handler to protect.
 * @param {object}   options
 * @param {number}   options.rateLimitMax         - Max requests per window (default 300).
 * @param {number}   options.rateLimitWindowSecs  - Window size in seconds (default 60).
 */
function withAuth(handler, { rateLimitMax = 300, rateLimitWindowSecs = 60 } = {}) {
  return async (req, res) => {
    setSecurityHeaders(res);

    const provided = req.headers['x-api-key'] ?? '';
    const expected = process.env.INTERNAL_API_KEY ?? '';

    // Reject immediately if the server is misconfigured (no key set)
    if (!expected) {
      console.error('[auth] INTERNAL_API_KEY env var is not set');
      return res.status(500).json({ error: 'Server misconfiguration' });
    }

    if (!provided || !timingSafeEqual(provided, expected)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Rate limit per IP across all authenticated endpoints
    const ip = getClientIp(req);
    const { allowed, remaining, resetAt } = await rateLimit(`authed:${ip}`, {
      max: rateLimitMax,
      windowSecs: rateLimitWindowSecs,
    });

    res.setHeader('X-RateLimit-Limit', rateLimitMax);
    res.setHeader('X-RateLimit-Remaining', remaining);
    res.setHeader('X-RateLimit-Reset', resetAt.toISOString());

    if (!allowed) {
      return res.status(429).json({ error: 'Too many requests', retryAfter: resetAt });
    }

    return handler(req, res);
  };
}

module.exports = { withAuth, setSecurityHeaders, getClientIp, timingSafeEqual };
