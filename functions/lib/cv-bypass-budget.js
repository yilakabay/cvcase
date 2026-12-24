// functions/lib/cv-bypass-budget.js
//
// An admin-settable, global cap on the total CT value of "pay-later" CVs
// that may be outstanding at once across ALL users — the 0-CT bypass build
// described in lib/cv-documents.js (one free, unpaid CV build per user,
// paid for or settled afterward). Without this cap, nothing stops an
// unbounded number of users from building a full CV for free and never
// paying; this lets the admin say "I'll carry at most X CT worth of unpaid
// CVs at a time."
//
// Model: a single document in `cv_bypass_budget` (_id: 'singleton') with
// { budgetTotal, budgetSpent, updatedAt }. budgetSpent counts up by
// CV_CT_SETTLEMENT (lib/cv-documents.js — the flat CT value of one unpaid
// CV) every time a brand-new unpaid CV is created under the bypass, and
// counts back down by the same amount the moment that CV is paid for or
// settled — see lib/cv-documents.js's markCvPaid/settleUnpaidCvsViaTokens,
// which call releaseBypassBudget() for any CV that was actually reserved
// against this budget. When budgetSpent reaches budgetTotal, the bypass
// gate in cv-chat.mjs stops granting new free builds — "closed" — until
// either a CT settlement frees up room again or the admin raises the cap.
//
// IMPORTANT — backward compatible by default: if the admin has never set a
// budget (no document exists yet), the bypass is UNLIMITED, exactly like
// before this feature existed. The cap only takes effect once the admin
// explicitly sets a budgetTotal from the admin panel.

const BUDGET_DOC_ID = 'singleton';

function serialize(doc) {
  if (!doc) return null;
  const budgetTotal = doc.budgetTotal || 0;
  const budgetSpent = doc.budgetSpent || 0;
  return {
    budgetTotal,
    budgetSpent,
    remaining: Math.max(0, budgetTotal - budgetSpent),
    updatedAt: doc.updatedAt || null
  };
}

// Returns null when no budget has ever been configured (unlimited bypass —
// original behavior), otherwise { budgetTotal, budgetSpent, remaining }.
async function getBypassBudgetStatus(db) {
  const doc = await db.collection('cv_bypass_budget').findOne({ _id: BUDGET_DOC_ID });
  return serialize(doc);
}

// Called from cv-chat.mjs's pre-flight gate, BEFORE letting a 0-balance turn
// through for free, so a user is never told "yes, build away" only to be
// blocked once the PDF is already finished. This is a plain read (not an
// atomic reservation) — the real, race-safe reservation happens at the
// moment the unpaid cv_documents doc is actually created, in
// reserveBypassBudget() below. A tiny race between this check and that
// reservation (two users starting at the exact same instant with exactly
// one slot left) is an accepted rare edge case, same as elsewhere in this
// codebase — not worth blocking a user's in-progress build over.
async function hasBypassBudgetRoom(db, amount) {
  const status = await getBypassBudgetStatus(db);
  if (!status) return true; // never configured — unlimited
  return status.remaining >= amount;
}

// Atomically reserves `amount` CT against the configured budget, for the
// one moment a brand-new unpaid CV document is created (see
// lib/cv-documents.js's upsertCvDocument). Returns:
//   { reserved: true,  tracked: false } — no budget ever configured
//                                          (unlimited); nothing to release later.
//   { reserved: true,  tracked: true  } — reserved against a real budget;
//                                          MUST be released when this CV is paid.
//   { reserved: false, tracked: true  } — a budget is configured and has no
//                                          room left (lost a tiny race against
//                                          the peek above, or the cap was
//                                          lowered in between) — the CV is
//                                          still allowed to finish (it's
//                                          already built by this point), just
//                                          not tracked against the budget.
async function reserveBypassBudget(db, amount) {
  const col = db.collection('cv_bypass_budget');
  const exists = await col.findOne({ _id: BUDGET_DOC_ID });
  if (!exists) return { reserved: true, tracked: false };

  const res = await col.findOneAndUpdate(
    { _id: BUDGET_DOC_ID, $expr: { $lte: [{ $add: [{ $ifNull: ['$budgetSpent', 0] }, amount] }, '$budgetTotal'] } },
    { $inc: { budgetSpent: amount }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' }
  );
  const doc = (res && Object.prototype.hasOwnProperty.call(res, 'value')) ? res.value : res;
  return { reserved: !!doc, tracked: true };
}

// Frees up `amount` CT of budget the moment a previously-reserved unpaid CV
// is paid for or settled — only ever called when the CV's own
// bypassBudgetReserved flag says a reservation actually happened.
async function releaseBypassBudget(db, amount) {
  await db.collection('cv_bypass_budget').updateOne(
    { _id: BUDGET_DOC_ID },
    [{ $set: {
        budgetSpent: { $max: [0, { $subtract: [{ $ifNull: ['$budgetSpent', 0] }, amount] }] },
        updatedAt: '$$NOW'
      } }]
  );
}

// Admin action: set (or change) the total budget. Creates the document on
// first use — from that point on the cap is enforced; budgetSpent is only
// ever initialized to 0 on first creation, never reset by a later update,
// so raising/lowering the cap doesn't disturb CVs already reserved against it.
async function setBypassBudgetTotal(db, budgetTotal) {
  await db.collection('cv_bypass_budget').updateOne(
    { _id: BUDGET_DOC_ID },
    { $setOnInsert: { budgetSpent: 0 }, $set: { budgetTotal, updatedAt: new Date() } },
    { upsert: true }
  );
  return getBypassBudgetStatus(db);
}

module.exports = {
  getBypassBudgetStatus, hasBypassBudgetRoom, reserveBypassBudget,
  releaseBypassBudget, setBypassBudgetTotal
};
