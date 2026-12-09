// functions/generate-letter-status.js
// POST body: { userId, sessionToken, jobId }
//
// Polling companion to generate-letter.js's async job flow (see
// generate-letter-background.js for why this exists). The client calls this
// every couple of seconds with the jobId it got back from generate-letter.js
// until it reports status:'done' or status:'error'.
//
// Response: { status: 'pending' }
//        or { status: 'done', letterText, tokensUsed, tokenBalance }
//        or { status: 'error', error }
// 404 { error: 'Job not found' } if the jobId is unknown or belongs to a
// different user (never reveal whether a job exists for someone else).

const { getDb, authenticate, errorResponse } = require('./lib/ai-billing');

exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let parsedBody;
  try { parsedBody = JSON.parse(event.body); }
  catch { return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON' }) }; }
  const { userId, sessionToken, jobId } = parsedBody;

  if (!jobId) {
    return { statusCode: 400, body: JSON.stringify({ error: 'jobId is required' }) };
  }

  try {
    const db = await getDb();
    await authenticate(db, userId, sessionToken);

    const job = await db.collection('letter_jobs').findOne({ _id: jobId });
    // Same 404 whether the job genuinely doesn't exist or just belongs to
    // someone else — never confirm another user's jobId is real.
    if (!job || job.userId !== userId) {
      return { statusCode: 404, body: JSON.stringify({ error: 'Job not found' }) };
    }

    if (job.status === 'done') {
      // letterId is only ever present for a freeBypass (0-CT) generation —
      // see generate-letter-background.js. Its presence IS the "unpaid,
      // can't download yet" signal the client checks before letting
      // downloadLetterAsPdf()/mergeLetterTextWithCv() proceed.
      return { statusCode: 200, body: JSON.stringify({ status: 'done', letterText: job.letterText, tokensUsed: job.tokensUsed, tokenBalance: job.tokenBalance, letterId: job.letterId || null }) };
    }
    if (job.status === 'error') {
      return { statusCode: 200, body: JSON.stringify({ status: 'error', error: job.error || 'We are unable to generate your letter right now. Please try again in a moment.' }) };
    }
    return { statusCode: 200, body: JSON.stringify({ status: 'pending' }) };

  } catch (error) {
    return errorResponse(error, 'We are unable to check your letter\'s status right now. Please try again in a moment.');
  }
};
