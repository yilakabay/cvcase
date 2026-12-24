// functions/admin-cv-bypass-budget.js
// POST body: { token, action, ...params }
//   action: 'get'       — return the current pay-later budget status
//                          (unconfigured = unlimited, same as before this
//                          feature existed).
//   action: 'setBudget' — { budgetTotal } set/change the total CT ceiling on
//                          unpaid ("pay-later") CVs allowed outstanding at
//                          once, system-wide. Creating it for the first time
//                          turns the cap ON; budgetSpent is only ever
//                          initialized to 0 on that first creation — raising
//                          or lowering the cap later never resets CVs
//                          already reserved against it.
//
// This is the admin control for the global pay-later budget described in
// functions/lib/cv-bypass-budget.js: every free (0-CT bypass) CV build
// reserves CV_CT_SETTLEMENT (lib/cv-documents.js) against this budget the
// moment it's created, and that CT is returned the moment the CV is paid
// for or settled. When the budget is exhausted, cv-chat.mjs's pre-flight
// gate stops granting new free builds until either a payment frees up room
// or the admin raises the cap here.

const { MongoClient } = require('mongodb');
const crypto = require('crypto');
const { getBypassBudgetStatus, setBypassBudgetTotal } = require('./lib/cv-bypass-budget');

const uri    = process.env.MONGODB_URI;
const client = new MongoClient(uri, { maxPoolSize: 10, minPoolSize: 1, maxIdleTimeMS: 30000 });

function verifyToken(token) {
  if (!token) return false;
  try {
    const lastDot = token.lastIndexOf('.');
    if (lastDot === -1) return false;
    const payload  = token.substring(0, lastDot);
    const sig      = token.substring(lastDot + 1);
    const secret   = process.env.ADMIN_SECRET || 'cverve_admin_secret_change_me';
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return false;
    const data = JSON.parse(Buffer.from(payload, 'base64').toString());
    if (Date.now() - data.ts > 24 * 60 * 60 * 1000) return false;
    return data.admin === true;
  } catch { return false; }
}

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { token, action } = body;
  if (!verifyToken(token)) return { statusCode: 401, body: JSON.stringify({ error: 'Unauthorized. Please log in again.' }) };

  try {
    await client.connect();
    const db = client.db('cverve');

    if (action === 'get') {
      const status = await getBypassBudgetStatus(db);
      return { statusCode: 200, body: JSON.stringify({ success: true, configured: !!status, budget: status }) };
    }

    if (action === 'setBudget') {
      const budgetTotal = Math.trunc(Number(body.budgetTotal));
      if (!Number.isFinite(budgetTotal) || budgetTotal < 0) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Enter a non-negative total CT budget.' }) };
      }
      const current = await getBypassBudgetStatus(db);
      if (current && budgetTotal < current.budgetSpent) {
        return { statusCode: 400, body: JSON.stringify({ error: `Budget can't be set below the ${current.budgetSpent} CT already outstanding in unpaid CVs right now.` }) };
      }
      const status = await setBypassBudgetTotal(db, budgetTotal);
      return { statusCode: 200, body: JSON.stringify({ success: true, budget: status }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: `Unknown action: ${action}` }) };
  } catch (error) {
    console.error('admin-cv-bypass-budget error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'Internal server error.' }) };
  }
};
