const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

const db = admin.firestore();
const ts = () => admin.firestore.FieldValue.serverTimestamp();

// ─── Number index ─────────────────────────────────────────────────────────────

async function resolveNumberToClientId(phone) {
  const snap = await db.collection('numberIndex').doc(phone).get();
  return snap.exists ? snap.data().clientId : null;
}

// ─── Client helpers ───────────────────────────────────────────────────────────

async function getClient(clientId) {
  const snap = await db.collection('clients').doc(clientId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

async function getAllClients() {
  const snap = await db.collection('clients').get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

async function upsertClient(clientId, data) {
  const ref = db.collection('clients').doc(clientId);
  const snap = await ref.get();
  if (snap.exists) {
    await ref.update({ ...data, updatedAt: ts() });
    return { id: clientId, ...snap.data(), ...data };
  }
  const newClient = { ...data, createdAt: ts() };
  await ref.set(newClient);
  return { id: clientId, ...newClient };
}

// ─── Call logs — clients/{clientId}/calls/{callSid} ──────────────────────────

async function logCall(clientId, callSid, data) {
  await db.collection('clients').doc(clientId).collection('calls').doc(callSid)
    .set({ callSid, ...data, createdAt: ts() }, { merge: true });
}

async function updateCall(clientId, callSid, data) {
  await db.collection('clients').doc(clientId).collection('calls').doc(callSid)
    .set({ ...data, updatedAt: ts() }, { merge: true });
}

// ─── Message logs — clients/{clientId}/messages/{messageSid} ─────────────────

async function logMessage(clientId, messageSid, data) {
  await db.collection('clients').doc(clientId).collection('messages').doc(messageSid)
    .set({ messageSid, ...data, createdAt: ts() }, { merge: true });
}

async function updateMessageStatus(clientId, messageSid, { status, deliveredAt, failedAt } = {}) {
  const update = { status, updatedAt: ts() };
  if (deliveredAt) update.deliveredAt = deliveredAt;
  if (failedAt) update.failedAt = failedAt;
  await db.collection('clients').doc(clientId).collection('messages').doc(messageSid)
    .set(update, { merge: true });
}

// ─── Review requests — clients/{clientId}/reviewRequests/{id} ────────────────

async function createReviewRequest(clientId, data) {
  const ref = db.collection('clients').doc(clientId).collection('reviewRequests').doc();
  await ref.set({ ...data, createdAt: ts() });
  return ref.id;
}

async function getReviewRequest(clientId, requestId) {
  const snap = await db.collection('clients').doc(clientId)
    .collection('reviewRequests').doc(requestId).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

async function updateReviewRequest(clientId, requestId, data) {
  await db.collection('clients').doc(clientId).collection('reviewRequests').doc(requestId)
    .set({ ...data, updatedAt: ts() }, { merge: true });
}

/**
 * Finds delivered review requests that haven't been clicked or nudged yet,
 * and whose original send was at least `minAgeDays` days ago.
 */
async function getPendingNudges(clientId, minAgeDays = 3) {
  const cutoff = new Date(Date.now() - minAgeDays * 24 * 60 * 60 * 1000);
  const snap = await db.collection('clients').doc(clientId)
    .collection('reviewRequests')
    .where('sent', '==', true)
    .where('clicked', '==', false)
    .where('nudgeSentAt', '==', null)
    .where('sentAt', '<=', cutoff)
    .limit(50)
    .get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

// ─── SMS consent / first-contact — clients/{clientId}/smsConsent/{phone} ─────
// Tracks when the TCPA opt-in disclosure was first included in a message to
// this (client, phone) pair — separate from opt-out tracking in lib/optout.js.

async function getFirstContactRecord(clientId, phone) {
  const snap = await db.collection('clients').doc(clientId)
    .collection('smsConsent').doc(phone).get();
  return snap.exists ? snap.data() : null;
}

async function markFirstContactSent(clientId, phone) {
  await db.collection('clients').doc(clientId).collection('smsConsent').doc(phone)
    .set({ phone, optInDisclosureSentAt: ts() }, { merge: true });
}

// ─── Job helpers ─────────────────────────────────────────────────────────────

async function getJob(jobId) {
  const snap = await db.collection('jobs').doc(jobId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

async function upsertJobByCalendarEventId(googleCalendarEventId, data) {
  const query = await db.collection('jobs')
    .where('googleCalendarEventId', '==', googleCalendarEventId).limit(1).get();

  if (!query.empty) {
    const doc = query.docs[0];
    await doc.ref.update({ ...data, updatedAt: ts() });
    return { id: doc.id, ...doc.data(), ...data };
  }

  const ref = db.collection('jobs').doc();
  const newJob = {
    ...data,
    googleCalendarEventId,
    followUp: { active: true, stepsSent: [] },
    createdAt: ts(),
    updatedAt: ts(),
  };
  await ref.set(newJob);
  return { id: ref.id, ...newJob };
}

async function queryCompletedJobs({ clientId, trade, since, followUpActive, limit = 50, startAfter } = {}) {
  let q = db.collection('jobs').where('status', '==', 'completed');
  if (clientId) q = q.where('clientId', '==', clientId);
  if (trade) q = q.where('trade', '==', trade);
  if (since) q = q.where('completedAt', '>=', new Date(since));
  if (typeof followUpActive === 'boolean') q = q.where('followUp.active', '==', followUpActive);
  q = q.orderBy('completedAt', 'desc').limit(Number(limit));
  if (startAfter) {
    const cursorSnap = await db.collection('jobs').doc(startAfter).get();
    if (cursorSnap.exists) q = q.startAfter(cursorSnap);
  }
  const snap = await q.get();
  return snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      clientId: d.clientId,
      customerName: d.customerName,
      customerPhone: d.customerPhone,
      trade: d.trade,
      jobType: d.jobType,
      completedAt: d.completedAt?.toDate?.()?.toISOString() ?? d.completedAt,
      followUpActive: d.followUp?.active,
    };
  });
}

// ─── Sequence helpers ────────────────────────────────────────────────────────

async function getSequencesForTrade(trade) {
  const snap = await db.collection('sequences').where('trade', '==', trade).get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

// ─── Follow-up tracking helpers ─────────────────────────────────────────────

async function getActiveFollowUpJobs(limit = 25) {
  const snap = await db.collection('jobs')
    .where('status', '==', 'completed')
    .where('followUp.active', '==', true)
    .limit(limit)
    .get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

async function markStepSent(jobId, stepKey) {
  await db.collection('jobs').doc(jobId).update({
    'followUp.stepsSent': admin.firestore.FieldValue.arrayUnion(stepKey),
    updatedAt: ts(),
  });
}

async function setFollowUpInactive(jobId) {
  await db.collection('jobs').doc(jobId).update({ 'followUp.active': false, updatedAt: ts() });
}

module.exports = {
  db,
  admin,
  // number index
  resolveNumberToClientId,
  // clients
  getClient,
  getAllClients,
  upsertClient,
  // calls
  logCall,
  updateCall,
  // messages
  logMessage,
  updateMessageStatus,
  // review requests
  createReviewRequest,
  getReviewRequest,
  updateReviewRequest,
  getPendingNudges,
  // consent / first contact
  getFirstContactRecord,
  markFirstContactSent,
  // jobs
  getJob,
  upsertJobByCalendarEventId,
  queryCompletedJobs,
  // sequences
  getSequencesForTrade,
  // follow-up tracking
  getActiveFollowUpJobs,
  markStepSent,
  setFollowUpInactive,
};
