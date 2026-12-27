// functions/lib/signup-bonus.js
//
// The welcome gift a brand-new Duka Sira account receives on signup (Telegram
// Mini App onboarding via telegram-auth.js, or web OTP signup via
// verify-otp.js) — plus the anti-abuse gate that stops someone from
// deleting their account and registering again to collect it a second time.
//
// Why a separate `bonus_claims` collection instead of just checking
// `users` for a previous account: delete-account.js permanently removes
// the `users` document (and even the `telegram_chats` link, by design —
// see that file's header comment) so a deleted account leaves NOTHING
// behind in `users` to check against. `bonus_claims` is never touched by
// delete-account.js — it's the one record that's meant to survive a
// deletion, exactly so the bonus can't be farmed by delete+re-register.
//
// Gated on TWO identities, either one alone blocking a re-grant:
//   - tgUserId    — the Telegram user ID (stable even if they later share a
//                   different phone number, or share none at all)
//   - phoneNumber — but ONLY a real one ever shared with the bot/OTP flow,
//                   never the synthetic "tg_<id>" placeholder telegram-auth.js
//                   gives phoneless Telegram users (that placeholder is
//                   derived from tgUserId anyway, so recording it would be
//                   redundant, and it would wrongly collide across different
//                   Telegram users if it weren't tgUserId-derived).
// This also blocks the "new Telegram account, same real phone number"
// route: if that phone already claimed the bonus under a different
// tgUserId, it can't claim it again under this one either.
//
// ── Admin-controlled signup campaigns ───────────────────────────────────
// The amount granted is no longer a fixed constant. An admin creates a
// "campaign" (see functions/admin-bonus-campaign.js) in the `bonus_campaigns`
// collection: { amountPerUser, budgetTotal, budgetSpent, usersGranted,
// status: 'active'|'closed', closedReason: 'manual'|'budget_exhausted'|null,
// createdAt, closedAt }. At most one campaign has status:'active' at a time
// (enforced by admin-bonus-campaign.js's 'create' action refusing to open a
// second one while one is already live). The admin can raise or lower
// amountPerUser and budgetTotal on the live campaign, close it early, and
// once closed, open a brand-new campaign with fresh numbers.
//
// claimSignupBonus() atomically reserves `amountPerUser` CT from the active
// campaign's budget using a pipeline update — the same findOneAndUpdate
// pattern used elsewhere in this codebase (lib/ai-billing.js's
// deductTokens, admin-grant-tokens.js) for race-safe numeric adjustments
// that reference the document's own current fields. The match condition
// `$expr: budgetSpent + amountPerUser <= budgetTotal` means a request that
// would overdraw the budget simply fails to match (no active campaign, or
// this one has no room left) rather than needing a separate check-then-set
// — so two signups racing for the last few CT of a budget can't both
// succeed. The same update flips the campaign to closed/budget_exhausted
// in one atomic step when the reservation exactly exhausts (or would
// exceed, were it allowed) the budget.
//
// If no campaign is active (none ever created, or the last one was closed
// and no new one opened yet), new signups simply get 0 CT — this call
// never throws for that, and no bonus_claims row is written, so the
// identity remains free to claim a real bonus once a new campaign opens.

const crypto = require('crypto');

// Kept only for any lingering external reference / backward compatibility;
// no longer used internally now that the amount comes from the active
// campaign document.
const SIGNUP_BONUS_CT = 50000;

let indexesEnsured = false;
async function ensureBonusClaimIndexes(db) {
  if (indexesEnsured) return;
  const col = db.collection('bonus_claims');
  try {
    await Promise.all([
      col.createIndex({ tgUserId: 1 },    { unique: true, partialFilterExpression: { tgUserId:    { $type: 'string' } } }),
      col.createIndex({ phoneNumber: 1 }, { unique: true, partialFilterExpression: { phoneNumber: { $type: 'string' } } })
    ]);
  } catch (err) {
    console.error('signup-bonus: ensureBonusClaimIndexes failed', err);
  }
  indexesEnsured = true;
}

// Returns the CT amount actually granted (0 if this identity already
// claimed before, there's no identity to key a claim on, or there is no
// active campaign — or the active campaign's budget has no room left).
// Never throws for any of those cases — only for a genuine DB error.
async function claimSignupBonus(db, { tgUserId, realPhoneNumber }) {
  await ensureBonusClaimIndexes(db);
  const bonusCol = db.collection('bonus_claims');

  const orClauses = [];
  if (tgUserId)        orClauses.push({ tgUserId });
  if (realPhoneNumber) orClauses.push({ phoneNumber: realPhoneNumber });
  if (orClauses.length === 0) return 0;

  const already = await bonusCol.findOne({ $or: orClauses });
  if (already) return 0;

  const campaignsCol = db.collection('bonus_campaigns');

  // Atomically reserve `amountPerUser` CT from whichever campaign is
  // currently active, only if doing so doesn't exceed its budget. The
  // $expr match is what makes this race-safe: if two signups land on the
  // last bit of budget at the same instant, only one findOneAndUpdate can
  // match (the other's post-reservation total would exceed budgetTotal),
  // so at most one of them gets granted CT — never both, and never over
  // budget.
  const campaign = await campaignsCol.findOneAndUpdate(
    {
      status: 'active',
      $expr: { $lte: [{ $add: ['$budgetSpent', '$amountPerUser'] }, '$budgetTotal'] }
    },
    [
      {
        $set: {
          budgetSpent:  { $add: ['$budgetSpent', '$amountPerUser'] },
          usersGranted: { $add: [{ $ifNull: ['$usersGranted', 0] }, 1] }
        }
      },
      {
        $set: {
          status:       { $cond: [{ $gte: ['$budgetSpent', '$budgetTotal'] }, 'closed', '$status'] },
          closedReason: { $cond: [{ $gte: ['$budgetSpent', '$budgetTotal'] }, 'budget_exhausted', '$closedReason'] },
          closedAt:     { $cond: [{ $gte: ['$budgetSpent', '$budgetTotal'] }, '$$NOW', '$closedAt'] }
        }
      }
    ],
    { returnDocument: 'after' }
  );

  // No active campaign, or its remaining budget can't cover this grant.
  if (!campaign) return 0;

  const amount = campaign.amountPerUser;

  try {
    await bonusCol.insertOne({
      tgUserId:    tgUserId || null,
      phoneNumber: realPhoneNumber || null,
      amount,
      campaignId:  campaign._id,
      createdAt:   new Date()
    });
  } catch (err) {
    // Duplicate key = a concurrent request for the same identity already
    // claimed it a moment ago. We've already reserved `amount` CT from the
    // campaign's budget for this attempt and won't refund it — this is a
    // deliberately-accepted rare edge case (two near-simultaneous signups
    // for the exact same identity) rather than adding refund logic that
    // would have to reason about whether the campaign has since been
    // manually closed or replaced. Treat it exactly like "already claimed".
    if (err && err.code === 11000) return 0;
    throw err;
  }
  return amount;
}

// The in-app notification explaining what CT is and why this account has
// some, shown the first time a brand-new user opens their notifications.
function signupBonusNotification(amount) {
  return {
    id:        crypto.randomUUID(),
    read:      false,
    type:      'signup_bonus',
    tokens:    amount,
    amount:    null,
    createdAt: new Date()
  };
}

module.exports = { SIGNUP_BONUS_CT, claimSignupBonus, signupBonusNotification };
