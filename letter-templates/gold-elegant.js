// letter-templates/gold-elegant.js
//
// Hand-coded recipe for the "Gold Elegant" application-letter template —
// modeled on a fourth Canva cover-letter design the user shared: a big
// elegant serif name in gold/bronze, an italic serif job-title subtitle
// underneath in a slightly lighter gold, a thin gold rule, a CENTERED row
// of phone/email/location contact badges (gold filled circles, same as
// navy-banner.js's centered layout but gold instead of navy/blue), a
// right-aligned date, a "Subject : ..." line (note the reference image's
// own typographic quirk — a space BEFORE the colon, not just after),
// "Dear Hiring Manager," greeting, JUSTIFIED serif body paragraphs in a
// solid, fully-opaque dark color (the user specifically flagged that a
// screenshot of a previous template's body text LOOKED faded/washed-out
// and asked for solid, readable text here — not a lighter gray like
// blush-ribbon.js uses), and "Kind regards," right-aligned, with blank
// space for the applicant to print and sign by hand (same rule as every
// other custom template in this app — see navy-contact.js's header
// comment for why), then their bold printed name.
//
// Structurally custom (its own renderFull(doc, ctx)) — see
// letter-templates/default.js for the simpler {style} kind and
// letter-templates/_shared.js for the word-wrap/justify/icon/text-parsing
// helpers this file reuses (loaded once, shared with every custom
// template).
//
// Known simplifications vs. the reference screenshot (documented rather
// than silently guessed at):
//   - The soft, large-scale wavy background pattern behind the header and
//     in the bottom-left corner is a hand-drawn approximation (a few very
//     pale gold bezier strands), not a traced copy of the original
//     multi-layer artwork.
//   - No auto-drawn cursive signature — blank space instead, for the
//     applicant to print and sign by hand, consistent with every other
//     custom template already in this app.
//   - The "Subject : ..." line uses the REAL position/role the letter was
//     generated for (parsed from the AI-generated text), not the
//     reference image's generic "Job Application" placeholder — that's
//     actually useful information, so the dynamic value is kept while the
//     unusual "space before the colon" styling is preserved.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['gold-elegant'] = {
    name: 'Gold Elegant',
    pinned: false, // shows up once its gallery card is posted through admin.html
    swatch: '#a97a2b',

    renderFull: function (doc, ctx) {
        const fullName = (ctx.fullName || '').trim() || 'Your Name';
        const phone    = (ctx.phone || '').trim();
        const email    = (ctx.email || '').trim();
        const address  = (ctx.address || '').trim();
        const jobTitle = (ctx.jobTitle || '').trim();

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const mL = 64, mR = 64;
        const maxW = pageW - mL - mR;

        const GOLD_DARK  = [146, 102, 30];  // name
        const GOLD_SOFT  = [185, 139, 46];  // subtitle / icon badges
        const GOLD_PALE  = [247, 232, 205]; // background swirls
        const RULE       = [214, 180, 120];
        // Solid, fully-opaque near-black — NOT a light/faded gray. The user
        // explicitly called out that a previous template's body text READ
        // as faded in a screenshot and asked for bolder/solid text here.
        const TEXT       = [38, 36, 34];

        doc.setFillColor(255, 255, 255);
        doc.rect(0, 0, pageW, pageH, 'F');
        drawPaleSwirl(doc, pageW, 0, -1, 1, GOLD_PALE);   // top-right
        drawPaleSwirl(doc, 0, pageH, 1, -1, GOLD_PALE);   // bottom-left

        const parsed = parseGeneratedLetterBodyRich(ctx);

        let y = 96;

        // ── Name, large elegant serif, centered ───────────────────────────
        doc.setFont('times', 'bold');
        doc.setFontSize(32);
        doc.setTextColor(GOLD_DARK[0], GOLD_DARK[1], GOLD_DARK[2]);
        centerText(doc, fullName, mL, maxW, y);
        y += 30;

        // ── Job-title subtitle, italic serif, centered, lighter gold ─────
        if (jobTitle) {
            doc.setFont('times', 'italic');
            doc.setFontSize(15);
            doc.setTextColor(GOLD_SOFT[0], GOLD_SOFT[1], GOLD_SOFT[2]);
            centerText(doc, jobTitle, mL, maxW, y);
            y += 22;
        } else {
            y += 6;
        }

        y += 10;
        doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
        doc.setLineWidth(1);
        doc.line(mL, y, pageW - mR, y);
        y += 30;

        // ── Centered contact row, gold icon badges ───────────────────────
        const items = [];
        if (phone)   items.push({ icon: 'phone',    text: phone });
        if (email)   items.push({ icon: 'email',    text: email });
        if (address) items.push({ icon: 'location', text: address });

        if (items.length) {
            doc.setFont('times', 'italic');
            doc.setFontSize(10.5);
            const r = 9, iconGap = 7, groupGap = 26;
            const widths = items.map(it => doc.getTextWidth(it.text));
            const totalW = items.reduce((sum, it, i) => sum + r * 2 + iconGap + widths[i], 0) + groupGap * (items.length - 1);
            let cx = mL + (maxW - totalW) / 2 + r;
            const rowY = y;
            items.forEach((item, i) => {
                drawContactIcon(doc, item.icon, cx, rowY, r, GOLD_SOFT);
                doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
                const tx = cx + r + iconGap;
                doc.text(item.text, tx, rowY + 3);
                cx = tx + widths[i] + groupGap + r;
            });
            y += 40;
        }

        // ── Date, right-aligned ───────────────────────────────────────────
        const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        doc.setFont('times', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(dateStr, pageW - mR - doc.getTextWidth(dateStr), y);
        y += 30;

        // ── "Subject : ..." line — space BEFORE the colon too, matching ──
        // the reference image's own styling quirk.
        doc.setFont('times', 'bold');
        doc.setFontSize(12.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const subjectLine = 'Subject : ' + parsed.subjectText;
        doc.text(subjectLine, mL, y);
        y += 24;

        // ── Greeting ──────────────────────────────────────────────────────
        doc.setFont('times', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const greetingText = parsed.greeting + (/[,:]$/.test(parsed.greeting) ? '' : ',');
        doc.text(greetingText, mL, y);
        y += 26;

        // ── Body paragraphs, JUSTIFIED, solid dark text ──────────────────
        const bottomReserve = 160;
        for (const para of parsed.bodyParagraphs) {
            if (y > pageH - bottomReserve) { doc.addPage(); y = 72; }
            y = drawRichParagraph(doc, para, mL, y, maxW, 'times', 11.5, TEXT, 18, true);
            y += 14;
        }

        // ── Sign-off, right-aligned, blank for a hand signature ──────────
        y += 10;
        doc.setFont('times', 'bold');
        doc.setFontSize(12);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const closingLabel = parsed.signOff || 'Kind regards,';
        doc.text(closingLabel, pageW - mR - doc.getTextWidth(closingLabel), y);
        y += 56; // blank space to print and sign by hand — no auto-drawn signature

        doc.setFont('times', 'bold');
        doc.setFontSize(12);
        doc.text(fullName, pageW - mR - doc.getTextWidth(fullName), y);
    }
};

function centerText(doc, text, x, maxW, y) {
    const w = doc.getTextWidth(text);
    doc.text(text, x + (maxW - w) / 2, y);
}

// A few very pale, large-scale wavy bezier strands behind one corner of
// the page — a restrained approximation of the reference image's soft
// full-bleed wave pattern (not a traced copy of the original artwork).
// (ox, oy) is the corner anchor; (sx, sy) is +1/-1, which direction the
// pattern sweeps away from that corner.
function drawPaleSwirl(doc, ox, oy, sx, sy, color) {
    const strands = [
        { len: 260, amp: 70, w: 1 },
        { len: 230, amp: 58, w: 1 },
        { len: 195, amp: 46, w: 0.8 },
        { len: 160, amp: 34, w: 0.8 }
    ];
    doc.setDrawColor(color[0], color[1], color[2]);
    strands.forEach((s, i) => {
        const startX = ox + sx * (18 + i * 20);
        const startY = oy + sy * (90 - i * 18);
        const dx = sx * s.len;
        const dy = sy * (s.len * 0.3);
        doc.setLineWidth(s.w);
        doc.lines(
            [[dx * 0.3, -sy * s.amp, dx * 0.7, sy * s.amp * 0.5, dx, dy * 0.1]],
            startX, startY,
            [1, 1], 'S', false
        );
    });
}
