// functions/admin-verify.js
// POST body: { token, action: 'list' | 'verify-one' | 'reject', pendingId?, amountIssue?, reason? }
//
// Manual review path — used when a payment wasn't auto-resolved by SMS
// detection within 30 minutes and the user clicked "Report" on it, or for
// any pending payment the admin wants to resolve directly.
//
// The user always picks a CT pack before paying (see lib/packs.js) — it is
// stored on the pending record as `chosenPlan` (field name kept for
// compatibility; it holds a pack id). This function NEVER credits a different
// pack than the one the user chose, regardless of how much they paid.
//
// 'verify-one' only works when the pending payment's amount actually covers
// the chosen pack's price. If it doesn't, there's nothing to verify — only
// 'reject' applies.
//
// 'reject' has two shapes:
//   - amountIssue: true  → valid when the amount doesn't cover the chosen
//     pack. Sends the standard "amount too low" message with a refund (or
//     tip) offered for the full amount.
//   - amountIssue: false/omitted → a free-text reason is required. No refund
//     is offered automatically — this covers every other rejection (admin
//     suspects the screenshot is fake, the payment never shows up on the
//     bank statement, chose Pro but paid less than Pro's price, etc). This
//     is a deliberate choice: offering an automatic refund on a payment the
//     admin doesn't actually trust would let a scammer collect money that
//     was never really sent.
//
// Matching is name + amount only, everywhere — no transaction ID is ever
// used for matching, only optionally stored on the pending record to block
// resubmission of the exact same payment.
//
// ── REVENUE MODEL (UPDATED) ──────────────────────────────────────────────
// Gross revenue (see admin-stats.js) now only ever counts a plan's TIER
// PRICE (49 for Basic, 79 for Pro) the moment it's verified — never the
// full amount paid. Any amount above the tier price ("excess") is NOT
// revenue yet. Instead it's written to a new `pending_revenue` collection
// as an outstanding balance. It only becomes real revenue if/when the user
// tips it (tip-payment.js) or uses it to upgrade to Pro
// (activate-pro-upgrade.js). If it's refunded instead (request-refund.js +
// manage-refunds.js), it's simply removed from pending_revenue with zero
// effect on revenue — because it was never counted as revenue in the first
// place.
//
// The same applies to a rejected payment where the admin explicitly flags
// "amount issue" (case: amount is genuine but too low to activate any
// plan) — that whole amount goes to pending_revenue too, since real money
// came in and the user might choose to tip it instead of asking for it
// back. A rejection for any OTHER reason (suspected fraud, etc.) does NOT
// touch pending_revenue at all — there's no refund/tip path for those.

const { MongoClient, ObjectId } = require('mongodb');
const { computeVerifyOutcome, creditTokens, MIN_PACK_PRICE, resolvePack, BANK_FEE_TOLERANCE_ETB, FEE_TOLERANT_METHODS } = require('./lib/packs');
const { LETTER_PRICE_BIRR, markLetterPaid, settleUnpaidLettersViaTokens } = require('./lib/letters');
const { CV_PRICE_BIRR, markCvPaid, settleUnpaidCvsViaTokens } = require('./lib/cv-documents');
const crypto = require('crypto');

const uri    = process.env.MONGODB_URI;
const client = new MongoClient(uri, { maxPoolSize: 10, minPoolSize: 1, maxIdleTimeMS: 30000 });

function verifyToken(token) {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const secret   = process.env.ADMIN_SECRET || 'cverve_admin_secret_change_me';
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  if (sig !== expected) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64').toString());
    if (Date.now() - data.ts > 24 * 60 * 60 * 1000) return false;
    return data.admin === true;
  } catch { return false; }
}

// notification.id can be supplied by the caller (so it can be pre-linked to
// a pending_revenue entry created in the same request); otherwise a fresh
// one is generated here, same as before.
async function writeNotification(usersCol, userId, notification) {
  try {
    await usersCol.updateOne(
      { phoneNumber: userId },
      { $push: { notifications: { read: false, ...notification, id: notification.id || crypto.randomUUID(), createdAt: new Date() } } }
    );
  } catch (e) {
    console.error('writeNotification error:', e.message);
  }
}

// Creates the pending_revenue entry that tracks an unresolved excess amount
// until it's tipped, used for an upgrade, or refunded away.
async function createPendingRevenue(pendingRevenueCol, { notificationId, userId, amount, sourceType, verifiedPaymentId }) {
  if (!(amount > 0)) return;
  await pendingRevenueCol.insertOne({
    notificationId,
    userId,
    amount,
    sourceType,          // 'verified_excess' | 'rejected_payment'
    verifiedPaymentId:   verifiedPaymentId || null,
    status:              'pending',
    createdAt:           new Date(),
    updatedAt:           new Date()
  });
}

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { token, action } = body;

  if (!verifyToken(token)) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Unauthorized. Please log in again.' }) };
  }

  try {
    await client.connect();
    const db               = client.db('cverve');
    const pendingCol       = db.collection('pending_payments');
    const verifiedCol      = db.collection('payments');
    const usersCol         = db.collection('users');
    const pendingRevenueCol = db.collection('pending_revenue');

    // ── list ──────────────────────────────────────────────────────────────────
    // Reported (30+ min, user clicked Report) entries surface first.
    if (action === 'list') {
      const pendingDocs = await pendingCol
        .find({ status: 'pending' })
        .sort({ reported: -1, submittedAt: 1 })
        .limit(100)
        .toArray();
      const pending = pendingDocs.map(p => {
        if (p.purpose === 'letter_single') {
          const feeTolerance = FEE_TOLERANT_METHODS.includes(p.paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0;
          const canVerify = p.claimedAmount >= LETTER_PRICE_BIRR - feeTolerance;
          return {
            pendingId:            p._id.toString(),
            userId:                p.userId,
            amount:                p.claimedAmount,
            senderName:            p.claimedSenderName,
            purpose:               'letter_single',
            letterId:              p.letterId,
            chosenPlan:            null,
            packLabel:             'Single letter download',
            packPrice:             LETTER_PRICE_BIRR,
            transactionId:         p.transactionId || null,
            paymentMethod:         p.paymentMethod,
            reported:              p.reported,
            submittedAt:           p.submittedAt,
            canVerify,
            isUniversallyInsufficient: canVerify === false,
            amountIssueApplicable: !canVerify
          };
        }
        if (p.purpose === 'cv_single') {
          const feeTolerance = FEE_TOLERANT_METHODS.includes(p.paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0;
          const canVerify = p.claimedAmount >= CV_PRICE_BIRR - feeTolerance;
          return {
            pendingId:            p._id.toString(),
            userId:                p.userId,
            amount:                p.claimedAmount,
            senderName:            p.claimedSenderName,
            purpose:               'cv_single',
            cvId:                  p.cvId,
            chosenPlan:            null,
            packLabel:             'Single CV download',
            packPrice:             CV_PRICE_BIRR,
            transactionId:         p.transactionId || null,
            paymentMethod:         p.paymentMethod,
            reported:              p.reported,
            submittedAt:           p.submittedAt,
            canVerify,
            isUniversallyInsufficient: canVerify === false,
            amountIssueApplicable: !canVerify
          };
        }
        const outcome = computeVerifyOutcome(p.chosenPlan, p.claimedAmount, p.paymentMethod);
        const pk = resolvePack(p.chosenPlan);
        return {
          pendingId:            p._id.toString(),
          userId:                p.userId,
          amount:                p.claimedAmount,
          senderName:            p.claimedSenderName,
          purpose:               p.purpose || 'topup',
          chosenPlan:            pk ? pk.id : p.chosenPlan,
          packLabel:             pk ? pk.label : String(p.chosenPlan || ''),
          packPrice:             pk ? pk.price : null,
          transactionId:         p.transactionId || null,
          paymentMethod:         p.paymentMethod,
          reported:              p.reported,
          submittedAt:           p.submittedAt,
          canVerify:             outcome.canVerify,
          isUniversallyInsufficient: p.claimedAmount < MIN_PACK_PRICE,
          amountIssueApplicable: !outcome.canVerify
        };
      });
      return { statusCode: 200, body: JSON.stringify({ success: true, pending }) };
    }

    // ── verify-one ────────────────────────────────────────────────────────────
    // Always credits exactly the pack in pending.chosenPlan — never a different one.
    if (action === 'verify-one') {
      const { pendingId } = body;
      if (!pendingId) return { statusCode: 400, body: JSON.stringify({ error: 'pendingId is required' }) };

      let pending;
      try { pending = await pendingCol.findOne({ _id: new ObjectId(pendingId) }); }
      catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid pendingId' }) }; }
      if (!pending) return { statusCode: 404, body: JSON.stringify({ error: 'Pending payment not found. It may already have been resolved.' }) };

      // ── Single-letter payment: branch out entirely — no pack, no tokens,
      // just unlocks the one letter this payment was submitted for. ─────────
      if (pending.purpose === 'letter_single') {
        const feeTolerance = FEE_TOLERANT_METHODS.includes(pending.paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0;
        if (pending.claimedAmount < LETTER_PRICE_BIRR - feeTolerance) {
          return { statusCode: 400, body: JSON.stringify({ error: `This amount does not cover the ${LETTER_PRICE_BIRR} birr letter price. Reject it instead.` }) };
        }
        const marked = await markLetterPaid(db, pending.letterId, pending._id.toString());
        await pendingCol.deleteOne({ _id: pending._id });
        if (!marked) {
          return { statusCode: 200, body: JSON.stringify({ success: true, userId: pending.userId, amount: pending.claimedAmount, note: 'Letter was already settled another way; pending payment cleared.' }) };
        }
        await writeNotification(usersCol, pending.userId, {
          id: crypto.randomUUID(),
          type: 'letter_payment_verified',
          letterId: pending.letterId,
          amount: pending.claimedAmount,
          resolvedBy: 'admin_manual'
        });
        return { statusCode: 200, body: JSON.stringify({ success: true, userId: pending.userId, amount: pending.claimedAmount, letterId: pending.letterId }) };
      }

      // ── Single-CV payment: same branch shape as the letter one above.
      if (pending.purpose === 'cv_single') {
        const feeTolerance = FEE_TOLERANT_METHODS.includes(pending.paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0;
        if (pending.claimedAmount < CV_PRICE_BIRR - feeTolerance) {
          return { statusCode: 400, body: JSON.stringify({ error: `This amount does not cover the ${CV_PRICE_BIRR} birr CV price. Reject it instead.` }) };
        }
        const marked = await markCvPaid(db, pending.cvId, pending._id.toString());
        await pendingCol.deleteOne({ _id: pending._id });
        if (!marked) {
          return { statusCode: 200, body: JSON.stringify({ success: true, userId: pending.userId, amount: pending.claimedAmount, note: 'CV was already settled another way; pending payment cleared.' }) };
        }
        await writeNotification(usersCol, pending.userId, {
          id: crypto.randomUUID(),
          type: 'cv_payment_verified',
          cvId: pending.cvId,
          amount: pending.claimedAmount,
          resolvedBy: 'admin_manual'
        });
        return { statusCode: 200, body: JSON.stringify({ success: true, userId: pending.userId, amount: pending.claimedAmount, cvId: pending.cvId }) };
      }

      const outcome = computeVerifyOutcome(pending.chosenPlan, pending.claimedAmount, pending.paymentMethod);
      if (!outcome.canVerify) {
        return { statusCode: 400, body: JSON.stringify({ error: `This amount does not cover the pack the user chose. Reject it instead.` }) };
      }

      const pack = outcome.pack;
      await creditTokens(usersCol, pending.userId, pack.tokens);

      // Same settlement as the automatic SMS-match path: a manually-verified
      // top-up also clears any still-unpaid bypass letters, deducted from
      // the tokens just credited.
      const settlement = await settleUnpaidLettersViaTokens(db, pending.userId, pack.tokens);
      if (settlement.ctDeducted > 0) {
        await usersCol.updateOne({ phoneNumber: pending.userId }, { $inc: { tokens: -settlement.ctDeducted } });
        await writeNotification(usersCol, pending.userId, {
          id: crypto.randomUUID(),
          type: 'letters_settled_via_tokens',
          letterCount: settlement.count,
          ctDeducted: settlement.ctDeducted,
          lettersStillUnpaid: settlement.lettersStillUnpaid,
          ctNeededForNext: settlement.ctNeededForNext,
          resolvedBy: 'admin_manual'
        });
      }

      const cvSettlement = await settleUnpaidCvsViaTokens(db, pending.userId, pack.tokens);
      if (cvSettlement.ctDeducted > 0) {
        await usersCol.updateOne({ phoneNumber: pending.userId }, { $inc: { tokens: -cvSettlement.ctDeducted } });
        await writeNotification(usersCol, pending.userId, {
          id: crypto.randomUUID(),
          type: 'cvs_settled_via_tokens',
          cvCount: cvSettlement.count,
          ctDeducted: cvSettlement.ctDeducted,
          cvsStillUnpaid: cvSettlement.cvsStillUnpaid,
          ctNeededForNext: cvSettlement.ctNeededForNext,
          resolvedBy: 'admin_manual'
        });
      }

      // Revenue-relevant: only tierPrice is ever "earned" immediately.
      // The insert below still stores the FULL amount on the payments doc
      // (needed for upgrade math / audit trail / refund linking) — but
      // admin-stats.js now sums `tierPrice`, not `amount`, for gross.
      const insertResult = await verifiedCol.insertOne({
        userId: pending.userId, amount: pending.claimedAmount, senderName: pending.claimedSenderName,
        plan: pack.id, tokens: pack.tokens, tierPrice: outcome.tierPrice, excess: outcome.excess,
        paymentMethod: pending.paymentMethod || 'unknown',
        transactionId: pending.transactionId || null,
        verifiedAt: new Date(), submittedAt: pending.submittedAt, resolvedBy: 'admin_manual',
        upgradeUsed: false
      });
      await pendingCol.deleteOne({ _id: pending._id });

      const notifId = crypto.randomUUID();

      // Excess (if any) becomes an outstanding pending_revenue balance —
      // NOT revenue yet — until tipped, used for a Pro upgrade, or refunded.
      await createPendingRevenue(pendingRevenueCol, {
        notificationId:    notifId,
        userId:            pending.userId,
        amount:            outcome.excess,
        sourceType:        'verified_excess',
        verifiedPaymentId: insertResult.insertedId.toString()
      });

      await writeNotification(usersCol, pending.userId, {
        id: notifId,
        type: 'plan_activated',   // (name kept for the app; it now means "CT added")
        plan: pack.id, tokens: pack.tokens, packLabel: pack.label, amount: pending.claimedAmount,
        excess: outcome.excess,
        refundEligible: outcome.excess > 0, refundAmount: outcome.excess,
        verifiedPaymentId: insertResult.insertedId.toString(),
        resolvedBy: 'admin_manual'
      });

      return {
        statusCode: 200,
        body: JSON.stringify({ success: true, userId: pending.userId, amount: pending.claimedAmount, plan: pack.id, tokens: pack.tokens, packLabel: pack.label, excess: outcome.excess })
      };
    }

    // ── reject ────────────────────────────────────────────────────────────────
    // The "amount issue" toggle applies whenever the payment couldn't be
    // verified for the chosen pack (amount is below that pack's price).
    //
    //   amountIssue: true  → standard "amount too low" message, full amount
    //     refund-eligible (and tracked in pending_revenue, since it can be
    //     tipped instead of refunded).
    //   amountIssue: false → admin-typed reason only, no refund/tip buttons
    //     (covers suspected fraud / payment not on the bank statement / any
    //     other non-amount reason). Nothing is written to pending_revenue.
    if (action === 'reject') {
      const { pendingId, amountIssue, reason } = body;
      if (!pendingId) return { statusCode: 400, body: JSON.stringify({ error: 'pendingId is required' }) };

      let pending;
      try { pending = await pendingCol.findOne({ _id: new ObjectId(pendingId) }); }
      catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid pendingId' }) }; }
      if (!pending) return { statusCode: 404, body: JSON.stringify({ error: 'Pending payment not found' }) };

      const amountIssueApplicable = pending.purpose === 'letter_single'
        ? pending.claimedAmount < LETTER_PRICE_BIRR - (FEE_TOLERANT_METHODS.includes(pending.paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0)
        : pending.purpose === 'cv_single'
        ? pending.claimedAmount < CV_PRICE_BIRR - (FEE_TOLERANT_METHODS.includes(pending.paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0)
        : !computeVerifyOutcome(pending.chosenPlan, pending.claimedAmount).canVerify;

      let finalReason, refundEligible, refundAmount;
      if (amountIssueApplicable && amountIssue === true) {
        if (pending.purpose === 'letter_single') {
          finalReason = `Your payment of ${pending.claimedAmount} ETB is not enough to cover the ${LETTER_PRICE_BIRR} birr letter download price.`;
        } else if (pending.purpose === 'cv_single') {
          finalReason = `Your payment of ${pending.claimedAmount} ETB is not enough to cover the ${CV_PRICE_BIRR} birr CV download price.`;
        } else {
          const pk = resolvePack(pending.chosenPlan);
          if (pending.claimedAmount < MIN_PACK_PRICE) {
            finalReason = `Your payment of ${pending.claimedAmount} ETB is below the minimum amount required to buy CT (${MIN_PACK_PRICE} ETB).`;
          } else {
            finalReason = `Your payment of ${pending.claimedAmount} ETB is not enough to buy the ${pk ? pk.label : 'CT'} pack you selected${pk ? ` (${pk.price} ETB)` : ''}.`;
          }
        }
        refundEligible   = true;
        refundAmount     = pending.claimedAmount;
      } else {
        const trimmedReason = (reason || '').trim();
        if (!trimmedReason) {
          return { statusCode: 400, body: JSON.stringify({ error: 'A rejection reason is required.' }) };
        }
        finalReason    = trimmedReason;
        refundEligible = false;
        refundAmount   = 0;
      }

      await pendingCol.deleteOne({ _id: pending._id });

      const notifId = crypto.randomUUID();

      // This payment was never written to `payments` (it was rejected), so
      // it was never counted as revenue. If it's genuinely a real payment
      // that's just too small (amountIssue branch), it still goes into
      // pending_revenue as sourceType 'rejected_payment' — refunding it
      // later has zero revenue effect, but tipping it does add to revenue.
      if (refundEligible) {
        await createPendingRevenue(pendingRevenueCol, {
          notificationId:    notifId,
          userId:            pending.userId,
          amount:            refundAmount,
          sourceType:        'rejected_payment',
          verifiedPaymentId: null
        });
      }

      await writeNotification(usersCol, pending.userId, {
        id: notifId,
        type: pending.purpose === 'letter_single' ? 'letter_payment_rejected'
            : pending.purpose === 'cv_single' ? 'cv_payment_rejected'
            : 'payment_rejected',
        amount: pending.claimedAmount,
        chosenPlan: pending.chosenPlan,
        letterId: pending.letterId || null,
        cvId: pending.cvId || null,
        reason: finalReason,
        refundEligible,
        refundAmount,
        resolvedBy: 'admin_manual'
      });

      return { statusCode: 200, body: JSON.stringify({ success: true, message: 'Payment has been rejected and the user notified.' }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };

  } catch (err) {
    console.error('admin-verify error:', err);
    return { statusCode: 500, body: JSON.stringify({ error: 'Internal server error' }) };
  }
};