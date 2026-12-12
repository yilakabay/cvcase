// letter-templates/_shared.js
//
// Small helper functions shared by every "structurally custom" letter
// template — one that registers its own renderFull(doc, ctx) function
// instead of the plain {style} recipe (see letter-templates/default.js
// for that simpler kind). Pulled out here once two such templates
// (navy-contact.js, navy-banner.js) needed the exact same word-wrap,
// justify and contact-icon drawing code, rather than copy-pasting it
// into every new template file.
//
// Loaded as a plain (non-deferred) <script> in app.html, before any
// template file that uses it (see app.html's comment on why `defer`
// would be unsafe here, same reasoning as default.js/navy-contact.js).
//
// parseGeneratedLetterBody(rawText) — pulls just the "Subject: ..."
// line, the greeting, and the body paragraphs out of the AI-generated
// letter text. functions/generate-letter.js's prompt makes the AI write
// its own full header/subject/sign-off block, which the plain "default"
// template just prints as-is — but a template with its own hand-drawn
// header/signature needs only the middle part, or it would repeat the
// name/subject/sign-off twice. Falls back to showing the raw text as one
// paragraph if the shape doesn't match (e.g. a hand-edited letter).
// The sign-off itself is never fixed to one phrase — the AI picks one of
// six at random per letter (see generate-letter-background.js's
// SIGN_OFFS), and the user can hand-edit it in the letter editor. Every
// template used to hardcode its own closing word (e.g. always "Kind
// regards,") regardless of what was actually written/edited, so an edit
// made in one template (or the random choice made at generation time)
// silently reverted back to that template's fixed word in every other
// template and after any edit-and-save. `signOff` below is the actual
// phrase found in the text (with its own trailing comma kept), so every
// template can draw what was really written instead of its own guess.
function parseGeneratedLetterBody(rawText) {
    const lines = (rawText || '').split(/\r?\n/);
    const subjectIdx = lines.findIndex(l => /^\s*subject\s*:/i.test(l));
    const signOffPhrases = ['sincerely,', 'best regards,', 'kind regards,', 'yours faithfully,', 'respectfully,', 'warm regards,'];
    let signOffIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (signOffPhrases.includes(lines[i].trim().toLowerCase())) { signOffIdx = i; break; }
    }

    if (subjectIdx === -1 || signOffIdx === -1 || signOffIdx <= subjectIdx) {
        return { subjectText: 'Job Application', greeting: 'Dear Hiring Manager', bodyParagraphs: [(rawText || '').trim()].filter(Boolean), signOff: 'Sincerely,' };
    }

    const subjectText = lines[subjectIdx].replace(/^\s*subject\s*:\s*/i, '').trim() || 'Job Application';
    const signOff = lines[signOffIdx].trim();

    let greetingIdx = subjectIdx + 1;
    while (greetingIdx < signOffIdx && lines[greetingIdx].trim() === '') greetingIdx++;
    const greeting = (lines[greetingIdx] || 'Dear Hiring Manager').trim().replace(/[:,]\s*$/, '');

    const bodyText = lines.slice(greetingIdx + 1, signOffIdx).join('\n').trim();
    const bodyParagraphs = bodyText
        .split(/\n\s*\n/)
        .map(p => p.replace(/\s*\n\s*/g, ' ').trim())
        .filter(Boolean);

    return { subjectText, greeting, bodyParagraphs: bodyParagraphs.length ? bodyParagraphs : [bodyText].filter(Boolean), signOff };
}

// Greedy word-wrap into arrays of words (not pre-joined strings) so
// drawJustifiedParagraph() can re-space them per line.
function wrapPlainTextLines(doc, text, maxW, font, style, size) {
    doc.setFont(font, style);
    doc.setFontSize(size);
    const words = (text || '').split(/\s+/).filter(Boolean);
    const spaceW = doc.getTextWidth(' ');
    const lines = [];
    let cur = [], curW = 0;
    for (const w of words) {
        const ww = doc.getTextWidth(w);
        const extra = cur.length ? spaceW : 0;
        if (curW + extra + ww > maxW && cur.length) {
            lines.push(cur);
            cur = [w]; curW = ww;
        } else {
            cur.push(w); curW += extra + ww;
        }
    }
    if (cur.length) lines.push(cur);
    return lines.length ? lines : [[]];
}

// Draws one paragraph, both edges aligned (justified) on every line
// except the last, which is left-aligned — the standard justified-text
// convention both reference images use. Returns the y position after
// the paragraph (caller adds its own paragraph spacing on top).
function drawJustifiedParagraph(doc, text, x, y, maxW, font, size, color, lineHeight) {
    const lines = wrapPlainTextLines(doc, text, maxW, font, 'normal', size);
    doc.setFont(font, 'normal');
    doc.setFontSize(size);
    doc.setTextColor(color[0], color[1], color[2]);
    lines.forEach((words, i) => {
        const isLast = i === lines.length - 1;
        if (isLast || words.length === 1) {
            doc.text(words.join(' '), x, y);
        } else {
            const widths = words.map(w => doc.getTextWidth(w));
            const totalW = widths.reduce((a, b) => a + b, 0);
            const gap = (maxW - totalW) / (words.length - 1);
            let cx = x;
            words.forEach((w, wi) => {
                doc.text(w, cx, y);
                cx += widths[wi] + gap;
            });
        }
        y += lineHeight;
    });
    return y;
}

// Rich-text variant of parseGeneratedLetterBody(): works directly off the
// edited letter's HTML (ctx.rawHtml, set in app.html's buildLetterPdfDoc())
// instead of the flattened plain text, so inline formatting — bold, italic
// — made in the letter editor survives into templates that draw their own
// header/footer and only print the middle of the letter. Uses app.html's
// own parseHtmlBlocks(html) (loaded by the time this is ever called, since
// it only runs on user interaction, long after all scripts have loaded) to
// get the same {align, segments:[{text,bold,italic,...}]} shape its default
// style-only template already renders bold/italic from. Falls back to the
// plain parser (wrapping each paragraph as one unformatted run) whenever
// there's no HTML yet, parseHtmlBlocks isn't available, or the letter's
// shape doesn't match what's expected (hand-edited into something the
// subject/sign-off scan can't find) — exactly the same safety net
// parseGeneratedLetterBody() already had.
function parseGeneratedLetterBodyRich(ctx) {
    const rawText = (ctx && ctx.rawText) || '';
    const plainFallback = () => {
        const plain = parseGeneratedLetterBody(rawText);
        return {
            subjectText: plain.subjectText,
            greeting: plain.greeting,
            bodyParagraphs: plain.bodyParagraphs.map(p => [{ text: p, bold: false, italic: false }])
        };
    };

    if (!ctx || !ctx.rawHtml || typeof parseHtmlBlocks !== 'function') return plainFallback();

    try {
        const blocks = parseHtmlBlocks(ctx.rawHtml); // [{align, segments:[{text,bold,italic,...}]}]
        const blockText = b => b.segments.map(s => s.text).join('');
        const subjectIdx = blocks.findIndex(b => /^\s*subject\s*:/i.test(blockText(b)));
        const signOffPhrases = ['sincerely,', 'best regards,', 'kind regards,', 'yours faithfully,', 'respectfully,', 'warm regards,'];
        let signOffIdx = -1;
        for (let i = blocks.length - 1; i >= 0; i--) {
            if (signOffPhrases.includes(blockText(blocks[i]).trim().toLowerCase())) { signOffIdx = i; break; }
        }
        if (subjectIdx === -1 || signOffIdx === -1 || signOffIdx <= subjectIdx) return plainFallback();

        const subjectText = blockText(blocks[subjectIdx]).replace(/^\s*subject\s*:\s*/i, '').trim() || 'Job Application';
        const signOff = blockText(blocks[signOffIdx]).trim();

        let greetingIdx = subjectIdx + 1;
        while (greetingIdx < signOffIdx && blockText(blocks[greetingIdx]).trim() === '') greetingIdx++;
        const greeting = (blockText(blocks[greetingIdx]) || 'Dear Hiring Manager').trim().replace(/[:,]\s*$/, '');

        // Group the remaining blocks into paragraphs, splitting on blank
        // blocks the same way the plain parser splits on blank lines — but
        // keep each paragraph's rich segments instead of flattening to a
        // string, so bold/italic runs survive.
        const bodyBlocks = blocks.slice(greetingIdx + 1, signOffIdx);
        const bodyParagraphs = [];
        let cur = [];
        bodyBlocks.forEach(b => {
            const txt = blockText(b);
            if (txt.trim() === '') {
                if (cur.length) { bodyParagraphs.push(cur); cur = []; }
            } else {
                if (cur.length) cur.push({ text: ' ', bold: false, italic: false });
                cur.push(...b.segments);
            }
        });
        if (cur.length) bodyParagraphs.push(cur);

        return {
            subjectText, greeting, signOff,
            bodyParagraphs: bodyParagraphs.length ? bodyParagraphs : [[{ text: rawText.trim(), bold: false, italic: false }]]
        };
    } catch (e) {
        return plainFallback();
    }
}

// Rich-text word-wrap + draw for one paragraph, carrying each word's own
// bold/italic (from parseGeneratedLetterBodyRich()'s segments) through to
// the PDF — the rich-text counterpart of drawJustifiedParagraph(), used
// wherever a template wants an edited letter's bold/italic to actually
// show. justify=true both-edges-aligns every line except the last (same
// convention as drawJustifiedParagraph); justify=false is plain
// left-aligned, for templates that don't justify their body text.
function drawRichParagraph(doc, segments, x, y, maxW, font, size, color, lineHeight, justify) {
    const words = [];
    (segments || []).forEach(seg => {
        (seg.text || '').split(/(\s+)/).forEach(part => {
            if (part === '' || /^\s+$/.test(part)) return;
            words.push({ text: part, bold: !!seg.bold, italic: !!seg.italic });
        });
    });
    if (!words.length) return y;

    const styleOf = w => (w.bold && w.italic) ? 'bolditalic' : w.bold ? 'bold' : w.italic ? 'italic' : 'normal';
    const widthOf = w => { doc.setFont(font, styleOf(w)); doc.setFontSize(size); return doc.getTextWidth(w.text); };
    doc.setFont(font, 'normal'); doc.setFontSize(size);
    const spaceW = doc.getTextWidth(' ');

    const lines = [];
    let cur = [], curW = 0;
    words.forEach(w => {
        const ww = widthOf(w);
        const extra = cur.length ? spaceW : 0;
        if (curW + extra + ww > maxW && cur.length) {
            lines.push(cur);
            cur = [w]; curW = ww;
        } else {
            cur.push(w); curW += extra + ww;
        }
    });
    if (cur.length) lines.push(cur);

    doc.setTextColor(color[0], color[1], color[2]);
    lines.forEach((lineWords, i) => {
        const isLast = i === lines.length - 1;
        if (!justify || isLast || lineWords.length === 1) {
            let cx = x;
            lineWords.forEach((w, wi) => {
                doc.setFont(font, styleOf(w));
                doc.setFontSize(size);
                doc.setTextColor(color[0], color[1], color[2]);
                doc.text(w.text, cx, y);
                cx += widthOf(w) + spaceW;
            });
        } else {
            const widths = lineWords.map(widthOf);
            const totalW = widths.reduce((a, b) => a + b, 0);
            const gap = (maxW - totalW) / (lineWords.length - 1);
            let cx = x;
            lineWords.forEach((w, wi) => {
                doc.setFont(font, styleOf(w));
                doc.setFontSize(size);
                doc.setTextColor(color[0], color[1], color[2]);
                doc.text(w.text, cx, y);
                cx += widths[wi] + gap;
            });
        }
        y += lineHeight;
    });
    return y;
}

// Small flat vector icon badge (filled circle + a simple white glyph)
// for a phone / email / location contact line. Plain shapes rather than
// icon-font glyphs or literal handset/envelope illustrations, since
// jsPDF's base fonts have no icon glyphs and embedding one wasn't worth
// it for a handful of small badges.
function drawContactIcon(doc, type, cx, cy, r, color) {
    doc.setFillColor(color[0], color[1], color[2]);
    doc.circle(cx, cy, r, 'F');

    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(255, 255, 255);
    doc.setLineWidth(1.2);

    if (type === 'phone') {
        doc.circle(cx - r * 0.42, cy - r * 0.12, r * 0.2, 'F');
        doc.circle(cx + r * 0.42, cy + r * 0.32, r * 0.2, 'F');
        doc.line(cx - r * 0.42, cy - r * 0.12, cx + r * 0.42, cy + r * 0.32);
    } else if (type === 'email') {
        const w = r * 1.3, h = r * 0.9;
        doc.setLineWidth(0.9);
        doc.rect(cx - w / 2, cy - h / 2, w, h, 'S');
        doc.line(cx - w / 2, cy - h / 2, cx, cy + h * 0.1);
        doc.line(cx + w / 2, cy - h / 2, cx, cy + h * 0.1);
    } else if (type === 'location') {
        doc.circle(cx, cy - r * 0.22, r * 0.3, 'F');
        doc.triangle(cx - r * 0.26, cy, cx + r * 0.26, cy, cx, cy + r * 0.5, 'F');
    }
}
