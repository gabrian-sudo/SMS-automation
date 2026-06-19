const { withAuth } = require('../../lib/auth');
const { getJob } = require('../../lib/firebase');

const SAFE_ID_RE = /^[\w-]{1,128}$/;

module.exports = withAuth(async (req, res) => {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { jobId } = req.query;

    if (!jobId) {
      return res.status(400).json({ error: 'Missing jobId' });
    }
    if (!SAFE_ID_RE.test(jobId)) {
      return res.status(400).json({ error: 'Invalid jobId format' });
    }

    const job = await getJob(jobId);

    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    // Serialize Firestore Timestamps to ISO strings
    const serialized = {
      ...job,
      scheduledAt: job.scheduledAt?.toDate?.()?.toISOString() ?? job.scheduledAt,
      completedAt: job.completedAt?.toDate?.()?.toISOString() ?? job.completedAt,
      createdAt: job.createdAt?.toDate?.()?.toISOString() ?? job.createdAt,
      updatedAt: job.updatedAt?.toDate?.()?.toISOString() ?? job.updatedAt,
    };

    return res.status(200).json(serialized);
  } catch (err) {
    console.error('[/api/jobs/[jobId]]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});
