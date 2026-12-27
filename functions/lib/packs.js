// functions/lib/packs.js
//
// THE single place that defines Duka Sira Tokens (CT) top-up packs and the
// starter gift. Every backend file that needs a price, a token amount, or a
// pack name reads it from here — so if you ever change a price or add a
// pack, you change it in THIS file only (plus the matching display list in
// app.html's TOPUP_PACKS, which is what users see).
//
// 1 CT = 1 real B.AI token (whatever B.AI itself billed this app for a
// call — see lib/ai-billing.js's costFromUsage, which now charges exactly
// that figure with no per-model multiplier). See lib/ai-billing.js for how
// tokens are counted and deducted.
//
// Pricing set 2026-10-27 (ETB):
//   Individual: 250,000 CT = 99, 500,000 CT = 195, 1,000,000 CT = 380
//   Agency:    2,000,000 CT = 779, 5,000,000 CT = 1899
const PACKS = {
  ind_250k: { id: 'ind_250k', tier: 'individual', tokens:  250000, price:   99, label: '250,000 CT',    recommended: false },
  ind_500k: { id: 'ind_500k', tier: 'individual', tokens:  500000, price:  195, label: '500,000 CT',    recommended: true  },
  ind_1m:   { id: 'ind_1m',   tier: 'individual', tokens: 1000000, price:  380, label: '1,000,000 CT',  recommended: false },
  agy_2m:   { id: 'agy_2m',   tier: 'agency',     tokens: 2000000, price:  779, label: '2,000,000 CT',  recommended: true  },
  agy_5m:   { id: 'agy_5m',   tier: 'agency',     tokens: 5000000, price: 1899, label: '5,000,000 CT',  recommended: false }
};

// Pending payments made just before the switch to tokens still carry the old
// plan names. Map them to the closest pack so they can still be resolved.
const LEGACY_ALIASES = { basic: 'ind_500k', pro: 'ind_1m' };

function resolvePack(packId) {
  if (!packId) return null;
  const id = PACKS[packId] ? packId : LEGACY_ALIASES[packId];
  return id ? PACKS[id] : null;
}

// Cheapest pack — anything below this can never buy tokens.
const MIN_PACK_PRICE = Math.min(...Object.values(PACKS).map(p => p.price));

// Unused by live signup anymore — kept only because migrate-to-tokens.js (a
// one-off script already run against the pre-CT user base) reads it as the
// grant for accounts that had no paid plan to migrate from. New signups'
// actual welcome gift (100,000 CT) is defined in lib/signup-bonus.js
// instead, since it also needs the anti-abuse claim tracking that one
// constant alone can't express.
const STARTER_TOKENS = 0;

// What existing paid subscribers receive ONE time when you run
// migrate-to-tokens.js, so nobody who paid for a plan is left with nothing.
const MIGRATION_PLAN_TOKENS = { basic: 500000, pro: 1000000 };

function formatCT(n) {
  return Number(n || 0).toLocaleString('en-US') + ' CT';
}

// Telebirr's own confirmation screen shows the TOTAL amount deducted from
// the payer's wallet, which includes Telebirr's transfer fee + VAT on top
// of the amount actually sent — confirmed from a real receipt showing
// -101.00 ETB deducted for what was meant as a 99 ETB (ind_250k) payment,
// i.e. ~2 ETB of fee/VAT, and per the admin's own report this can run
// higher on larger transfers. That overage is Telebirr's fee, not money
// the user is owed back, so it should never be flagged as refund-eligible
// "excess" the way a genuine overpayment would be.
//
// CBE now gets the same treatment (per the admin's own follow-up report):
// a CBE transfer made via the *USSD code* (as opposed to the CBE Birr/
// mobile-banking app) also deducts a small transaction fee on top of the
// amount the payer intended to send, so a CBE payment can likewise come in
// a few Birr over the pack price without that overage being a genuine
// overpayment. pending_payments only ever stores paymentMethod as 'cbe' or
// 'telebirr' (app.html has exactly those two payment-method screens) with
// no further distinction between a CBE transfer made via USSD vs. the app
// itself, so — same as Telebirr — the tolerance is applied to every CBE
// payment rather than trying to guess which channel was used.
const BANK_FEE_TOLERANCE_ETB = 10;
// Kept as an alias so any other file that still imports the old name
// keeps working unchanged.
const TELEBIRR_FEE_TOLERANCE_ETB = BANK_FEE_TOLERANCE_ETB;

// Payment methods whose small excess (within BANK_FEE_TOLERANCE_ETB) is
// absorbed as the provider's own transfer fee/VAT rather than surfaced as
// refund-eligible. Both of this app's two real payment channels charge
// such a fee, so both get the same margin.
const FEE_TOLERANT_METHODS = ['telebirr', 'cbe'];

// Decides whether a payment amount can buy the pack the user chose, and how
// much (if any) is left over. Mirrors the old plan logic: we never silently
// give a different pack than the one chosen. Any excess is handled by the
// existing Refund / Tip system — except, for Telebirr and CBE, up to
// BANK_FEE_TOLERANCE_ETB of overage, which is absorbed as the provider's
// own fee/VAT rather than surfaced as refund-eligible.
function computeVerifyOutcome(chosenPackId, amount, paymentMethod) {
  const pack = resolvePack(chosenPackId);
  if (!pack) return { canVerify: false, pack: null };
  if (amount < pack.price) return { canVerify: false, pack };
  const rawExcess     = Math.round((amount - pack.price) * 100) / 100;
  const feeTolerance  = FEE_TOLERANT_METHODS.includes(paymentMethod) ? BANK_FEE_TOLERANCE_ETB : 0;
  const excess        = Math.max(0, Math.round((rawExcess - feeTolerance) * 100) / 100);
  return { canVerify: true, pack, tierPrice: pack.price, tokens: pack.tokens, excess };
}

// Adds tokens to a user (atomic $inc) and stamps planActivatedAt so the
// admin dashboard's "Super Active" figure (bought in last 30 days) still works.
async function creditTokens(usersCol, userId, tokens) {
  const now = new Date();
  await usersCol.updateOne(
    { phoneNumber: userId },
    { $inc: { tokens: tokens }, $set: { planActivatedAt: now, lastTopUpAt: now } }
  );
  return now;
}

module.exports = {
  PACKS, LEGACY_ALIASES, resolvePack, MIN_PACK_PRICE,
  STARTER_TOKENS, MIGRATION_PLAN_TOKENS, TELEBIRR_FEE_TOLERANCE_ETB,
  BANK_FEE_TOLERANCE_ETB, FEE_TOLERANT_METHODS,
  formatCT, computeVerifyOutcome, creditTokens
};