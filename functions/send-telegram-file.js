// functions/send-telegram-file.js
// POST body: { userId, sessionToken, fileBase64, filename, caption? }
//
// Delivers a file (PDF) generated client-side straight into the user's
// Telegram chat with the Duka Sira bot, via Telegram's sendDocument API.
//
// Why this exists: when Duka Sira is opened as a Telegram Mini App, Telegram's
// in-app browser cannot save/download files to the device at all — there is
// no filesystem access. The only way to get a generated PDF (merged jobs
// PDF, application letter, or letter+CV merge) into the user's hands in that
// context is to have the BOT deliver it as a normal chat message, which the
// user can then save from Telegram like any other received file.
//
// The PDF bytes are generated entirely client-side (pdf-lib/jsPDF) and never
// touch our database — they're sent here as base64, forwarded directly to
// Telegram, and never stored server-side.

const { MongoClient } = require('mongodb');
const https = require('https');
const { checkSession } = require('./lib/session');

const uri    = process.env.MONGODB_URI;
const client = new MongoClient(uri, { maxPoolSize: 10, minPoolSize: 1, maxIdleTimeMS: 30000 });

// IMPORTANT: this is NOT sized against Telegram's 50MB bot-upload limit —
// it's sized against Netlify's OWN synchronous-function request body cap,
// which is the real bottleneck here and was the actual cause of "merged PDF
// fails to send to the bot" reports. Netlify buffers a sync function's
// incoming request body up to ~6MB; the client sends the PDF as base64 (not
// raw bytes), which inflates it by ~33%, and the JSON wrapper
// ({userId, sessionToken, fileBase64, filename}) adds a little more on top.
// A merged PDF that's merely under the old 20MB ceiling (easy to hit when
// merging several scanned/photo-heavy PDFs, or a letter+long CV) therefore
// got silently rejected by Netlify's platform-level request-size limit
// BEFORE this function ever ran — which is why there was nothing to find in
// this function's own error logs: the request never reached it. 4MB of raw
// PDF bytes is the largest that reliably clears that whole pipeline with
// headroom; this is checked both here (server-side source of truth) and
// client-side in app.html's sendPdfToTelegramBot() (to fail fast with a
// clear message instead of a silent/opaque network error).
const MAX_FILE_BYTES = 4 * 1024 * 1024;

// Builds a multipart/form-data request body manually (no external
// dependency needed) for Telegram's sendDocument endpoint, which requires a
// real file upload rather than a URL or base64 field.
function buildMultipartBody(fields, fileField) {
  const boundary = '----CVcaseBoundary' + Date.now() + Math.random().toString(16).slice(2);
  const parts = [];

  for (const [key, value] of Object.entries(fields)) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    ));
  }

  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\n` +
    `Content-Type: ${fileField.contentType}\r\n\r\n`
  ));
  parts.push(fileField.buffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

  return { body: Buffer.concat(parts), boundary };
}

function sendDocumentToTelegram(botToken, chatId, fileBuffer, filename, caption) {
  return new Promise((resolve, reject) => {
    const fields = { chat_id: String(chatId) };
    if (caption) fields.caption = caption;

    const { body, boundary } = buildMultipartBody(fields, {
      name: 'document',
      filename,
      contentType: 'application/pdf',
      buffer: fileBuffer
    });

    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${botToken}/sendDocument`,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length
      }
    };

    const req = https.request(options, res => {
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

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { userId, sessionToken, fileBase64, filename, caption } = body;

  if (!userId || !fileBase64 || !filename) {
    return { statusCode: 400, body: JSON.stringify({ error: 'userId, fileBase64, and filename are required.' }) };
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    console.error('send-telegram-file: Missing Telegram bot token');
    return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to complete your request right now. Please try again in a moment.' }) };
  }

  let fileBuffer;
  try {
    fileBuffer = Buffer.from(fileBase64, 'base64');
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid file data.' }) };
  }
  if (fileBuffer.length === 0) {
    return { statusCode: 400, body: JSON.stringify({ error: 'File is invalid or empty.' }) };
  }
  if (fileBuffer.length > MAX_FILE_BYTES) {
    return { statusCode: 400, body: JSON.stringify({ error: 'This PDF is too large to send to Telegram (over ' + Math.floor(MAX_FILE_BYTES / (1024 * 1024)) + 'MB). Try merging fewer files, or smaller/lower-resolution PDFs.' }) };
  }

  try {
    await client.connect();
    const db       = client.db('cverve');
    const usersCol = db.collection('users');
    const tgCol    = db.collection('telegram_chats');

    const user = await usersCol.findOne({ phoneNumber: userId });
    if (!user) return { statusCode: 401, body: JSON.stringify({ error: 'User not found.' }) };
    if (!checkSession(user, sessionToken)) {
      return { statusCode: 401, body: JSON.stringify({ error: 'Session expired. Please log in again.' }) };
    }

    // Primary lookup is by phoneNumber (same identifier the client uses as
    // `userId`), but that's a plain string match — any formatting drift
    // between how a phone number ended up stored on the `users` account vs.
    // on this `telegram_chats` record (e.g. normalizePhone() in
    // telegram-webhook.js producing a different shape than whatever the web
    // signup flow stored) would make this miss even for a genuinely linked
    // user. tgUserId is a verified, format-free identifier that's written
    // identically to both collections whenever telegram-webhook.js links an
    // account, so fall back to it before concluding the user isn't linked.
    let tgRecord = await tgCol.findOne({ phoneNumber: userId });
    if ((!tgRecord || !tgRecord.chatId) && user.tgUserId) {
      tgRecord = await tgCol.findOne({ tgUserId: user.tgUserId });
    }
    if (!tgRecord || !tgRecord.chatId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Your Telegram isn\'t linked yet. Please link your phone number with the Duka Sira bot first.' })
      };
    }

    const safeFilename = filename.toString().replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 100) || 'document.pdf';

    const result = await sendDocumentToTelegram(botToken, tgRecord.chatId, fileBuffer, safeFilename, caption || null);

    if (!result.body || !result.body.ok) {
      console.error('send-telegram-file: Telegram API error', result.statusCode, result.body);
      return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to complete your request right now. Please try again in a moment.' }) };
    }

    return { statusCode: 200, body: JSON.stringify({ success: true }) };

  } catch (error) {
    console.error('send-telegram-file error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to complete your request right now. Please try again in a moment.' }) };
  }
};