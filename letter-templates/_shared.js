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
function parseGeneratedLetterBody(rawText) {
    const lines = (rawText || '').split(/\r?\n/);
    const subjectIdx = lines.findIndex(l => /^\s*subject\s*:/i.test(l));
    const signOffPhrases = ['sincerely,', 'best regards,', 'kind regards,', 'yours faithfully,', 'respectfully,', 'warm regards,'];
    let signOffIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (signOffPhrases.includes(lines[i].trim().toLowerCase())) { signOffIdx = i; break; }
    }

    if (subjectIdx === -1 || signOffIdx === -1 || signOffIdx <= subjectIdx) {
        return { subjectText: 'Job Application', greeting: 'Dear Hiring Manager', bodyParagraphs: [(rawText || '').trim()].filter(Boolean) };
    }

    const subjectText = lines[subjectIdx].replace(/^\s*subject\s*:\s*/i, '').trim() || 'Job Application';

    let greetingIdx = subjectIdx + 1;
    while (greetingIdx < signOffIdx && lines[greetingIdx].trim() === '') greetingIdx++;
    const greeting = (lines[greetingIdx] || 'Dear Hiring Manager').trim().replace(/[:,]\s*$/, '');

    const bodyText = lines.slice(greetingIdx + 1, signOffIdx).join('\n').trim();
    const bodyParagraphs = bodyText
        .split(/\n\s*\n/)
        .map(p => p.replace(/\s*\n\s*/g, ' ').trim())
        .filter(Boolean);

    return { subjectText, greeting, bodyParagraphs: bodyParagraphs.length ? bodyParagraphs : [bodyText].filter(Boolean) };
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
