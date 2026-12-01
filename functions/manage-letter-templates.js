// functions/manage-letter-templates.js
// POST body: { token, action: 'create' | 'list' | 'delete', entry?, templateId? }
//
// Lets the admin post a NEW application-letter template to the template
// strip at the bottom of app.html's letter result page, just by uploading
// a thumbnail image and a name/id — WITHOUT needing a code deploy at the
// same moment. This is deliberately decoupled from the actual rendering
// code, same pattern as functions/manage-cv-templates.js:
//
//   - The real visual recipe for a template (font, margins, accent color) is
//     still a hand-written file at letter-templates/<id>.js, registered with
//     its own <script> tag in app.html (see letter-templates/default.js) —
//     that part still needs a real code change + deploy.
//   - This endpoint only controls what shows up in the template strip and
//     under what id/name/thumbnail. Until a matching letter-templates/<id>.js
//     file is added, app.html's buildLetterPdfDoc() quietly falls back to
//     the 'default' style for that id — so posting the strip card first and
//     wiring up the real design afterward is safe; nothing breaks for a
//     user who picks it in the meantime, they just get the default style
//     until the real one ships.
//   - A posted template is inserted right after the pinned entries (the
//     hand-coded ones with pinned:true, currently just 'default'), newest
//     first — never appended to the end. See app.html's
//     fetchCustomLetterTemplates().
//
// 'list'   → public (no admin token) — app.html calls this on load and
//            appends the result to its hardcoded LETTER_TEMPLATES array.
// 'create' → admin posts { templateId, name, thumbBase64 }
// 'delete' → admin removes a strip entry by templateId

const { MongoClient } = require('mongodb');
const crypto = require('crypto');

const uri    = process.env.MONGODB_URI;
const client = new MongoClient(uri, { maxPoolSize: 10, minPoolSize: 1, maxIdleTimeMS: 30000 });

// Same cap/shape as manage-jobs.js's logo images — generous enough for a
// crisp gallery thumbnail, capped so the gallery list response stays
// reasonable even as more templates are added.
const MAX_THUMB_DATA_URI_LENGTH = 700000; // ~500KB decoded

function isValidThumbDataUri(thumb) {
  if (typeof thumb !== 'string') return false;
  if (thumb.length === 0 || thumb.length > MAX_THUMB_DATA_URI_LENGTH) return false;
  return /^data:image\/(png|jpe?g|webp);base64,/.test(thumb);
}

// templateId becomes the id a future letter-templates/<id>.js file will
// eventually key on, so keep it to the same shape a developer would type
// as a JS object key / filename slug: lowercase letters, digits and
// hyphens only.
function isValidTemplateId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{1,40}$/.test(id);
}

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

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { token, action, entry, templateId } = body;

  try {
    await client.connect();
    const db  = client.db('cverve');
    const col = db.collection('letterGalleryTemplates');

    // ── list ───────────────────────────────────────────────────────────────
    // Public — app.html fetches this on load to extend LETTER_TEMPLATES.
    if (action === 'list') {
      const docs = await col
        .find({ status: { $ne: 'deleted' } })
        .sort({ createdAt: -1 }) // newest posted first
        .limit(100)
        .toArray();
      const templates = docs.map(d => ({
        id: d.templateId,
        name: d.name,
        thumb: d.thumbBase64
      }));
      return { statusCode: 200, body: JSON.stringify({ success: true, templates }) };
    }

    // Everything below requires a valid admin token
    if (!verifyToken(token)) {
      return { statusCode: 401, body: JSON.stringify({ error: 'Unauthorized' }) };
    }

    // ── create ─────────────────────────────────────────────────────────────
    if (action === 'create') {
      if (!entry || !entry.name || !entry.templateId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'templateId and name are required' }) };
      }
      if (!isValidTemplateId(entry.templateId)) {
        return { statusCode: 400, body: JSON.stringify({ error: 'templateId must be lowercase letters, digits and hyphens only (e.g. "ocean-blue").' }) };
      }
      if (!entry.thumbBase64 || !isValidThumbDataUri(entry.thumbBase64)) {
        return { statusCode: 400, body: JSON.stringify({ error: 'A valid thumbnail image is required.' }) };
      }
      const existing = await col.findOne({ templateId: entry.templateId, status: { $ne: 'deleted' } });
      if (existing) {
        return { statusCode: 409, body: JSON.stringify({ error: `A template with id "${entry.templateId}" already exists.` }) };
      }
      const doc = {
        templateId: entry.templateId.toString().trim(),
        name:       entry.name.toString().trim(),
        thumbBase64: entry.thumbBase64,
        status:     'active',
        createdAt:  new Date(),
        updatedAt:  new Date()
      };
      await col.insertOne(doc);
      return { statusCode: 201, body: JSON.stringify({ success: true, template: doc }) };
    }

    // ── delete ─────────────────────────────────────────────────────────────
    if (action === 'delete') {
      if (!templateId) return { statusCode: 400, body: JSON.stringify({ error: 'templateId is required' }) };
      await col.updateOne({ templateId }, { $set: { status: 'deleted', deletedAt: new Date() } });
      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action. Use create, list, or delete.' }) };

  } catch (error) {
    console.error('manage-letter-templates error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'Internal server error.' }) };
  }
};
