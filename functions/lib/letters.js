// functions/lib/letters.js
//
// Shared constants + helpers for the "pay-per-letter" flow: a user with 0 CT
// can still generate up to MAX_UNPAID_LETTERS application letters for free
// (see generate-letter.js/generate-letter-background.js), but can't download
// (or send to the Telegram bot) any of them until it's paid for — either
// directly (LETTER_PRICE_BIRR per letter, verified the same way a CT top-up
// payment is: SMS auto-match via receive-sms.js, or manual admin-verify.js
// review after a 30-minute "Report" from the user, both reusing
// process-payment.js's existing pending_payments flow), or indirectly by
// buying ANY CT package — which settles every outstanding unpaid letter by
// deducting LETTER_CT_SETTLEMENT CT each from the tokens just credited (see
// receive-sms.js's verifyPendingPayment / admin-verify.js's verify-one).
//
// Each such letter lives in its own `letters` collection document:
//   { _id, userId, jobId, status: 'unpaid'|'paid'|'downloaded',
//     createdAt, paidAt, pendingPaymentId }
// Only letters generated under the 0-CT bypass ever get one of these — a
// normal, CT-billed letter generation has nothing to track here at all and
// is downloadable immediately, exactly as before this feature existed.

const MAX_UNPAID_LETTERS   = 3;
const LETTER_PRICE_BIRR    = 5;
// Flat CT amount deducted per unpaid letter when the user clears their case
// by buying a CT package instead of paying per-letter. Not derived from any
// one pack's own birr-per-CT rate (those rates differ pack to pack — see
// lib/packs.js) — a fixed, simple number close to the cheapest pack's rate
// (250,000 CT / 99 birr ≈ 2,525 CT per birr × 5 birr ≈ 12,626, rounded down).
const LETTER_CT_SETTLEMENT = 12500;

// Pulls the company name the AI placed on its own line in the generated
// letter (see generate-letter-background.js's prompt, instruction #3 — the
// line right before the fixed "Subject: ..." line). The AI is explicitly
// told to omit that line entirely when it can't tell the company from the
// job description, so this returns null in that case rather than guessing.
function extractCompanyName(letterText) {
  if (!letterText || typeof letterText !== 'string') return null;
  const lines = letterText.split('\n').map(l => l.trim());
  const subjectIdx = lines.findIndex(l => /^subject:/i.test(l));
  if (subjectIdx <= 0) return null;
  const candidate = lines[subjectIdx - 1];
  if (!candidate) return null;
  // Guard against the "company name genuinely cannot be determined" case,
  // where the next non-empty line above Subject is actually the Date (header
  // block) or a greeting, not a company name.
  if (/^dear\s/i.test(candidate)) return null;
  if (candidate.length > 80) return null;
  return candidate;
}

// First name only, for the "{FirstName}_Letter" label shown in the case —
// falls back to a generic label if a name was never given.
function firstNameFrom(fullName) {
  if (!fullName || typeof fullName !== 'string') return null;
  const first = fullName.trim().split(/\s+/)[0];
  return first || null;
}

async function countUnpaidLetters(db, userId) {
  return db.collection('letters').countDocuments({ userId, status: 'unpaid' });
}

// Case badge counts: red = unpaid (needs payment), blue = paid but not yet
// downloaded (payment cleared, just waiting for the user to come get it).
async function getCaseCounts(db, userId) {
  const col = db.collection('letters');
  const [unpaid, paid] = await Promise.all([
    col.countDocuments({ userId, status: 'unpaid' }),
    col.countDocuments({ userId, status: 'paid' })
  ]);
  return { unpaid, paid };
}

// Called whenever a CT package purchase is verified (auto SMS-match or
// manual admin verify) — BEFORE crediting the pack's tokens to the user.
// Marks every currently-unpaid letter as paid and returns how much CT that
// consumes, so the caller can credit (pack.tokens - ctDeducted), floored at
// 0, and tell the user why their credited amount was reduced.
async function settleUnpaidLettersViaTokens(db, userId) {
  const col = db.collection('letters');
  const unpaid = await col.find({ userId, status: 'unpaid' }).toArray();
  if (!unpaid.length) return { count: 0, ctDeducted: 0 };
  await col.updateMany(
    { _id: { $in: unpaid.map(l => l._id) } },
    { $set: { status: 'paid', paidAt: new Date(), paidVia: 'token_settlement' } }
  );
  return { count: unpaid.length, ctDeducted: unpaid.length * LETTER_CT_SETTLEMENT };
}

// Called when a direct single-letter (LETTER_PRICE_BIRR) payment is verified.
async function markLetterPaid(db, letterId, pendingPaymentId) {
  const col = db.collection('letters');
  const result = await col.updateOne(
    { _id: letterId, status: 'unpaid' },
    { $set: { status: 'paid', paidAt: new Date(), paidVia: 'single_payment', pendingPaymentId: pendingPaymentId || null } }
  );
  return result.modifiedCount > 0;
}

// Called from manage-letters.js's 'update-content' action, when the user
// edits a saved (unpaid or paid) letter from the case — picks a different
// template and/or changes the text, then taps "Save changes". Deliberately
// does NOT touch `status`: editing a paid letter's wording doesn't make it
// unpaid again, and editing an unpaid one doesn't pay for it either.
async function updateLetterContent(db, letterId, userId, { letterText, templateId }) {
  const col = db.collection('letters');
  const update = { $set: { updatedAt: new Date() } };
  if (typeof letterText === 'string' && letterText.trim()) update.$set.letterText = letterText;
  if (typeof templateId === 'string' && templateId.trim()) update.$set.templateId = templateId;
  const result = await col.findOneAndUpdate(
    { _id: letterId, userId },
    update,
    { returnDocument: 'after' }
  );
  // mongodb driver v5's findOneAndUpdate wraps the doc as { value, ok } —
  // value is null when nothing matched (wrong user/letterId).
  return result ? result.value : null;
}

module.exports = {
  MAX_UNPAID_LETTERS, LETTER_PRICE_BIRR, LETTER_CT_SETTLEMENT,
  countUnpaidLetters, getCaseCounts, settleUnpaidLettersViaTokens, markLetterPaid,
  updateLetterContent, extractCompanyName, firstNameFrom
};
