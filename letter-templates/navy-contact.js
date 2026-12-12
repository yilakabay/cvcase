// letter-templates/navy-contact.js
//
// Hand-coded recipe for the "Navy Contact" application-letter template —
// modeled closely on a Canva cover-letter design the user shared as a
// reference screenshot: a big bold navy name header, a thin rule, a
// "SUBJECT: ... " / date row (wraps onto its own line if the subject is
// too long to share a row with the date), the letter body, a
// "Kind regards," line followed by blank space for the applicant to
// print and sign by hand, and a footer row of small circular icon
// badges (phone / email / address) pinned near the bottom of the page.
//
// This one is NOT just a font/margin/accentColor recipe like
// letter-templates/default.js — the layout itself is structurally
// different (its own header block and footer contact band), so it
// registers a renderFull(doc, ctx) function instead of a `style` object.
// buildLetterPdfDoc() in app.html calls renderFull() instead of the
// shared generic engine whenever a template defines one. Drawing uses
// the small helpers in letter-templates/_shared.js (wrapPlainTextLines,
// drawJustifiedParagraph, parseGeneratedLetterBody, drawContactIcon)
// rather than the shared renderHtmlToPdf()/renderPdfLine() helpers in
// app.html, because those don't support justified text or custom
// colors. _shared.js is loaded once and reused by every structurally
// custom template (see that file's own header comment).
//
// IMPORTANT — why this needs to parse the generated letter text apart,
// not just print it: functions/generate-letter.js's prompt already makes
// the AI write its OWN header block (name/phone/email/address/date),
// company line, "Subject: ..." line, greeting, 3 body paragraphs, and a
// sign-off + name — because that's exactly what the plain "default"
// template needs (it just prints the whole thing as-is). This template
// draws its OWN header, subject/date row and signature block instead, so
// printing the full generated text underneath them would repeat the
// name, subject and sign-off twice. parseGeneratedLetterBody() below
// pulls out just the "Subject: ..." line, the greeting line, and the
// paragraphs in between, and ignores the rest (we already have the
// user's real name/phone/email/address from their profile fields, which
// is more reliable than re-parsing it back out of the generated text).
// If the shape doesn't match (e.g. the user hand-edited the letter text
// into something unexpected), it falls back to showing the raw text as
// one paragraph rather than breaking.
//
// Known simplifications vs. the reference screenshot (documented rather
// than silently guessed at):
//   - No italic subtitle under the name — the reference image's sample
//     content repeated the role both there and in the "SUBJECT: ..."
//     line; per user feedback that was redundant, so this template only
//     states the role once, in the subject line.
//   - No auto-drawn signature — per user feedback, "Kind regards," is
//     followed by blank space instead, for the applicant to print the
//     letter and sign it by hand.
//   - The footer icons are simple flat vector shapes (filled circle +
//     dot/line for phone, circle + stroked envelope for email, circle +
//     pin-drop for location) rather than a literal icon-font glyph,
//     since jsPDF's base fonts have no icon glyphs and embedding one
//     wasn't worth it for three small badges.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['navy-contact'] = {
    name: 'Navy Contact',
    pinned: false, // shows up once its gallery card is posted through admin.html
    swatch: '#16324a',

    renderFull: function (doc, ctx) {
        const fullName = (ctx.fullName || '').trim() || 'Your Name';
        const phone    = (ctx.phone || '').trim();
        const email    = (ctx.email || '').trim();
        const address  = (ctx.address || '').trim();

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const mL = 56, mR = 56;
        const maxW = pageW - mL - mR;

        const NAVY      = [22, 50, 74];
        const TEXT      = [45, 52, 61];
        const RULE      = [209, 213, 219];
        const ACCENT    = [58, 134, 199];

        const parsed = parseGeneratedLetterBodyRich(ctx);

        let y = 72;

        // ── Name header (bold, navy, wraps onto its own lines like the
        // reference image's two-line name) ──────────────────────────────
        // No subtitle under the name: the position being applied for
        // already appears in the "SUBJECT: ..." line below, and showing it
        // twice (once here, once there) was redundant — removed per user
        // feedback.
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(27);
        doc.setTextColor(NAVY[0], NAVY[1], NAVY[2]);
        const nameLines = wrapPlainTextLines(doc, fullName, maxW, 'helvetica', 'bold', 27);
        nameLines.forEach(words => { doc.text(words.join(' '), mL, y); y += 30; });

        y += 14;
        doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
        doc.setLineWidth(0.75);
        doc.line(mL, y, pageW - mR, y);
        y += 28;

        // ── "SUBJECT: ..." / date row ────────────────────────────────────
        // Wraps onto its own line(s) instead of always sharing a row with
        // the date — a long subject (e.g. "Customer Service Officer") used
        // to run straight into the date and overlap it.
        const SUBJ_SIZE = 11;
        const subjectLabel = 'SUBJECT: ' + parsed.subjectText;
        const subjLines = wrapPlainTextLines(doc, subjectLabel, maxW, 'helvetica', 'bold', SUBJ_SIZE);

        const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(SUBJ_SIZE);
        const dateW = doc.getTextWidth(dateStr);

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(SUBJ_SIZE);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const firstLineW = doc.getTextWidth(subjLines[0].join(' '));
        const fitsSameRow = subjLines.length === 1 && firstLineW + 24 + dateW <= maxW;

        if (fitsSameRow) {
            doc.text(subjLines[0].join(' '), mL, y);
            doc.setFont('helvetica', 'normal');
            doc.text(dateStr, pageW - mR - dateW, y);
            y += 24;
        } else {
            subjLines.forEach(words => {
                doc.setFont('helvetica', 'bold');
                doc.setFontSize(SUBJ_SIZE);
                doc.text(words.join(' '), mL, y);
                y += 16;
            });
            doc.setFont('helvetica', 'normal');
            doc.text(dateStr, pageW - mR - dateW, y);
            y += 24;
        }

        // ── Greeting ──────────────────────────────────────────────────────
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(parsed.greeting, mL, y);
        y += 24;

        // ── Body paragraphs, justified ────────────────────────────────────
        const bottomReserve = 150; // room left for "Kind regards," + signature space + footer
        for (const para of parsed.bodyParagraphs) {
            if (y > pageH - bottomReserve) { doc.addPage(); y = 72; }
            y = drawRichParagraph(doc, para, mL, y, maxW, 'helvetica', 11.5, TEXT, 17, true);
            y += 14;
        }

        // ── Sign-off, left blank for the applicant to sign by hand ───────
        // Right-aligned (both "Kind regards," and the printed name below
        // it), matching the reference image's closing block.
        y += 8;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const closingLabel = parsed.signOff || 'Kind regards,';
        doc.text(closingLabel, pageW - mR - doc.getTextWidth(closingLabel), y);
        y += 54; // blank space to print and sign by hand — no auto-drawn signature

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(fullName, pageW - mR - doc.getTextWidth(fullName), y);

        // ── Footer contact band, pinned near the bottom of the page ──────
        const items = [];
        if (phone)   items.push({ icon: 'phone',    text: phone });
        if (email)   items.push({ icon: 'email',    text: email });
        if (address) items.push({ icon: 'location', text: address });

        if (items.length) {
            const footerY = pageH - 56;
            doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
            doc.setLineWidth(0.75);
            doc.line(mL, footerY - 24, pageW - mR, footerY - 24);

            doc.setFont('helvetica', 'normal');
            doc.setFontSize(10.5);
            const r = 8;
            let cx = mL + r;
            items.forEach(item => {
                drawContactIcon(doc, item.icon, cx, footerY, r, ACCENT);
                doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
                const tx = cx + r + 7;
                doc.text(item.text, tx, footerY + 3);
                cx = tx + doc.getTextWidth(item.text) + 26;
            });
        }
    }
};

