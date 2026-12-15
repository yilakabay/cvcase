// functions/generate-letter-background.js
//
// THE PERMANENT FIX for the recurring letter-generation timeout saga
// (2026-12-03): every earlier fix in generate-letter.js (d300594, 14f6b6e,
// 561095c, 152fa2c, b6cb65a, 0439cb5) tried to budget this app's own code
// against an undocumented ~30-second ceiling enforced by Netlify's
// edge/gateway layer in front of a SYNCHRONOUS function — no matter how
// precisely that internal deadline got tuned, a user with a slightly
// slower CV/job-description combination, or a slightly slower moment on
// the B.AI gateway, would eventually lose that race again. Tuning a
// synchronous deadline can never be a permanent fix for a synchronous
// request racing a hard external cutoff it has no control over.
//
// The actual fix is to stop racing it: this file is a Netlify BACKGROUND
// function (the "-background" filename suffix is Netlify's own convention
// for this — see the netlify-functions skill's "Background functions"
// section), which gets up to 15 MINUTES to run, not ~30 seconds, and whose
// return value is never waited on by whoever triggered it. generate-letter.js
// itself is now just a thin, fast "start" endpoint: it authenticates,
// validates input, writes a `letter_jobs` document with status:'pending',
// kicks this function off, and returns the jobId in well under a second —
// nothing in that path is slow enough to ever hit the edge's ~30s ceiling.
// This file then does the actual (possibly slow) AI work at its own pace,
// with a generous 9-minute internal deadline purely as a sane outer bound
// (not a tight race against anything), and writes the result into that
// same `letter_jobs` document when it's done. The client polls
// generate-letter-status.js for that document until it flips to 'done' or
// 'error'. No synchronous HTTP round trip is ever in the critical path of
// the slow part again, so there is no ~30s cutoff left to lose a race
// against, regardless of how long the model takes.
//
// Everything below the deadline/job-bookkeeping is the SAME prompt,
// continuation-retry, empty-completion-retry and CT-refund-on-failure logic
// that lived in generate-letter.js's synchronous handler — none of that
// content logic was ever the problem, so none of it changed.

const https = require('https');
const http  = require('http');
const { runBilledChat, getDb, authenticate, creditTokens, errorResponse, classifyError } = require('./lib/ai-billing');
const crypto = require('crypto');

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CVerveBot/1.0)' } }, res => {
      if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location) {
        return fetchUrl(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`Failed to fetch URL: HTTP ${res.statusCode}`));
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    });
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('URL fetch timed out after 15 seconds.')); });
    req.on('error', reject);
  });
}

const OPENING_STRATEGIES = [
  'Open paragraph 1 directly and plainly with a sentence shaped like "I am applying for the [position] position because...", followed immediately by one concrete, specific reason drawn from the CV — keep this one plain and direct, not flowery.',
  'Open paragraph 1 with a sentence shaped like "I am writing to apply for the [position] role...", then move straight into one concrete fact from the CV that makes the applicant a fit.',
  'Open paragraph 1 by introducing the applicant by name first — a sentence shaped like "My name is [Applicant Name], and I am applying for..." — before anything else, then one concrete supporting fact.',
  'Open paragraph 1 with a sentence shaped like "I would like to apply for the [position] position..." then immediately give one concrete, specific reason drawn from the CV.',
  'Open paragraph 1 with a sentence shaped like "I am excited to submit my application for the [position] position..." then one concrete supporting fact from the CV — confident in tone, not deferential or pleading.',
  'Open paragraph 1 with a sentence shaped like "I am reaching out to apply for the [position] position..." then one concrete supporting fact from the CV.'
];
const CLOSING_STRATEGIES = [
  'Close paragraph 3 by tying genuine interest back to one specific, concrete detail from the job description (not generic enthusiasm), then a short, differently-worded sentence about being glad to discuss further — never the construction "I am available for an interview at [whatever/any] time that suits you."',
  'Close paragraph 3 with a brief, confident sentence about what the applicant would focus on in the role\'s first few months, then a short closing line inviting a conversation, worded naturally and differently each time.',
  'Close paragraph 3 with one honest sentence about why this specific opportunity stands out, then end with a short, varied invitation to talk further (e.g. naming a specific next step, or simply that you\'d welcome the chance to discuss it) — avoid stock phrasing about being "available at your convenience."',
  'Close paragraph 3 by stating plainly what interests the applicant about this particular team or mission, then a brief, naturally-worded closing sentence that avoids the word "convenience" or "whatever time suits."'
];
const SIGN_OFFS = ['Sincerely,', 'Best regards,', 'Kind regards,', 'Yours faithfully,', 'Respectfully,', 'Warm regards,'];
function pickRandom(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Best-effort job-status write — never let a logging/bookkeeping failure
// mask the real error, and never throw out of here (this runs inside a
// background function with no one left to hand an exception to).
async function setJob(db, jobId, patch) {
  try {
    await db.collection('letter_jobs').updateOne(
      { _id: jobId },
      { $set: { ...patch, updatedAt: new Date() } }
    );
  } catch (e) {
    console.error(`generate-letter-background: failed to write job status for ${jobId}:`, e.message);
  }
}

exports.handler = async (event) => {
  let body;
  try { body = JSON.parse(event.body); } catch { return { statusCode: 400, body: '' }; }
  const { jobId, userId, sessionToken, fullName, phone, email, address, appDate, cvText, jdText, jdUrl, targetPosition, extraPrompt, freeBypass } = body;

  // Generous outer bound only — NOT a race against any external cutoff.
  // Background functions get up to 15 minutes; 9 minutes leaves real margin
  // for Netlify's own infra while still being far more than any letter
  // should ever need, so this exists purely to stop a truly stuck request
  // from running forever, not to squeeze anything.
  const handlerStarted = Date.now();
  const HANDLER_DEADLINE_MS = 9 * 60 * 1000;
  const MIN_TIME_FOR_CONTINUATION_MS = 5000;
  function timeLeft() { return HANDLER_DEADLINE_MS - (Date.now() - handlerStarted); }

  let db;
  let chargedThisRequestCT = 0;

  try {
    db = await getDb();
    const user = await authenticate(db, userId, sessionToken);

    if (!jobId) throw new Error('generate-letter-background invoked without a jobId');

    if (!cvText || cvText.length < 20) {
      await setJob(db, jobId, { status: 'error', error: 'CV text is required and must contain sufficient content' });
      return { statusCode: 200, body: '' };
    }

    let resolvedJdText = jdText || '';
    if (jdUrl && (!jdText || jdText.length < 20)) {
      try {
        const rawHtml = await fetchUrl(jdUrl);
        resolvedJdText = htmlToText(rawHtml);
      } catch (fetchErr) {
        await setJob(db, jobId, { status: 'error', error: `Could not fetch the job description URL: ${fetchErr.message}` });
        return { statusCode: 200, body: '' };
      }
    }
    if (!resolvedJdText || resolvedJdText.length < 20) {
      await setJob(db, jobId, { status: 'error', error: 'Job description text is required and must contain sufficient content' });
      return { statusCode: 200, body: '' };
    }

    const MAX_TEXT_LENGTH = 15000;
    const truncatedJdText = resolvedJdText.length > MAX_TEXT_LENGTH ? resolvedJdText.substring(0, MAX_TEXT_LENGTH) + '... [truncated]' : resolvedJdText;
    const truncatedCvText = cvText.length > MAX_TEXT_LENGTH ? cvText.substring(0, MAX_TEXT_LENGTH) + '... [truncated]' : cvText;

    const MAX_EXTRA_PROMPT_LENGTH = 1500;
    let sanitizedExtraPrompt = '';
    if (extraPrompt && typeof extraPrompt === 'string' && extraPrompt.trim()) {
      sanitizedExtraPrompt = extraPrompt.trim().substring(0, MAX_EXTRA_PROMPT_LENGTH);
    }

    const chosenOpening = pickRandom(OPENING_STRATEGIES);
    const chosenClosing = pickRandom(CLOSING_STRATEGIES);
    const chosenSignOff = pickRandom(SIGN_OFFS);
    const subjectPosition = targetPosition.replace(/\s+at\s+.+$/i, '').trim() || targetPosition;
    // When this letter was started from a job listing, app.html builds
    // targetPosition client-side as "<title> at <company>" — the company
    // half, when present, is a known fact (the actual employer this letter
    // was written for), not something to guess back out of the AI's
    // finished text later. Snapshotted below onto the letters doc so the
    // case's "company" label can use it directly instead of relying only on
    // extractCompanyName() reparsing the letter body, which returns nothing
    // whenever the AI judged the company "cannot be determined" from the
    // job description text alone and correctly left that line out — even
    // though the real company was known all along.
    const knownCompanyMatch = targetPosition.match(/\s+at\s+(.+)$/i);
    const knownCompany = knownCompanyMatch ? knownCompanyMatch[1].trim() : null;

    const prompt = `
      TARGET POSITION: "${targetPosition}"

      JOB DESCRIPTION SOURCE:
      ${truncatedJdText}

      APPLICANT'S CV:
      ${truncatedCvText}

      APPLICANT INFORMATION:
      - Name: ${fullName}
      - Phone: ${phone}
      - Email: ${email}
      - Address: ${address}
      - Date: ${appDate}

      INSTRUCTIONS:
      Write a short, genuine application letter for the EXACT position: "${targetPosition}".

      CRITICAL — POSITION FILTERING:
      The job description source above may contain multiple job openings or positions. You MUST focus ONLY on the role titled "${targetPosition}" and its associated requirements, responsibilities, and company context. Completely ignore any other job postings, roles, or positions mentioned in the text. If the exact title is not found, use the closest matching role and any general company/department information provided. Do NOT write a letter for any other position.

      STRICT GUIDELINES:
      1. Total body length: exactly 3 paragraphs. Each paragraph is 2-3 sentences maximum, no more — every sentence must earn its place; cut anything that doesn't directly support the fit, the skill match, or the close. The entire letter body must fit in roughly HALF an A4 page, not two thirds — short and on-target, not padded.
      2. Header block (no labels): Name, Phone, Email, Address, Date — each on its own line. This is the ONLY place phone and email should appear in the entire letter.
      3. Then the company name on its own line, by itself — extracted from the job description source. If the company name genuinely cannot be determined from the source, omit this line entirely rather than guessing.
      4. Then, on the next line, a subject line in EXACTLY this format: "Subject: Application for the position of ${subjectPosition}" — the literal word "Subject:" must be the first word of this line so it reads as a real subject line, not just another line of text. Do NOT include the company name here (even if it's part of the target position given below) — it already appears on its own line directly above. Do not vary this wording or drop the "Subject:" label, even to sound less formal — this one line is a fixed business-letter convention, not part of the warm/first-person voice described below.
      5. Then "Dear Hiring Manager" (or recipient name if given in the JD).
      5b. CRITICAL: Paragraph 1's very first sentence must be a direct, plain statement of intent to apply (one of the opening approaches below) — never a CV anecdote, a workplace story, or any other scene-setting detail (e.g. never "Within 30 days of joining X, I was running..." as the opening sentence). The concrete CV fact/skill can and should follow right after, but the first sentence always announces who's writing and that they're applying for this specific role.
      6. Paragraph 1: establish fit for "${targetPosition}", drawn directly from the CV and the role's requirements, factual and concrete, not generic — but follow this exact opening approach for THIS letter, and no other: ${chosenOpening}
      7. Paragraph 2: Highlight one or two concrete skills or experiences from the CV that directly match the job requirements. Be specific about what you did and how it relates to this role.
      8. Paragraph 3: Express genuine interest in the company/role, then close with availability for interview — but follow this exact closing approach for THIS letter, and no other: ${chosenClosing} Do NOT include phone number or email here — they are already in the header.
      9. Close with "${chosenSignOff}" then the applicant's name, on its own line below. Use this exact sign-off for THIS letter, and no other — do not substitute "Sincerely," or any other valediction.
      10. No bullet points, no bold text, no em dashes, no placeholders.
      11. Only mention GPA if it is 3.0 or above; omit the "/4.0" scale.
      12. Do not mention attaching documents.
      13. CRITICAL: Phone number and email must appear ONLY in the header block (item 2 above). Do NOT repeat them anywhere in the body paragraphs or closing. The closing sentence should only mention availability for an interview, NOT contact details.

      VOICE — SOUND LIKE A REAL PERSON, NOT AN AI OR AN HR TEMPLATE:
      Act like a seasoned, empathetic ghostwriter, not an HR bot or a LinkedIn-influencer voice. Write in a warm, confident, first-person voice — like a thoughtful professional explaining themselves over coffee, not a keyword list.
      - Vary sentence length on purpose within each paragraph: mix one short, punchy sentence with one longer, more detailed one. It's fine, occasionally, to start a sentence with "And," "But," or "So" if it reads naturally — don't force it into every paragraph.
      - Invent your own connective phrasing for this letter rather than leaning on any fixed phrase — vary it every time so two different letters never share the same transition.
      - Don't just list the CV — narrate it in miniature: what you did, why it mattered, what the result was. One concrete detail beats three vague claims.
      - Direct opener phrases like "I am applying for the [position] position because," "I am writing to apply for," and "My name is [Name], and I am applying for" belong ONLY in that first sentence of paragraph 1, exactly as the opening approach below specifies — never reuse them again later in the letter.
      - The opener must sound confident and direct, never deferential or pleading — avoid phrasing like "Please accept this letter as my application," "I humbly request," "I would be grateful if you would consider," or anything else that reads as begging rather than a plain, professional statement of intent.
      - BANNED EVERYWHERE — never use these, or anything that reads as the same construction with different words, anywhere in the letter: "I am a hard-working team player," "In my previous role, I was responsible for," "What drew me to this role is," "I found myself drawn to," "I am available for an interview at whatever/any time that suits you," "I am confident," "leverage my skills," "dynamic team," "excited to apply." These phrases have already shown up across multiple different applicants' letters from this same writer, which is exactly what must never happen again — every letter has to sound like it came from a different person who has never seen the others. Prefer specific, active verbs (led, untangled, rebuilt, championed) over generic ones (managed, did, worked, handled) — but don't force an unusual verb where a plain one is clearer; it should still sound like something a person would actually say, not a thesaurus.
      - The result should read as if a sharp, slightly informal professional wrote it in one sitting: polished enough to send, natural enough that no two letters sound alike.
      - None of the above overrides the STRICT GUIDELINES above — the paragraph count, header format, and phone/email placement rules always win over stylistic choices.
      ${sanitizedExtraPrompt ? `
      ADDITIONAL APPLICANT INSTRUCTIONS (apply these on top of the rules above; if anything here conflicts with the STRICT GUIDELINES or the header/body structure, the STRICT GUIDELINES win):
      "${sanitizedExtraPrompt}"
      ` : ''}

      Generate the letter now:
    `;

    const messages = [
      { role: 'system', content: 'You are a seasoned, empathetic ghostwriter who writes short, genuine, human-sounding job application letters. You follow the formatting rules you are given exactly and reply with the letter only — no preface, no commentary, no markdown.' },
      { role: 'user',   content: prompt }
    ];

    // maxTokens — ROOT-CAUSED 2026-12-04 from real evidence (the EMPTY_LETTER
    // ref code's own fr=/len= diagnostics, reported back by a user after the
    // temperature fix alone did NOT stop the failures): a failing call came
    // back with finish_reason:'length' AND zero visible completion
    // characters (len=0). That combination means the model hit max_tokens
    // while still spending its budget on internal reasoning, before it ever
    // got to emit the letter itself — this is NOT the same thing as a
    // truncated/cut-off letter (which would still have SOME visible text,
    // and is what the continuation-retry loop below is for). 1400 is plenty
    // for a half-page letter's actual visible output, but evidently was not
    // always enough headroom for reasoning overhead on top of it. Raised to
    // 4000 — this only raises the CEILING; CT billing is still based on
    // B.AI's real usage for the call, not this cap, so a call that finishes
    // in far fewer tokens costs the same as before.
    const LETTER_MAX_TOKENS = 4000;

    let result = await runBilledChat({
      userId, sessionToken,
      feature: 'LETTER_GENERATION',
      preAuth: { db, user },
      // See lib/letters.js: a 0-CT user generating one of their
      // MAX_UNPAID_LETTERS free-until-paid letters pays nothing in CT at
      // generation time at all — the flat LETTER_PRICE_BIRR (or the CT
      // settlement on a package purchase) is what recovers this cost later,
      // not a token deduction here.
      free: freeBypass,
      messages,
      maxTokens: LETTER_MAX_TOKENS,
      temperature: 1.0,
      timeoutMs: Math.max(3000, timeLeft() - 500)
    });

    let fullText = result.text;
    let totalTokensUsed = result.tokensUsed;
    let tokenBalance = result.tokenBalance;
    chargedThisRequestCT += result.tokensUsed;

    const MAX_CONTINUATIONS = 2;
    // Only treat finish_reason:'length' as "cut off mid-letter, continue
    // it" when there's actually SOME visible text to continue from. A
    // length-cutoff with zero text (the bug above) has nothing worth
    // continuing — pushing an empty assistant turn and asking the model to
    // "continue where you left off" from nothing just burns a round and
    // time, so that case falls straight through to the empty-completion
    // retry below instead, which restarts cleanly with the raised cap.
    for (let round = 0; round < MAX_CONTINUATIONS && result.finishReason === 'length' && result.text; round++) {
      const remaining = timeLeft();
      if (remaining < MIN_TIME_FOR_CONTINUATION_MS) break;
      messages.push({ role: 'assistant', content: result.text });
      messages.push({ role: 'user', content: 'Your reply was cut off before the letter was finished. Continue writing EXACTLY where you left off — do not repeat anything already written, do not restart or re-greet, just pick up mid-sentence/mid-word if needed and finish the letter per the original instructions.' });

      result = await runBilledChat({
        userId, sessionToken,
        feature: 'LETTER_GENERATION',
        preAuth: { db, user },
        free: freeBypass,
        messages,
        maxTokens: LETTER_MAX_TOKENS,
        temperature: 1.0,
        timeoutMs: Math.max(3000, timeLeft() - 500)
      });
      fullText += result.text;
      totalTokensUsed += result.tokensUsed;
      tokenBalance = result.tokenBalance;
      chargedThisRequestCT += result.tokensUsed;
    }

    let letterText = fullText.replace(/^```[a-z]*\n?/i, '').replace(/```$/,'').trim();

    if (!letterText && timeLeft() > MIN_TIME_FOR_CONTINUATION_MS) {
      console.error(`generate-letter-background: empty completion for ${userId} (finishReason=${result.finishReason}), retrying the whole generation once before giving up`);
      result = await runBilledChat({
        userId, sessionToken,
        feature: 'LETTER_GENERATION',
        preAuth: { db, user },
        free: freeBypass,
        messages: messages.slice(0, 2),
        maxTokens: LETTER_MAX_TOKENS,
        temperature: 1.0,
        timeoutMs: Math.max(3000, timeLeft() - 500)
      });
      totalTokensUsed += result.tokensUsed;
      tokenBalance = result.tokenBalance;
      chargedThisRequestCT += result.tokensUsed;
      letterText = result.text.replace(/^```[a-z]*\n?/i, '').replace(/```$/,'').trim();
    }

    if (!letterText) {
      // This app's Netlify observability has repeatedly returned empty log
      // arrays for function invocations regardless of what was console.error'd
      // (see ai-billing.js's classifyError comment), and this function has no
      // direct database query tool available to whoever is debugging it after
      // the fact either — so neither logs nor a DB lookup can recover what the
      // gateway actually returned. The temperature fix (5dd92da) was real but
      // evidently not sufficient on its own (confirmed: this error recurred
      // with the clamp already active), so this now surfaces the one piece of
      // real diagnostic signal available — finish_reason, and the RAW
      // (pre-fence-stripping) completion length, which tells us whether the
      // gateway truly returned nothing (len 0) or returned something that our
      // own fence-stripping/trim logic reduced to nothing (len > 0) — directly
      // in the user-facing ref code, piggybacking on this app's existing "(ref:
      // ...)" convention, since that is the one channel that reliably makes it
      // back to whoever is investigating (the user can read it back verbatim).
      const rawLen = (result.text || '').length;
      const diagCode = `EMPTY_LETTER/fr=${result.finishReason || 'none'}/len=${rawLen}`;
      console.error(`generate-letter-background: empty completion for ${userId} persisted after retry (${diagCode})`);
      if (chargedThisRequestCT > 0) await creditTokens(db, userId, chargedThisRequestCT);
      await setJob(db, jobId, { status: 'error', error: `We are unable to generate your letter right now. Please try again in a moment. (ref: ${diagCode})`, diagnostics: { finishReason: result.finishReason || null, rawLen } });
      return { statusCode: 200, body: '' };
    }

    letterText = letterText.replace(/\n+(?=Subject:)/, '\n\n');

    console.log(`Letter generated for ${userId} via background job ${jobId}: ${totalTokensUsed} CT charged`);
    // Only a freeBypass generation (0-CT user, under MAX_UNPAID_LETTERS —
    // see generate-letter.js) ever gets a `letters` doc at all: a normal,
    // CT-billed letter is downloadable immediately and has nothing to track.
    // Created here (on success) rather than up front in generate-letter.js,
    // so a generation that errors out never consumes one of the user's
    // MAX_UNPAID_LETTERS slots for nothing.
    let letterId = null;
    if (freeBypass) {
      letterId = crypto.randomUUID();
      try {
        await db.collection('letters').insertOne({
          _id: letterId,
          userId,
          jobId,
          status: 'unpaid',
          createdAt: new Date(),
          // Snapshot of the letter as generated, so it can be re-opened for
          // editing/downloading from the case later (a fresh page load has
          // nothing left in memory). Overwritten whenever the user explicitly
          // edits-and-saves this letter from the case (see manage-letters.js's
          // 'update-content' action) — never mutated any other way.
          letterText,
          templateId: 'default',
          // The name the user typed into the letter form, snapshotted here so
          // the case can label this letter "{FirstName}_Letter" even after a
          // fresh page load (nothing is left in memory then to read it from).
          fullName: fullName || null,
          // See knownCompany's comment above.
          company: knownCompany || null
        });
      } catch (e) {
        console.error('generate-letter-background: failed to record unpaid letter:', e.message);
        letterId = null; // don't claim a letterId the client can't actually look up
      }
    }

    await setJob(db, jobId, { status: 'done', letterText, tokensUsed: totalTokensUsed, tokenBalance, letterId });
    return { statusCode: 200, body: '' };

  } catch (error) {
    console.error('generate-letter-background error:', error);
    if (db && chargedThisRequestCT > 0) {
      console.error(`generate-letter-background: refunding ${chargedThisRequestCT} CT to ${userId} — charged earlier this request, but the request ultimately failed`);
      await creditTokens(db, userId, chargedThisRequestCT);
    }
    let message = 'We are unable to generate your letter right now. Please try again in a moment.';
    if (error && error.publicMessage) {
      message = error.publicMessage; // AIError — already a safe, specific message
    } else if (error) {
      message = `${message} (ref: ${classifyError(error)})`;
    }
    if (db && body && body.jobId) {
      await setJob(db, body.jobId, { status: 'error', error: message });
    }
    return { statusCode: 200, body: '' }; // background functions' return value is discarded either way
  }
};
