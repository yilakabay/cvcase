// functions/temp-pdf.js
// POST { action:'chunk',  id, index, dataBase64 }           -> append one chunk
// POST { action:'finish', id, totalChunks, filename }       -> assemble + finalize
// GET  ?id=<id>                                             -> stream the PDF once, then delete it
//
// Why this exists: send-telegram-file.js's bot-chat delivery has a hard
// ceiling (see its own header comment) imposed by Netlify's synchronous
// function request-body cap — a merged PDF whose raw size is much over
// ~4MB can never be delivered that way, no matter how the request is
// shaped, because Netlify rejects the oversized request before any function
// code runs. But that only applies to the file travelling INSIDE a single
// request body. This endpoint works around that the standard way: the
// client splits the file into several small chunks (each well under the
// per-request cap) and uploads them one request at a time; this function
// reassembles them into one blob in Netlify Blobs, and hands back a plain
// HTTPS URL. That URL is then used two ways from app.html:
//   - Telegram Mini Apps with Bot API >= 8.0 can call
//     Telegram.WebApp.downloadFile({url, file_name}) to trigger the native
//     Telegram app's own download manager — Telegram's OWN client fetches
//     the URL directly, completely outside our function's request-body
//     limits, so file size here is only bounded by MAX_TOTAL_BYTES below.
//   - Anywhere else (older Telegram clients, or just opened as a browser
//     fallback), window.open(url) lets the system/external browser download
//     it directly.
//
// Each finalized blob is meant to be fetched exactly once, right after a
// merge — so GET deletes it immediately after a successful read. A blob
// that's never collected (e.g. the user abandoned the merge) is cleaned up
// on a best-effort basis by CHUNK_TTL_MS: any GET for an expired id (or any
// leftover chunk past its TTL) is treated as gone, since nothing in this app
// re-reads a chunk entry outside the upload flow that created it.
const { getStore } = require('@netlify/blobs');

const CHUNK_TTL_MS     = 10 * 60 * 1000;        // 10 minutes — generous for an upload-then-immediately-download flow
const MAX_CHUNK_BYTES  = 3 * 1024 * 1024;       // raw bytes per chunk — safely under Netlify's buffered request-body cap
const MAX_CHUNKS       = 16;                    // 16 * 3MB = 48MB raw ceiling, under Telegram's own 50MB bot/file sanity limit
const MAX_TOTAL_BYTES  = 48 * 1024 * 1024;

function store() {
  return getStore({ name: 'temp-pdf-downloads', consistency: 'strong' });
}

function chunkKey(id, index) { return `chunk/${id}/${index}`; }
function fileKey(id)         { return `file/${id}`; }

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  const s = store();

  if (event.httpMethod === 'GET') {
    const id = event.queryStringParameters && event.queryStringParameters.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
      return { statusCode: 400, body: 'Missing or invalid id' };
    }
    try {
      const entry = await s.getWithMetadata(fileKey(id), { type: 'arrayBuffer' });
      if (!entry || !entry.data) return { statusCode: 404, body: 'Not found or already downloaded' };

      const meta = entry.metadata || {};
      if (meta.createdAt && (Date.now() - meta.createdAt) > CHUNK_TTL_MS) {
        await s.delete(fileKey(id)).catch(() => {});
        return { statusCode: 404, body: 'This download link has expired' };
      }

      const filename = (meta.filename || 'document.pdf').toString().replace(/[^a-zA-Z0-9._\-]/g, '_').slice(0, 100) || 'document.pdf';
      const buf = Buffer.from(entry.data);

      // One-time download: remove it right after a successful read so this
      // transient store never accumulates files beyond their single use.
      await s.delete(fileKey(id)).catch(() => {});

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store'
        },
        isBase64Encoded: true,
        body: buf.toString('base64')
      };
    } catch (error) {
      console.error('temp-pdf GET error:', error);
      return { statusCode: 500, body: 'Could not retrieve file' };
    }
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }

  const { action, id } = body;
  if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing or invalid id' }) };
  }

  try {
    if (action === 'chunk') {
      const { index, dataBase64 } = body;
      if (typeof index !== 'number' || index < 0 || index >= MAX_CHUNKS) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid chunk index' }) };
      }
      if (!dataBase64) return { statusCode: 400, body: JSON.stringify({ error: 'Missing chunk data' }) };

      let buf;
      try { buf = Buffer.from(dataBase64, 'base64'); }
      catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid chunk data' }) }; }

      if (buf.length === 0 || buf.length > MAX_CHUNK_BYTES + 1024) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Chunk is invalid or too large' }) };
      }

      await s.set(chunkKey(id, index), buf, { metadata: { createdAt: Date.now() } });
      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    }

    if (action === 'finish') {
      const { totalChunks, filename } = body;
      if (typeof totalChunks !== 'number' || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid totalChunks' }) };
      }

      const parts = [];
      let totalBytes = 0;
      for (let i = 0; i < totalChunks; i++) {
        const part = await s.get(chunkKey(id, i), { type: 'arrayBuffer' });
        if (!part) {
          return { statusCode: 400, body: JSON.stringify({ error: `Missing chunk ${i} — upload it before finishing.` }) };
        }
        const buf = Buffer.from(part);
        totalBytes += buf.length;
        if (totalBytes > MAX_TOTAL_BYTES) {
          return { statusCode: 400, body: JSON.stringify({ error: 'File is too large.' }) };
        }
        parts.push(buf);
      }

      const full = Buffer.concat(parts);
      await s.set(fileKey(id), full, {
        metadata: { createdAt: Date.now(), filename: (filename || 'document.pdf').toString().slice(0, 100) }
      });

      // Chunks are now folded into the one finalized blob — clean them up
      // so this transient store doesn't keep two copies of the same file.
      await Promise.all(Array.from({ length: totalChunks }, (_, i) => s.delete(chunkKey(id, i)).catch(() => {})));

      return { statusCode: 200, body: JSON.stringify({ success: true }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };
  } catch (error) {
    console.error('temp-pdf POST error:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to complete your request right now. Please try again in a moment.' }) };
  }
};
