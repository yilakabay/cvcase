// functions/admin-bonus-campaign.js
// POST body: { token, action, ...params }
//   action: 'get'    — return the current active campaign (if any) + recent
//                       closed-campaign history, for the admin panel.
//   action: 'create' — { amountPerUser, budgetTotal } open a brand-new
//                       campaign. Refused while one is already active — the
//                       admin must close it first (matches the product
//                       requirement: "I can add new prize after closing").
//   action: 'update' — { amountPerUser?, budgetTotal? } adjust the live
//                       campaign's per-user amount and/or total budget
//                       ("I can increase or decrease that prize amount").
//                       budgetTotal can never be set below what's already
//                       been spent.
//   action: 'close'  — manually end the active campaign early
//                       ("at the mean time i can close the prize").
//
// This is the admin-facing control surface for the signup bonus every new
// Duka Sira account receives — see functions/lib/signup-bonus.js for how a
// campaign's budget is atomically reserved per-signup and auto-closed when
// exhausted. This file only ever touches the `bonus_campaigns` collection;
// it never grants CT to a user directly (that happens at signup time).

const { MongoClient } = require('mongodb');
const crypto = require('crypto');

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

function serialize(campaign) {
  if (!campaign) return null;
  return {
    id:            String(campaign._id),
    amountPerUser: campaign.amountPerUser,
    budgetTotal:   campaign.budgetTotal,
    budgetSpent:   campaign.budgetSpent || 0,
    usersGranted:  campaign.usersGranted || 0,
    budgetRemaining: Math.max(0, campaign.budgetTotal - (campaign.budgetSpent || 0)),
    status:        campaign.status,
    closedReason:  campaign.closedReason || null,
    createdAt:     campaign.createdAt,
    closedAt:      campaign.closedAt || null
  };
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
    const db  = client.db('cverve');
    const col = db.collection('bonus_campaigns');

    if (action === 'get') {
      const active = await col.findOne({ status: 'active' });
      const history = await col.find({ status: 'closed' }).sort({ closedAt: -1 }).limit(20).toArray();
      return { statusCode: 200, body: JSON.stringify({
        success: true,
        active: serialize(active),
        history: history.map(serialize)
      }) };
    }

    if (action === 'create') {
      const amountPerUser = Math.trunc(Number(body.amountPerUser));
      const budgetTotal   = Math.trunc(Number(body.budgetTotal));
      if (!Number.isFinite(amountPerUser) || amountPerUser <= 0) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Enter a positive CT amount per new user.' }) };
      }
      if (!Number.isFinite(budgetTotal) || budgetTotal < amountPerUser) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Budget must be at least the per-user amount.' }) };
      }

      const existingActive = await col.findOne({ status: 'active' });
      if (existingActive) {
        return { statusCode: 400, body: JSON.stringify({ error: 'A campaign is already active. Close it before starting a new one.' }) };
      }

      const doc = {
        amountPerUser,
        budgetTotal,
        budgetSpent:  0,
        usersGranted: 0,
        status:       'active',
        closedReason: null,
        createdAt:    new Date(),
        closedAt:     null
      };
      const result = await col.insertOne(doc);
      doc._id = result.insertedId;

      return { statusCode: 200, body: JSON.stringify({ success: true, campaign: serialize(doc) }) };
    }

    if (action === 'update') {
      const active = await col.findOne({ status: 'active' });
      if (!active) return { statusCode: 404, body: JSON.stringify({ error: 'No active campaign to update.' }) };

      const update = {};
      if (body.amountPerUser !== undefined) {
        const amountPerUser = Math.trunc(Number(body.amountPerUser));
        if (!Number.isFinite(amountPerUser) || amountPerUser <= 0) {
          return { statusCode: 400, body: JSON.stringify({ error: 'Enter a positive CT amount per new user.' }) };
        }
        update.amountPerUser = amountPerUser;
      }
      if (body.budgetTotal !== undefined) {
        const budgetTotal = Math.trunc(Number(body.budgetTotal));
        if (!Number.isFinite(budgetTotal) || budgetTotal < (active.budgetSpent || 0)) {
          return { statusCode: 400, body: JSON.stringify({ error: `Budget can't be set below the ${active.budgetSpent || 0} CT already granted under this campaign.` }) };
        }
        update.budgetTotal = budgetTotal;
      }
      if (Object.keys(update).length === 0) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Nothing to update — provide amountPerUser and/or budgetTotal.' }) };
      }

      const res = await col.findOneAndUpdate(
        { _id: active._id },
        { $set: update },
        { returnDocument: 'after' }
      );
      const doc = (res && Object.prototype.hasOwnProperty.call(res, 'value')) ? res.value : res;

      return { statusCode: 200, body: JSON.stringify({ success: true, campaign: serialize(doc) }) };
    }

    if (action === 'close') {
      const res = await col.findOneAndUpdate(
        { status: 'active' },
        { $set: { status: 'closed', closedReason: 'manual', closedAt: new Date() } },
        { returnDocument: 'after' }
      );
      const doc = (res && Object.prototype.hasOwnProperty.call(res, 'value')) ? res.value : res;
      if (!doc) return { statusCode: 404, body: JSON.stringify({ error: 'No active campaign to close.' }) };

      return { statusCode: 200, body: JSON.stringify({ success: true, campaign: serialize(doc) }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: `Unknown action: ${action}` }) };
  } catch (error) {
    console.error('admin-bonus-campaign error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'Internal server error.' }) };
  }
};
