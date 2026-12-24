// functions/lib/cv-documents.js
//
// Mirrors lib/letters.js's pay-per-document model, for the CV builder
// (cv-chat.mjs) instead of the letter generator. Deliberately stricter than
// letters in two ways, both explicit product decisions:
//
//   1. Only ONE unpaid CV is ever allowed per user at a time (MAX_UNPAID_CVS
//      = 1, vs. letters' 3) — a full CV build is far more AI-expensive than
//      a one-shot letter.
//   2. While that one unpaid CV exists, cv-chat.mjs blocks EVERY cv-chat
//      turn for that user — not just downloading, and not just that one
//      session — including trying to edit the very session that produced
//      it. The user must pay (CV_PRICE_BIRR) or settle via any CT package
//      top-up (CV_CT_SETTLEMENT) before doing anything else CV-related,
//      anywhere. See cv-chat.mjs's pre-flight check.
//
// A CV document is tied 1:1 to a cv-chat `sessionId` (one CV per session,
// unlike letters which can have several per user) — see `_id: sessionId`
// below. finalize_pdf upserts this same doc on every re-render within a
// session (first render creates it, every edit after just updates it),
// which is what makes "pay once per CV, free edits after as long as you
// have CT" work: status is only ever set on insert or by a payment/
// settlement path, never touched by a content update.
//
//   { _id: sessionId, userId, status: 'unpaid'|'paid', createdAt, paidAt,
//     paidVia, pdfBase64, templateId, contentJson, fullName, filename,
//     updatedAt }
//
// A normal, fully CT-billed build (balance was never 0 at finalize time)
// still gets one of these documents, created directly as status: 'paid' —
// there's nothing owed, but the CV still needs somewhere to live so the
// case UI and "download later" both work the same way for every CV,
// bypass-built or not. See cv-chat.mjs's finalize_pdf handling.

const crypto = require('crypto');
const { reserveBypassBudget, releaseBypassBudget } = require('./cv-bypass-budget');

const MAX_UNPAID_CVS   = 1;
const CV_PRICE_BIRR    = 199;
// Same ~2,500 CT-per-birr rate letters already use for settlement
// (LETTER_CT_SETTLEMENT = 12500 for a 5 birr letter), scaled up for CV_PRICE_BIRR:
// 199 birr * ~2512 CT/birr ≈ 500,000 CT, given as a flat round number.
const CV_CT_SETTLEMENT = 500000;

async function countUnpaidCvs(db, userId) {
  return db.collection('cv_documents').countDocuments({ userId, status: 'unpaid' });
}

// Finds the CV document belonging to one specific cv-chat session, if any.
async function getCvDocumentForSession(db, userId, sessionId) {
  if (!sessionId) return null;
  return db.collection('cv_documents').findOne({ _id: sessionId, userId });
}

// Called from cv-chat.mjs's finalize_pdf handling on every render (first one
// or a later edit). `startedUnpaid` is true only the very first time this
// session's CV is created AND the build is happening under the 0-CT bypass
// (see cv-chat.mjs) — every later call for the same session is just a
// content/PDF update and never touches `status`, regardless of the user's
// balance at that moment (re-renders after the first always require real CT
// to even reach this point — see cv-chat.mjs's bypass-eligibility check).
async function upsertCvDocument(db, userId, sessionId, { pdfBase64, templateId, contentJson, fullName, filename, startedUnpaid }) {
  const col = db.collection('cv_documents');
  const existing = await col.findOne({ _id: sessionId, userId });
  const now = new Date();
  if (existing) {
    await col.updateOne(
      { _id: sessionId, userId },
      { $set: { pdfBase64, templateId: templateId || existing.templateId || 'default', contentJson, fullName: fullName || existing.fullName || null, filename, updatedAt: now } }
    );
    return { status: existing.status, created: false };
  }
  const status = startedUnpaid ? 'unpaid' : 'paid';

  // Only a brand-new unpaid CV (the 0-CT bypass) counts against the global
  // pay-later budget (lib/cv-bypass-budget.js) — a normally-paid build owes
  // nothing and never touches it. The reservation flag recorded here is
  // what tells markCvPaid/settleUnpaidCvsViaTokens below whether to release
  // this CV's CV_CT_SETTLEMENT back onto the budget once it's paid.
  let bypassBudgetReserved = false;
  if (status === 'unpaid') {
    const reservation = await reserveBypassBudget(db, CV_CT_SETTLEMENT);
    bypassBudgetReserved = reservation.tracked && reservation.reserved;
  }

  await col.insertOne({
    _id: sessionId,
    userId,
    status,
    createdAt: now,
    updatedAt: now,
    paidAt: status === 'paid' ? now : null,
    paidVia: status === 'paid' ? 'ct_build' : null,
    bypassBudgetReserved,
    pdfBase64, templateId: templateId || 'default', contentJson,
    fullName: fullName || null, filename
  });
  return { status, created: true };
}

// Case badge counts, same meaning as letters' getCaseCounts: red = unpaid
// (needs payment), blue = paid (nothing owed, ready to download).
async function getCvCaseCounts(db, userId) {
  const col = db.collection('cv_documents');
  const [unpaid, paid] = await Promise.all([
    col.countDocuments({ userId, status: 'unpaid' }),
    col.countDocuments({ userId, status: 'paid' })
  ]);
  return { unpaid, paid };
}

// Called when a direct single-CV (CV_PRICE_BIRR) payment is verified.
async function markCvPaid(db, cvId, pendingPaymentId) {
  const col = db.collection('cv_documents');
  const usersCol = db.collection('users');
  const doc = await col.findOne({ _id: cvId, status: 'unpaid' });
  if (!doc) return false;
  const result = await col.updateOne(
    { _id: cvId, status: 'unpaid' },
    { $set: { status: 'paid', paidAt: new Date(), paidVia: 'single_payment', pendingPaymentId: pendingPaymentId || null } }
  );
  if (result.modifiedCount > 0) {
    if (doc.bypassBudgetReserved) {
      // This CV is paid for now — free up the CT it was holding against the
      // global pay-later budget for the next user's free bypass.
      await releaseBypassBudget(db, CV_CT_SETTLEMENT);
    }

    // Paying CV_PRICE_BIRR in cash settles the whole debt outright. If the
    // user had already put some CT toward it (cvPartialCreditCt, built up
    // via settleUnpaidCvsViaTokens from an earlier top-up/grant that wasn't
    // quite enough to fully unlock it), that CT is no longer owed against
    // anything — without this, it would sit stranded in cvPartialCreditCt
    // forever: settleUnpaidCvsViaTokens only ever looks at 'unpaid' CVs, so
    // once this one flips to 'paid' nothing would ever consume or return
    // it, and the user would have effectively paid twice.
    const user = await usersCol.findOne({ phoneNumber: doc.userId });
    const existingCredit = Math.max(0, Number(user && user.cvPartialCreditCt) || 0);
    if (existingCredit > 0) {
      await usersCol.updateOne(
        { phoneNumber: doc.userId },
        [{ $set: {
            tokens: { $add: [{ $ifNull: ['$tokens', 0] }, existingCredit] },
            cvPartialCreditCt: 0
          } }]
      );
      await usersCol.updateOne({ phoneNumber: doc.userId }, { $push: { notifications: {
        id: crypto.randomUUID(), read: false, type: 'cv_partial_credit_refunded',
        tokens: existingCredit, amount: null, createdAt: new Date()
      } } });
    }
  }
  return result.modifiedCount > 0;
}

// Mirrors settleUnpaidLettersViaTokens, but capped at MAX_UNPAID_CVS=1 so
// there is at most one to unlock. Kept as a loop over "unpaid docs" for
// structural symmetry with the letters version (and in case the cap is ever
// raised later) rather than hand-special-cased for exactly one.
async function settleUnpaidCvsViaTokens(db, userId, grantedCt) {
  const col = db.collection('cv_documents');
  const usersCol = db.collection('users');
  const granted = Math.max(0, Number(grantedCt) || 0);

  const unpaid = await col.find({ userId, status: 'unpaid' }).sort({ createdAt: 1 }).toArray();
  if (!unpaid.length || granted <= 0) return { count: 0, ctDeducted: 0, cvsStillUnpaid: unpaid.length, ctNeededForNext: 0 };

  const user = await usersCol.findOne({ phoneNumber: userId });
  const existingCredit = Math.max(0, Number(user && user.cvPartialCreditCt) || 0);

  const maxDebt = unpaid.length * CV_CT_SETTLEMENT;
  const remainingDebt = Math.max(0, maxDebt - existingCredit);
  const ctDeducted = Math.min(granted, remainingDebt);

  const creditPool = existingCredit + ctDeducted;
  const cvsToUnlock = Math.min(unpaid.length, Math.floor(creditPool / CV_CT_SETTLEMENT));
  const newPartialCredit = creditPool - cvsToUnlock * CV_CT_SETTLEMENT;

  if (cvsToUnlock > 0) {
    const toSettle = unpaid.slice(0, cvsToUnlock);
    const toUnlock = toSettle.map(c => c._id);
    await col.updateMany(
      { _id: { $in: toUnlock } },
      { $set: { status: 'paid', paidAt: new Date(), paidVia: 'token_settlement' } }
    );
    // Same release as markCvPaid, once per CV that was actually reserved
    // against the global pay-later budget.
    const reservedCount = toSettle.filter(c => c.bypassBudgetReserved).length;
    for (let i = 0; i < reservedCount; i++) {
      await releaseBypassBudget(db, CV_CT_SETTLEMENT);
    }
  }
  await usersCol.updateOne({ phoneNumber: userId }, { $set: { cvPartialCreditCt: newPartialCredit } });

  const cvsStillUnpaid = unpaid.length - cvsToUnlock;
  const ctNeededForNext = cvsStillUnpaid > 0 ? (CV_CT_SETTLEMENT - newPartialCredit) : 0;
  return { count: cvsToUnlock, ctDeducted, cvsStillUnpaid, ctNeededForNext };
}

module.exports = {
  MAX_UNPAID_CVS, CV_PRICE_BIRR, CV_CT_SETTLEMENT,
  countUnpaidCvs, getCvDocumentForSession, upsertCvDocument, getCvCaseCounts,
  markCvPaid, settleUnpaidCvsViaTokens
};
