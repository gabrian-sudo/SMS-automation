/**
 * Vercel Cron — sends due follow-up SMS steps for completed jobs.
 *
 * Checks opt-out status (lib/optout.js) and quiet hours before every send.
 * The TCPA opt-in disclosure footer is appended to the first message ever
 * sent to a given (clientId, phone) pair, tracked in clients/{clientId}/smsConsent.
 */

const { setSecurityHeaders, timingSafeEqual } = require('../../lib/auth');
const {
  getActiveFollowUpJobs,
  getClient,
  getSequencesForTrade,
  markStepSent,
  setFollowUpInactive,
  getFirstContactRecord,
  markFirstContactSent,
} = require('../../lib/firebase');
const { sendSms } = require('../../lib/twilio');
const { buildMessageBody } = require('../../lib/messaging');
const { isOptedOut } = require('../../lib/optout');
const { isQuietHours } = require('../../lib/quietHours');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 25;

module.exports = async (req, res) => {
  setSecurityHeaders(res);

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const authHeader = req.headers['authorization'] ?? '';
  const expected = `Bearer ${process.env.CRON_SECRET ?? ''}`;
  if (!process.env.CRON_SECRET || !timingSafeEqual(authHeader, expected))
    return res.status(401).json({ error: 'Unauthorized' });

  const summary = { processed: 0, sent: 0, skipped: 0, errors: 0 };
  const clientCache = new Map();
  const sequenceCache = new Map();

  try {
    const jobs = await getActiveFollowUpJobs(BATCH_SIZE);

    for (const job of jobs) {
      summary.processed += 1;

      try {
        if (!job.customerPhone) {
          console.warn(`[cron/follow-ups] Job ${job.id} has no customerPhone — skipping`);
          summary.skipped += 1;
          continue;
        }

        // ── Compliance: opt-out ─────────────────────────────────────────────
        if (await isOptedOut(job.clientId, job.customerPhone)) {
          await setFollowUpInactive(job.id);
          summary.skipped += 1;
          continue;
        }

        if (!clientCache.has(job.clientId))
          clientCache.set(job.clientId, await getClient(job.clientId));
        const client = clientCache.get(job.clientId);

        if (!client?.twilioSubaccountSid || !client?.twilioAuthToken || !client?.twilioFromNumber) {
          console.warn(`[cron/follow-ups] Client ${job.clientId} missing Twilio config — skipping job ${job.id}`);
          summary.skipped += 1;
          continue;
        }

        // ── Compliance: quiet hours ─────────────────────────────────────────
        const tz = client.timezone ?? 'America/New_York';
        if (isQuietHours(tz)) {
          summary.skipped += 1;
          continue;
        }

        if (!sequenceCache.has(job.trade))
          sequenceCache.set(job.trade, await getSequencesForTrade(job.trade));
        const sequences = sequenceCache.get(job.trade);

        const completedAt = job.completedAt?.toDate?.() ?? new Date(job.completedAt);
        const stepsSent = job.followUp?.stepsSent ?? [];

        const consent = await getFirstContactRecord(job.clientId, job.customerPhone);
        let hasDisclosureBeenSent = !!consent?.optInDisclosureSentAt;
        let stepsRemaining = false;

        for (const sequence of sequences) {
          const steps = sequence.steps ?? [];

          for (let i = 0; i < steps.length; i++) {
            const stepKey = `${sequence.id}:${i}`;
            if (stepsSent.includes(stepKey)) continue;

            const step = steps[i];
            const dueAt = new Date(completedAt.getTime() + step.delayDays * MS_PER_DAY);

            if (new Date() < dueAt) { stepsRemaining = true; continue; }

            const includeDisclosure = !hasDisclosureBeenSent;
            const body = buildMessageBody(
              step.messageTemplate,
              { customerName: job.customerName, businessName: client.businessName, jobType: job.jobType },
              includeDisclosure
            );

            await sendSms({
              accountSid: client.twilioSubaccountSid,
              authToken: client.twilioAuthToken,
              from: client.twilioFromNumber,
              to: job.customerPhone,
              body,
            });

            if (includeDisclosure) {
              await markFirstContactSent(job.clientId, job.customerPhone);
              hasDisclosureBeenSent = true;
            }

            await markStepSent(job.id, stepKey);
            summary.sent += 1;
          }
        }

        if (!stepsRemaining) await setFollowUpInactive(job.id);
      } catch (jobErr) {
        console.error(`[cron/follow-ups] Failed processing job ${job.id}:`, jobErr);
        summary.errors += 1;
      }
    }

    return res.status(200).json(summary);
  } catch (err) {
    console.error('[/api/cron/follow-ups]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
