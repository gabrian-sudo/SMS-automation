const { withAuth } = require('../../lib/auth');
const { queryCompletedJobs } = require('../../lib/firebase');

const VALID_TRADES = new Set(['hvac', 'plumbing', 'roofing', 'landscaping', 'treeService', 'pressureWashing', 'mechanic']);
const SAFE_ID_RE = /^[\w-]{1,128}$/;

function isValidIsoDate(str) {
  if (typeof str !== 'string' || str.length > 64) return false;
  const d = new Date(str);
  return !isNaN(d.getTime());
}

module.exports = withAuth(async (req, res) => {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { clientId, trade, since, followUpActive, limit = '50', startAfter } = req.query;

    if (clientId !== undefined && !SAFE_ID_RE.test(clientId)) {
      return res.status(400).json({ error: 'Invalid clientId format' });
    }
    if (trade !== undefined && !VALID_TRADES.has(trade)) {
      return res.status(400).json({ error: `Invalid trade. Must be one of: ${[...VALID_TRADES].join(', ')}` });
    }
    if (since !== undefined && !isValidIsoDate(since)) {
      return res.status(400).json({ error: 'Invalid since: must be an ISO 8601 date string' });
    }
    if (startAfter !== undefined && !SAFE_ID_RE.test(startAfter)) {
      return res.status(400).json({ error: 'Invalid startAfter cursor' });
    }

    const parsedLimit = parseInt(limit, 10);
    if (isNaN(parsedLimit) || parsedLimit < 1) {
      return res.status(400).json({ error: 'limit must be a positive integer' });
    }

    // Normalize the boolean filter if provided
    let followUpBool;
    if (followUpActive === 'true') followUpBool = true;
    else if (followUpActive === 'false') followUpBool = false;
    else if (followUpActive !== undefined) {
      return res.status(400).json({ error: 'followUpActive must be "true" or "false"' });
    }

    const jobs = await queryCompletedJobs({
      clientId,
      trade,
      since,
      followUpActive: followUpBool,
      limit: Math.min(parsedLimit, 200), // cap at 200 per page
      startAfter,
    });

    return res.status(200).json({
      jobs,
      count: jobs.length,
      nextCursor: jobs.length > 0 ? jobs[jobs.length - 1].id : null,
    });
  } catch (err) {
    console.error('[/api/jobs/completed]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});
