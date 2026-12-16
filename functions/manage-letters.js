// functions/manage-letters.js
// POST body: { userId, sessionToken, action, letterId? }
//
// Backs the "case" icon (letter-generation page + main app page): lists the
// user's unpaid/paid-not-downloaded bypass letters so the UI can draw the
// red (unpaid) and blue (paid) bubble counts, and lets the client mark a
// letter 'downloaded' once the PDF actually leaves the browser (so a paid
// letter's blue bubble clears after it's been picked up, the same way an
// unpaid one clears when paid).
//
// Actions:
//   'list'            -> { unpaidCount, paidCount, letters: [...] }
//   'mark-downloaded'  (letterId required) -> marks one paid letter 'downloaded'
//   'get'             (letterId required) -> { letterText, letterHtml, templateId, status }
//                      — lets the "Edit" button in the case re-open a saved
//                      letter in the full Letter-tab editor (template strip,
//                      text edits) exactly as a fresh letter would be.
//                      letterHtml (when saved) carries bold/italic made in
//                      the editor; null for a letter never formatted yet.
//   'update-content'  (letterId, letterText, letterHtml?, templateId required)
//                      -> saves the user's edits back onto the same letter
//                      doc, without touching its paid/unpaid status —
//                      reached from the editor's "Save changes" button
//                      (shown instead of "Download" while editing a case
//                      letter). letterHtml is saved alongside letterText so
//                      bold/italic survives being reopened later.
//   'delete'          (letterId required) -> removes one letter the user no
//                      longer wants to keep in the case. Only allowed once
//                      it's 'paid' or 'downloaded' — an 'unpaid' letter still
//                      owes money (it already used one of the user's 3 free
//                      bypass slots), so it can't be deleted out from under
//                      that, only paid off or settled via CT like any other.
//   'save'            (letterText, letterHtml?, templateId, fullName?,
//                      company?, jobId? ) -> explicitly keeps a normal,
//                      CT-billed letter in the case (the "Save" button shown
//                      next to Download for a letter that isn't a 0-CT
//                      bypass generation and so has no `letters` doc yet).
//                      Nothing to pay here — the CT was already spent
//                      generating it — so it's inserted straight to
//                      'paid'. Capped at MAX_SAVED_LETTERS; past that,
//                      returns { full: true } instead of saving.
//
// A letter here either came from a 0-CT bypass generation (see
// generate-letter-background.js) or was explicitly kept via the 'save'
// action above — a normal, CT-billed letter the user never chose to save
// has no `letters` doc and isn't covered by (or gated on) any of this.

const { getDb, authenticate, errorResponse } = require('./lib/ai-billing');
const { LETTER_PRICE_BIRR, LETTER_CT_SETTLEMENT, MAX_UNPAID_LETTERS, MAX_SAVED_LETTERS, updateLetterContent, saveLetterToCase, extractCompanyName, firstNameFrom } = require('./lib/letters');

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { userId, sessionToken, action, letterId, letterText, letterHtml, templateId, fullName, company, jobId } = body;

  try {
    const db = await getDb();
    const user = await authenticate(db, userId, sessionToken);
    const col = db.collection('letters');

    if (action === 'mark-downloaded') {
      if (!letterId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'letterId is required.' }) };
      }
      await col.updateOne(
        { _id: letterId, userId, status: 'paid' },
        { $set: { status: 'downloaded', downloadedAt: new Date() } }
      );
      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    }

    if (action === 'delete') {
      if (!letterId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'letterId is required.' }) };
      }
      const result = await col.deleteOne({ _id: letterId, userId, status: { $in: ['paid', 'downloaded'] } });
      if (result.deletedCount === 0) {
        // Either it doesn't exist, belongs to someone else, or is still
        // 'unpaid' — tell the client which, so it can show the right
        // message instead of a silent no-op.
        const existing = await col.findOne({ _id: letterId, userId });
        if (existing && existing.status === 'unpaid') {
          return { statusCode: 409, body: JSON.stringify({ error: 'This letter is still unpaid and can\'t be removed yet — pay for it or settle it with CT first.' }) };
        }
        return { statusCode: 404, body: JSON.stringify({ error: 'Letter not found.' }) };
      }
      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    }

    if (action === 'save') {
      if (!letterText || !letterText.trim()) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Nothing to save.' }) };
      }
      const result = await saveLetterToCase(db, userId, { letterText, letterHtml, templateId, fullName, company, jobId });
      if (result.full) {
        return { statusCode: 409, body: JSON.stringify({ error: `Your case is full (max ${MAX_SAVED_LETTERS} saved letters) — you can still download this one, just not save it. Remove a saved letter from your case first if you'd like to save this one instead.`, full: true }) };
      }
      return { statusCode: 200, body: JSON.stringify({ success: true, letterId: result.letterId }) };
    }

    if (action === 'get') {
      if (!letterId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'letterId is required.' }) };
      }
      const doc = await col.findOne({ _id: letterId, userId });
      if (!doc) {
        return { statusCode: 404, body: JSON.stringify({ error: 'Letter not found.' }) };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          success: true,
          letterId: doc._id,
          status: doc.status,
          letterText: doc.letterText || '',
          letterHtml: doc.letterHtml || null,
          templateId: doc.templateId || 'default',
          fullName: doc.fullName || null
        })
      };
    }

    if (action === 'update-content') {
      if (!letterId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'letterId is required.' }) };
      }
      if ((!letterText || !letterText.trim()) && (!templateId || !templateId.trim())) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Nothing to save.' }) };
      }
      const updated = await updateLetterContent(db, letterId, userId, { letterText, letterHtml, templateId });
      if (!updated) {
        return { statusCode: 404, body: JSON.stringify({ error: 'Letter not found.' }) };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          success: true,
          letterId: updated._id,
          status: updated.status,
          paid: updated.status === 'paid' || updated.status === 'downloaded'
        })
      };
    }

    // ── default: 'list' ──────────────────────────────────────────────────
    const docs = await col
      .find({ userId, status: { $in: ['unpaid', 'paid'] } })
      .sort({ createdAt: 1 })
      .toArray();

    const unpaidCount = docs.filter(d => d.status === 'unpaid').length;
    const paidCount   = docs.filter(d => d.status === 'paid').length;

    // A pending (awaiting verification) single-letter payment, if any —
    // lets the UI show "under review" on the right letter inside the case
    // instead of the Pay/Packages toggle, same pattern as a CT top-up.
    const pendingPaymentsCol = db.collection('pending_payments');
    const pendingLetterPayments = await pendingPaymentsCol
      .find({ userId, status: 'pending', purpose: 'letter_single' })
      .toArray();
    const pendingByLetterId = {};
    pendingLetterPayments.forEach(p => { pendingByLetterId[p.letterId] = p; });

    return {
      statusCode: 200,
      body: JSON.stringify({
        success: true,
        unpaidCount,
        paidCount,
        maxUnpaid: MAX_UNPAID_LETTERS,
        maxSaved: MAX_SAVED_LETTERS,
        savedCount: docs.filter(d => d.source === 'saved').length,
        letterPriceBirr: LETTER_PRICE_BIRR,
        letterCtSettlement: LETTER_CT_SETTLEMENT,
        letters: docs.map(d => {
          const pending = pendingByLetterId[d._id];
          const firstName = firstNameFrom(d.fullName);
          return {
            letterId:    d._id,
            jobId:       d.jobId,
            status:      d.status,
            createdAt:   d.createdAt,
            paidAt:      d.paidAt || null,
            // "{FirstName}_Letter" per-letter label, falling back to a
            // generic one for letters generated before this was tracked.
            letterName:  firstName ? `${firstName}_Letter` : 'My_Letter',
            // Prefer the company snapshotted at generation time (a known
            // fact, from the job listing this letter was started from —
            // see generate-letter-background.js) — only fall back to
            // reparsing the AI's own letter text when that wasn't
            // available (a letter built from pasted/free-text job
            // description with no selected job listing).
            companyName: d.company || extractCompanyName(d.letterText) || null,
            hasPendingPayment: !!pending,
            pendingId: pending ? pending._id.toString() : null,
            pendingSubmittedAt: pending ? pending.submittedAt : null,
            pendingCanReport: pending ? (Date.now() - new Date(pending.submittedAt).getTime() >= 30 * 60 * 1000 && !pending.reported) : false
          };
        })
      })
    };

  } catch (error) {
    return errorResponse(error, 'Unable to load your letters right now.');
  }
};
