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
// A normal, CT-billed letter is downloadable immediately and never gets a
// `letters` doc on its own (see the file comment above) — but the user can
// choose to explicitly keep one in the case too (the "Save" button next to
// Download), so it survives a reload instead of only existing in that one
// page's memory. Capped the same way the free-bypass slots are, so the case
// never grows unbounded: MAX_UNPAID_LETTERS (locked, red) + MAX_SAVED_LETTERS
// (already paid, blue) = 6 letters max sitting in the case at once. These
// saved letters get `source: 'saved'` and start life already `status: 'paid'`
// (there's nothing to pay for — the CT was already spent generating it) —
// unlike a bypass letter, which starts `'unpaid'` and only reaches `'paid'`
// once actually paid for or settled.
const MAX_SAVED_LETTERS    = 3;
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

// Called from manage-letters.js's 'save' action — the case's "Save" button
// shown next to Download for a normal, CT-billed letter that was never a
// free-bypass generation and so has no `letters` doc yet. Unlike a bypass
// letter, there's nothing to pay here: the CT was already spent generating
// it, so it's inserted directly as `status: 'paid'`. Capped at
// MAX_SAVED_LETTERS regardless of how many (if any) unpaid/paid bypass
// letters the user separately has — that's a different slot, gated by
// MAX_UNPAID_LETTERS instead. Returns { full: true } without inserting
// anything once the cap is hit, so the caller can tell the user their case
// is full rather than silently failing.
async function saveLetterToCase(db, userId, { letterText, letterHtml, templateId, fullName, company, jobId }) {
  const col = db.collection('letters');
  const savedCount = await col.countDocuments({ userId, source: 'saved' });
  if (savedCount >= MAX_SAVED_LETTERS) return { full: true };

  const letterId = require('crypto').randomUUID();
  await col.insertOne({
    _id: letterId,
    userId,
    jobId: jobId || null,
    status: 'paid',
    source: 'saved',
    createdAt: new Date(),
    paidAt: new Date(),
    paidVia: 'ct_generation',
    letterText: letterText || '',
    letterHtml: (typeof letterHtml === 'string' && letterHtml.trim()) ? letterHtml : null,
    templateId: templateId || 'default',
    fullName: fullName || null,
    company: company || null
  });
  return { full: false, letterId };
}

// Called whenever a CT package purchase is verified (auto SMS-match or
// manual admin verify) — BEFORE crediting the pack's tokens to the user.
// Marks every currently-unpaid letter as paid and returns how much CT that
// consumes, so the caller can credit (pack.tokens - ctDeducted), floored at
// 0, and tell the user why their credited amount was reduced.
// Whenever a user with unpaid bypass letters receives CT (any source: a
// package purchase, an admin grant, ...), ALL of the newly credited CT is
// diverted toward paying off that letter debt first — never partially
// applied and partially left spendable while letters are still outstanding.
// Each letter costs LETTER_CT_SETTLEMENT; a grant smaller than that doesn't
// unlock anything by itself, but still gets fully deducted and remembered as
// progress (on the user doc's `letterPartialCreditCt` field) so the next
// top-up picks up where this one left off instead of the user needing to
// hit the full amount in one grant. Example with 2 unpaid letters
// (LETTER_CT_SETTLEMENT = 12,500, so 25,000 owed in total):
//   grant 12,500 -> unlocks 1, 0 left over, 1 letter still locked
//   grant 20,000 -> unlocks 1 (12,500), 7,500 carried forward, needs 5,000 more
//   grant 10,000 -> unlocks 0, 10,000 carried forward, needs 2,500 more
// Only the amount actually needed to clear the remaining debt is ever taken
// from a grant — once every unpaid letter is covered, anything left over
// stays as normal spendable CT rather than being swallowed too.
async function settleUnpaidLettersViaTokens(db, userId, grantedCt) {
  const col = db.collection('letters');
  const usersCol = db.collection('users');
  const granted = Math.max(0, Number(grantedCt) || 0);

  const unpaid = await col.find({ userId, status: 'unpaid' }).sort({ createdAt: 1 }).toArray();
  if (!unpaid.length || granted <= 0) return { count: 0, ctDeducted: 0, lettersStillUnpaid: unpaid.length, ctNeededForNext: 0 };

  const user = await usersCol.findOne({ phoneNumber: userId });
  const existingCredit = Math.max(0, Number(user && user.letterPartialCreditCt) || 0);

  const maxDebt = unpaid.length * LETTER_CT_SETTLEMENT;
  const remainingDebt = Math.max(0, maxDebt - existingCredit);
  const ctDeducted = Math.min(granted, remainingDebt); // never take more than is actually owed

  const creditPool = existingCredit + ctDeducted;
  const lettersToUnlock = Math.min(unpaid.length, Math.floor(creditPool / LETTER_CT_SETTLEMENT));
  const newPartialCredit = creditPool - lettersToUnlock * LETTER_CT_SETTLEMENT;

  if (lettersToUnlock > 0) {
    const toUnlock = unpaid.slice(0, lettersToUnlock).map(l => l._id); // oldest first
    await col.updateMany(
      { _id: { $in: toUnlock } },
      { $set: { status: 'paid', paidAt: new Date(), paidVia: 'token_settlement' } }
    );
  }
  await usersCol.updateOne({ phoneNumber: userId }, { $set: { letterPartialCreditCt: newPartialCredit } });

  const lettersStillUnpaid = unpaid.length - lettersToUnlock;
  const ctNeededForNext = lettersStillUnpaid > 0 ? (LETTER_CT_SETTLEMENT - newPartialCredit) : 0;
  return { count: lettersToUnlock, ctDeducted, lettersStillUnpaid, ctNeededForNext };
}

// Called when a direct single-letter (LETTER_PRICE_BIRR) payment is verified.
async function markLetterPaid(db, letterId, pendingPaymentId) {
  const col = db.collection('letters');
  const usersCol = db.collection('users');
  const doc = await col.findOne({ _id: letterId, status: 'unpaid' });
  if (!doc) return false;
  const result = await col.updateOne(
    { _id: letterId, status: 'unpaid' },
    { $set: { status: 'paid', paidAt: new Date(), paidVia: 'single_payment', pendingPaymentId: pendingPaymentId || null } }
  );
  if (result.modifiedCount > 0) {
    // Paying LETTER_PRICE_BIRR in cash settles the debt outright. If the
    // user had already put some CT toward it (letterPartialCreditCt, built
    // up via settleUnpaidLettersViaTokens from an earlier top-up/grant that
    // wasn't quite enough to fully unlock it), that CT is no longer owed
    // against anything — refund it back into their spendable balance
    // instead of leaving it stranded forever (settleUnpaidLettersViaTokens
    // only ever looks at 'unpaid' letters, so once this one is 'paid'
    // nothing would otherwise consume or return that credit, and the user
    // would have effectively paid twice). Mirrors the identical fix in
    // lib/cv-documents.js's markCvPaid.
    const user = await usersCol.findOne({ phoneNumber: doc.userId });
    const existingCredit = Math.max(0, Number(user && user.letterPartialCreditCt) || 0);
    if (existingCredit > 0) {
      const crypto = require('crypto');
      await usersCol.updateOne(
        { phoneNumber: doc.userId },
        [{ $set: {
            tokens: { $add: [{ $ifNull: ['$tokens', 0] }, existingCredit] },
            letterPartialCreditCt: 0
          } }]
      );
      await usersCol.updateOne({ phoneNumber: doc.userId }, { $push: { notifications: {
        id: crypto.randomUUID(), read: false, type: 'letter_partial_credit_refunded',
        tokens: existingCredit, amount: null, createdAt: new Date()
      } } });
    }
  }
  return result.modifiedCount > 0;
}

// Called from manage-letters.js's 'update-content' action, when the user
// edits a saved (unpaid or paid) letter from the case — picks a different
// template and/or changes the text, then taps "Save changes". Deliberately
// does NOT touch `status`: editing a paid letter's wording doesn't make it
// unpaid again, and editing an unpaid one doesn't pay for it either.
async function updateLetterContent(db, letterId, userId, { letterText, letterHtml, templateId }) {
  const col = db.collection('letters');
  const update = { $set: { updatedAt: new Date() } };
  if (typeof letterText === 'string' && letterText.trim()) update.$set.letterText = letterText;
  // letterHtml carries bold/italic formatting made in the editor — without
  // saving it too, reopening a saved letter via the case's Edit button had
  // nothing but the flattened plain text to restore, silently losing any
  // bold/italic the user had applied. Saved alongside letterText, not in
  // place of it, since letterText is still what every plain-text path
  // (extractCompanyName, the AI's own re-reads, etc.) relies on.
  if (typeof letterHtml === 'string' && letterHtml.trim()) update.$set.letterHtml = letterHtml;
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
  MAX_UNPAID_LETTERS, MAX_SAVED_LETTERS, LETTER_PRICE_BIRR, LETTER_CT_SETTLEMENT,
  countUnpaidLetters, getCaseCounts, settleUnpaidLettersViaTokens, markLetterPaid,
  updateLetterContent, saveLetterToCase, extractCompanyName, firstNameFrom
};
