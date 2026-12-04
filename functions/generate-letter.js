// functions/generate-letter.js
// POST body: { userId, sessionToken, fullName, phone, email, address, appDate, cvText,
//              jdText, jdUrl, targetPosition, extraPrompt }
//
// ── NOW A THIN "START" ENDPOINT, NOT THE WORKER ─────────────────────────────
// This used to do the actual AI generation synchronously, inside the request/
// response cycle. That meant it was racing Netlify's own edge/gateway layer,
// which (confirmed from real production request logs on 2026-12-03, not
// documentation) kills a synchronous function's client connection at roughly
// 30 seconds — an undocumented ceiling separate from the 60s "function
// execution" limit Netlify's docs describe. Four rounds of retuning this
// file's own internal deadline (27000 -> 54000 -> 22000 -> 26000ms) each
// "fixed" the specific failure just reported, only for a slightly slower
// request (a longer CV, a slower moment on the B.AI gateway, a continuation
// round) to lose the same race again — because no amount of internal
// budgeting changes an external cutoff this app doesn't control.
//
// PERMANENT FIX: move the actual (possibly slow) work to
// generate-letter-background.js, a Netlify BACKGROUND function (the
// "-background" filename suffix), which gets up to 15 minutes and whose
// caller never waits on it synchronously — so there's no ~30s race left to
// lose. This file now does only the fast parts: authenticate, validate the
// cheap/synchronous bits of the input, write a `letter_jobs` document with
// status:'pending', fire the background function (not awaited for
// completion — just kicked off), and return { jobId } in well under a
// second. The client (app.html) then polls generate-letter-status.js with
// that jobId until it flips to 'done' or 'error'. Response on success:
// { jobId }. Response when the user can't afford it: 402
// { error, code:'INSUFFICIENT_TOKENS', tokenBalance } (checked up front,
// before any job is even created, so a user who can't pay never gets a
// pending job that silently never completes).

const crypto = require('crypto');
const { getDb, authenticate, assertCanStart, errorResponse } = require('./lib/ai-billing');

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let parsedBody;
  try { parsedBody = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }
  const { userId, sessionToken, fullName, phone, email, address, appDate, cvText, jdText, jdUrl, targetPosition, extraPrompt } = parsedBody;

  if (!process.env.BAI_API_KEY) {
    console.error('generate-letter: Missing BAI_API_KEY');
    return { statusCode: 500, body: JSON.stringify({ error: 'We are unable to generate your letter right now. Please try again in a moment.' }) };
  }

  if (!targetPosition || targetPosition.trim().length < 2) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Please specify the position you are applying for.' }) };
  }
  if (!cvText || cvText.length < 20) {
    return { statusCode: 400, body: JSON.stringify({ error: 'CV text is required and must contain sufficient content' }) };
  }
  // A JD URL's own length/content can only be known after it's fetched
  // (deliberately moved to the background job, since that fetch alone can
  // take up to 15s — exactly the kind of slow step this file no longer
  // does synchronously). Only reject here when there's clearly nothing at
  // all to work with: no URL AND no usable pasted text.
  if (!jdUrl && (!jdText || jdText.length < 20)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Job description text is required and must contain sufficient content' }) };
  }

  try {
    const db = await getDb();
    const user = await authenticate(db, userId, sessionToken);

    // Same "can't pay anything" gate runBilledChat would apply anyway —
    // checked here too so a user with 0 CT gets an immediate, synchronous
    // 402 instead of a job that will just error out a few seconds later.
    assertCanStart(user);

    const jobId = crypto.randomUUID();
    await db.collection('letter_jobs').insertOne({
      _id: jobId,
      userId,
      status: 'pending',
      createdAt: new Date(),
      updatedAt: new Date()
    });

    // Fire the background worker. This POST resolves as soon as Netlify
    // accepts the invocation (a 202, effectively immediately) — it does NOT
    // wait for the actual letter generation to finish, so this stays fast
    // regardless of how long that takes. A short timeout here guards only
    // against the trigger call itself hanging (e.g. a DNS hiccup), not
    // against slow generation.
    const host = event.headers && (event.headers['x-forwarded-host'] || event.headers.host);
    if (!host) throw new Error('generate-letter: could not determine this site\'s own host to trigger the background job');
    const triggerUrl = `https://${host}/.netlify/functions/generate-letter-background`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      await fetch(triggerUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, userId, sessionToken, fullName, phone, email, address, appDate, cvText, jdText, jdUrl, targetPosition, extraPrompt }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    return { statusCode: 200, body: JSON.stringify({ jobId }) };

  } catch (error) {
    // If we get this far and still fail, no background job is reliably
    // running, so there's nothing for the client to poll — a normal
    // synchronous error response is correct here (this whole path is fast
    // auth/DB/trigger work, never the slow AI call itself).
    return errorResponse(error, 'We are unable to start your letter right now. Please try again in a moment.');
  }
};
