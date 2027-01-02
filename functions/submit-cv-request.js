// functions/submit-cv-request.js
// POST body: { fullName, phone, email?, targetRole, background, notes?, fileBase64?, fileName?, fileType? }
//
// Public, unauthenticated endpoint behind cv-request.html — a plain share
// link (no login, no app account) an admin can hand to anyone who wants a
// CV built for them by hand. On submit, the details (and an optional
// attached file: an old CV, a photo, a certificate) are forwarded straight
// to the admin's own Telegram chat via the bot, and also saved to Mongo so
// nothing is lost if the admin misses the Telegram message.
//
// Requires one env var that doesn't exist yet elsewhere in this app:
//   CV_REQUEST_CHAT_ID — the numeric Telegram chat id (or "-100..." for a
//     group) that submissions should be delivered to. Get this by opening
//     a chat with the bot (or adding it to a group) and messaging it, then
//     reading the chatId that telegram-webhook.js or @userinfobot reports,
//     or by checking the `telegram_chats` collection for your own linked
//     admin account.
// (TELEGRAM_BOT_TOKEN already exists — reused from send-telegram-file.js /
// telegram-webhook.js / post-job-telegram.js.)

const { MongoClient } = require('mongodb');
const https = require('https');

const uri    = process.env.MONGODB_URI;
const client = new MongoClient(uri, { maxPoolSize: 10, minPoolSize: 1, maxIdleTimeMS: 30000 });

// Sized the same way as send-telegram-file.js: Netlify buffers a sync
// function's request body to ~6MB, base64 inflates the raw file by ~33%,
// and the JSON wrapper adds a little more — 4MB of raw file bytes is the
// largest that reliably clears the whole pipeline. The client also checks
// this before upload so a bad pick fails fast with a clear message rather
// than an opaque network error.
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function telegramRequest(path, options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: 'api.telegram.org', path, method: 'POST', headers: options.headers }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = {}; }
        resolve({ statusCode: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function sendMessage(botToken, chatId, text) {
  const body = JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' });
  return telegramRequest(`/bot${botToken}/sendMessage`, {
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
  }, body);
}

function buildMultipartBody(fields, fileField) {
  const boundary = '----CVcaseBoundary' + Date.now() + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
  }
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\n` +
    `Content-Type: ${fileField.contentType}\r\n\r\n`
  ));
  parts.push(fileField.buffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), boundary };
}

function sendDocument(botToken, chatId, fileBuffer, filename, contentType, caption) {
  const fields = { chat_id: String(chatId) };
  if (caption) fields.caption = caption;
  const { body, boundary } = buildMultipartBody(fields, {
    name: 'document', filename, contentType: contentType || 'application/octet-stream', buffer: fileBuffer
  });
  return telegramRequest(`/bot${botToken}/sendDocument`, {
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length }
  }, body);
}

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { fullName, phone, email, targetRole, background, notes, fileBase64, fileName, fileType } = body;

  if (!fullName || !phone || !targetRole || !background) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Name, phone number, target role, and background are required.' }) };
  }
  if (String(fullName).length > 200 || String(phone).length > 50 || String(targetRole).length > 200
      || String(background).length > 8000 || (notes && String(notes).length > 4000) || (email && String(email).length > 200)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'One of the fields is too long. Please shorten it and try again.' }) };
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId   = process.env.CV_REQUEST_CHAT_ID;
  if (!botToken || !chatId) {
    console.error('submit-cv-request: Missing TELEGRAM_BOT_TOKEN or CV_REQUEST_CHAT_ID');
    return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to complete your request right now. Please try again in a moment.' }) };
  }

  let fileBuffer = null;
  if (fileBase64) {
    try { fileBuffer = Buffer.from(fileBase64, 'base64'); }
    catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid file data.' }) }; }
    if (fileBuffer.length === 0) fileBuffer = null;
    else if (fileBuffer.length > MAX_FILE_BYTES) {
      return { statusCode: 400, body: JSON.stringify({ error: 'This file is too large to send (over ' + Math.floor(MAX_FILE_BYTES / (1024 * 1024)) + 'MB). Please choose a smaller file.' }) };
    }
  }

  try {
    await client.connect();
    const db  = client.db('cverve');
    const col = db.collection('cv_requests');

    const doc = {
      fullName: String(fullName).trim(),
      phone: String(phone).trim(),
      email: email ? String(email).trim() : null,
      targetRole: String(targetRole).trim(),
      background: String(background).trim(),
      notes: notes ? String(notes).trim() : null,
      hasAttachment: !!fileBuffer,
      attachmentName: fileBuffer ? String(fileName || 'attachment').slice(0, 150) : null,
      status: 'new',
      createdAt: new Date()
    };
    const inserted = await col.insertOne(doc);

    const lines = [
      '<b>New CV request</b>',
      '',
      `<b>Name:</b> ${escapeHtml(doc.fullName)}`,
      `<b>Phone:</b> ${escapeHtml(doc.phone)}`,
    ];
    if (doc.email) lines.push(`<b>Email:</b> ${escapeHtml(doc.email)}`);
    lines.push(`<b>Target role:</b> ${escapeHtml(doc.targetRole)}`);
    lines.push('', '<b>Background:</b>', escapeHtml(doc.background));
    if (doc.notes) lines.push('', '<b>Notes:</b>', escapeHtml(doc.notes));

    const msgResult = await sendMessage(botToken, chatId, lines.join('\n'));
    if (!msgResult.body || !msgResult.body.ok) {
      console.error('submit-cv-request: Telegram sendMessage error', msgResult.statusCode, msgResult.body);
      // The request is already saved in Mongo even if Telegram delivery
      // fails, so nothing is lost — only log this rather than fail the
      // whole request, since the person filling the form has no way to
      // act on a Telegram-side delivery problem anyway.
    }

    if (fileBuffer) {
      const safeFilename = String(fileName || 'attachment').replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 100) || 'attachment';
      const docResult = await sendDocument(botToken, chatId, fileBuffer, safeFilename, fileType, `Attachment from ${doc.fullName}`);
      if (!docResult.body || !docResult.body.ok) {
        console.error('submit-cv-request: Telegram sendDocument error', docResult.statusCode, docResult.body);
      }
    }

    return { statusCode: 200, body: JSON.stringify({ success: true, id: inserted.insertedId }) };

  } catch (error) {
    console.error('submit-cv-request error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to complete your request right now. Please try again in a moment.' }) };
  }
};
