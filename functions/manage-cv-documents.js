// functions/manage-cv-documents.js
// POST body: { userId, sessionToken, action, cvId? }
//
// Backs the case icon's CV entries, mirroring manage-letters.js. A CV
// document is tied 1:1 to the cv-chat sessionId that produced it (see
// lib/cv-documents.js) — there is at most one per cv-chat session, and at
// most MAX_UNPAID_CVS (1) unpaid across a user's whole account at a time.
//
// Actions:
//   'list'    -> { unpaidCount, paidCount, maxUnpaid, cvPriceBirr,
//                  cvCtSettlement, cvs: [...] }
//   'get'     (cvId required) -> { status, pdfBase64, templateId, fullName,
//                  filename } — lets the case's Download button hand back
//                  the already-rendered PDF without going through cv-chat.
//   'delete'  (cvId required) -> removes a 'paid' CV from the case. An
//                  'unpaid' one can't be removed this way (same rule as
//                  letters) — it still owes money/blocks chat, so it can
//                  only be cleared by paying or settling it.

const { getDb, authenticate, errorResponse } = require('./lib/ai-billing');
const { CV_PRICE_BIRR, CV_CT_SETTLEMENT, MAX_UNPAID_CVS } = require('./lib/cv-documents');

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { userId, sessionToken, action, cvId } = body;

  try {
    const db = await getDb();
    await authenticate(db, userId, sessionToken);
    const col = db.collection('cv_documents');

    if (action === 'get') {
      if (!cvId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'cvId is required.' }) };
      }
      const doc = await col.findOne({ _id: cvId, userId });
      if (!doc) {
        return { statusCode: 404, body: JSON.stringify({ error: 'CV not found.' }) };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          success: true,
          cvId: doc._id,
          status: doc.status,
          pdfBase64: doc.status === 'paid' ? (doc.pdfBase64 || null) : null,
          templateId: doc.templateId || 'default',
          fullName: doc.fullName || null,
          filename: doc.filename || 'CV_Final.pdf'
        })
      };
    }

    if (action === 'delete') {
      if (!cvId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'cvId is required.' }) };
      }
      const result = await col.deleteOne({ _id: cvId, userId, status: 'paid' });
      if (result.deletedCount === 0) {
        const existing = await col.findOne({ _id: cvId, userId });
        if (existing && existing.status === 'unpaid') {
          return { statusCode: 409, body: JSON.stringify({ error: 'This CV is still unpaid and can\'t be removed yet — pay for it or settle it with CT first.' }) };
        }
        return { statusCode: 404, body: JSON.stringify({ error: 'CV not found.' }) };
      }
      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    }

    // ── default: 'list' ──────────────────────────────────────────────────
    const docs = await col
      .find({ userId, status: { $in: ['unpaid', 'paid'] } })
      .sort({ createdAt: 1 })
      .toArray();

    const unpaidCount = docs.filter(d => d.status === 'unpaid').length;
    const paidCount   = docs.filter(d => d.status === 'paid').length;

    const pendingPaymentsCol = db.collection('pending_payments');
    const pendingCvPayments = await pendingPaymentsCol
      .find({ userId, status: 'pending', purpose: 'cv_single' })
      .toArray();
    const pendingByCvId = {};
    pendingCvPayments.forEach(p => { pendingByCvId[p.cvId] = p; });

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        unpaidCount,
        paidCount,
        maxUnpaid: MAX_UNPAID_CVS,
        cvPriceBirr: CV_PRICE_BIRR,
        cvCtSettlement: CV_CT_SETTLEMENT,
        cvs: docs.map(d => {
          const pending = pendingByCvId[d._id];
          return {
            cvId:        d._id,
            status:      d.status,
            createdAt:   d.createdAt,
            paidAt:      d.paidAt || null,
            cvName:      d.fullName ? `${String(d.fullName).trim().split(/\s+/)[0]}_CV` : 'My_CV',
            hasPendingPayment: !!pending,
            pendingId: pending ? pending._id.toString() : null,
            pendingSubmittedAt: pending ? pending.submittedAt : null,
            pendingCanReport: pending ? (Date.now() - new Date(pending.submittedAt).getTime() >= 30 * 60 * 1000 && !pending.reported) : false
          };
        })
      })
    };

  } catch (error) {
    return errorResponse(error, 'Unable to load your CVs right now.');
  }
};
