// letter-templates/navy-banner.js
//
// Hand-coded recipe for the "Navy Banner" application-letter template —
// modeled on a second Canva cover-letter design the user shared: a
// serif, letter-spaced navy ALL-CAPS name with a subtitle underneath, a
// thin rule, a centered row of phone/email/location contact badges, a
// bold "Dear Hiring Manager" greeting, the justified letter body, and a
// "Kind regards," line — left blank for the applicant to sign by hand,
// per the same "no auto-drawn signature" feedback as navy-contact.js.
// Two diagonal two-tone navy "ribbon" shapes decorate the top-left and
// bottom-right corners of the page, same as the reference image.
//
// Structurally custom (its own renderFull(doc, ctx), not a {style}
// recipe) — see letter-templates/default.js for the simpler kind and
// letter-templates/_shared.js for the word-wrap/justify/icon helpers
// this file reuses (loaded once, shared with navy-contact.js).
//
// Reuses the same parseGeneratedLetterBody() approach as navy-contact.js
// to pull just the greeting + body paragraphs out of the AI-generated
// letter text (the generated text's own header/subject/sign-off block
// is for the plain "default" template and would otherwise repeat
// alongside this template's own hand-drawn header). Unlike
// navy-contact.js, this design has no "SUBJECT: ..." line at all, so
// the parsed subjectText isn't used here.
//
// Known simplifications vs. the reference screenshot (as with
// navy-contact.js): the corner "ribbon" shapes are simple flat two-tone
// polygons rather than the exact angles of the original artwork, and
// there's no auto-drawn signature — blank space instead, for printing
// and signing by hand.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['navy-banner'] = {
    name: 'Navy Banner',
    pinned: false, // shows up once its gallery card is posted through admin.html
    swatch: '#152c4a',

    renderFull: function (doc, ctx) {
        const fullName = (ctx.fullName || '').trim() || 'Your Name';
        const phone    = (ctx.phone || '').trim();
        const email    = (ctx.email || '').trim();
        const address  = (ctx.address || '').trim();

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const mL = 64, mR = 64;
        const maxW = pageW - mL - mR;

        const NAVY_DARK  = [15, 35, 58];
        const NAVY_MID   = [52, 82, 120];
        const TEXT       = [40, 44, 50];
        const RULE       = [200, 206, 214];
        const ACCENT     = [30, 58, 90];

        drawCornerBanners(doc, pageW, pageH, NAVY_MID, NAVY_DARK);

        const parsed = parseGeneratedLetterBodyRich(ctx);

        let y = 110;

        // ── Name + subtitle (serif, letter-spaced caps, navy) ────────────
        doc.setFont('times', 'bold');
        doc.setFontSize(26);
        doc.setTextColor(NAVY_DARK[0], NAVY_DARK[1], NAVY_DARK[2]);
        const nameLines = wrapPlainTextLines(doc, fullName.toUpperCase(), maxW, 'times', 'bold', 26);
        nameLines.forEach(words => { doc.text(words.join(' '), mL, y); y += 28; });

        y += 6;
        doc.setFont('times', 'normal');
        doc.setFontSize(14);
        doc.setTextColor(NAVY_MID[0], NAVY_MID[1], NAVY_MID[2]);
        const jobTitle = (ctx.jobTitle || '').trim();
        if (jobTitle) { doc.text(jobTitle, mL, y); y += 16; }

        y += 12;
        doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
        doc.setLineWidth(0.75);
        doc.line(mL, y, pageW - mR, y);
        y += 30;

        // ── Centered contact row ─────────────────────────────────────────
        const items = [];
        if (phone)   items.push({ icon: 'phone',    text: phone });
        if (email)   items.push({ icon: 'email',    text: email });
        if (address) items.push({ icon: 'location', text: address });

        if (items.length) {
            doc.setFont('times', 'normal');
            doc.setFontSize(10.5);
            const r = 8, iconGap = 7, groupGap = 26;
            const widths = items.map(it => doc.getTextWidth(it.text));
            const groupWidths = items.map((it, i) => r * 2 + iconGap + widths[i]);
            const totalW = groupWidths.reduce((a, b) => a + b, 0) + groupGap * (items.length - 1);
            let cx = mL + (maxW - totalW) / 2 + r;
            const rowY = y;
            items.forEach((item, i) => {
                drawContactIcon(doc, item.icon, cx, rowY, r, ACCENT);
                doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
                const tx = cx + r + iconGap;
                doc.text(item.text, tx, rowY + 3);
                cx = tx + widths[i] + groupGap + r;
            });
            y += 34;
        }

        doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
        doc.line(mL, y, pageW - mR, y);
        y += 32;

        // ── Greeting (bold) ───────────────────────────────────────────────
        doc.setFont('times', 'bold');
        doc.setFontSize(12);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(parsed.greeting, mL, y);
        y += 24;

        // ── Body paragraphs, justified, serif ─────────────────────────────
        const bottomReserve = 170; // room for "Kind regards," + blank signature space + bottom banner
        for (const para of parsed.bodyParagraphs) {
            if (y > pageH - bottomReserve) { doc.addPage(); y = 72; }
            y = drawRichParagraph(doc, para, mL, y, maxW, 'times', 11.5, TEXT, 17, true);
            y += 14;
        }

        // ── Sign-off, left blank for the applicant to sign by hand ───────
        y += 10;
        doc.setFont('times', 'bold');
        doc.setFontSize(12);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(parsed.signOff || 'Kind regards,', mL, y);
        y += 56; // blank space to print and sign by hand — no auto-drawn signature

        doc.setFont('times', 'bold');
        doc.setFontSize(12);
        doc.text(fullName, mL, y);
    }
};

// Two overlapping diagonal "ribbon" shapes in the top-left and
// bottom-right corners (mirrored), lighter navy behind a darker navy
// cut — a simplified stand-in for the reference image's corner
// artwork. Drawn with doc.triangle() rather than an exact traced path.
function drawCornerBanners(doc, pageW, pageH, lightColor, darkColor) {
    doc.setFillColor(lightColor[0], lightColor[1], lightColor[2]);
    doc.triangle(0, 0, 150, 0, 0, 70, 'F');
    doc.setFillColor(darkColor[0], darkColor[1], darkColor[2]);
    doc.triangle(0, 0, 90, 0, 0, 42, 'F');

    doc.setFillColor(lightColor[0], lightColor[1], lightColor[2]);
    doc.triangle(pageW, pageH, pageW - 230, pageH, pageW, pageH - 110, 'F');
    doc.setFillColor(darkColor[0], darkColor[1], darkColor[2]);
    doc.triangle(pageW, pageH, pageW - 140, pageH, pageW, pageH - 66, 'F');
}
