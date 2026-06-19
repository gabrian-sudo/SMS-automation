const { resolveTenant, emptyTwiml } = require('../lib/twilio');
const { validateWebhook } = require('../lib/validate');
const { updateMessageStatus, db } = require('../lib/firebase');

const TERMINAL_STATUSES = new Set(['delivered', 'failed', 'undelivered']);

module.exports = async (req, res) => {
  // Twilio sends status callbacks as POST with form-encoded body
  if (req.method !== 'POST') return res.status(405).end();

  const messageSid = req.body?.MessageSid;
  const messageStatus = req.body?.MessageStatus;

  // Status callbacks use the sending number as "From" (our Twilio number)
  const ourNumber = req.body?.From;
  const { client, clientId, error } = await resolveTenant(ourNumber);

  if (error) {
    // Log but don't crash — status callbacks for unknown numbers are non-critical
    console.warn('[message-status] Tenant resolution failed:', error, '| SID:', messageSid);
    return res.status(200).end();
  }

  if (!validateWebhook(req, client.twilioAuthToken)) {
    console.warn('[message-status] Invalid Twilio signature for', ourNumber);
    return res.status(403).end();
  }

  if (!messageSid || !messageStatus) return res.status(200).end();

  const isDelivered = messageStatus === 'delivered';
  const isFailed = messageStatus === 'failed' || messageStatus === 'undelivered';

  try {
    await updateMessageStatus(clientId, messageSid, {
      status: messageStatus,
      ...(isDelivered && { deliveredAt: new Date().toISOString() }),
      ...(isFailed && { failedAt: new Date().toISOString() }),
    });

    // If this message is linked to a review request, propagate delivery status
    if (TERMINAL_STATUSES.has(messageStatus)) {
      const msgSnap = await db.collection('clients').doc(clientId)
        .collection('messages').doc(messageSid).get();
      const msgData = msgSnap.data();

      if (msgData?.type === 'review_request' && msgData?.reviewRequestId) {
        const { updateReviewRequest } = require('../lib/firebase');
        const update = isDelivered
          ? { deliveredAt: new Date().toISOString() }
          : { failedAt: new Date().toISOString(), failReason: messageStatus };
        await updateReviewRequest(clientId, msgData.reviewRequestId, update);
      }
    }
  } catch (err) {
    console.error('[message-status] update failed:', err);
  }

  return res.status(200).end();
};
