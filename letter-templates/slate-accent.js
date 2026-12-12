// letter-templates/slate-accent.js
//
// Hand-coded recipe for the "Slate Accent" application-letter template —
// modeled on a fifth Canva cover-letter design the user shared: a big bold
// two-line serif name, a plain serif job-title subtitle underneath with a
// short slate-blue rule under it, a right-aligned contact column (three
// slate-blue circular icon badges stacked vertically — location, email,
// phone, in that order), a thin slate-blue vertical accent bar running
// down the left margin alongside the greeting/body/sign-off block, a bold
// "Dear Hiring Manager" greeting (no trailing comma — matches the
// reference image exactly, unlike every other template's greeting), and
// JUSTIFIED serif body paragraphs, ending with "Kind regards," and blank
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
//   - The faint wavy line-art pattern in the page corners is a hand-drawn
//     approximation (a few very pale slate-blue bezier strands), not a
//     traced copy of the original artwork.
//   - The reference image shows an actual cursive signature above the
//     printed name. This PDF engine has no embedded script/cursive font
//     (see navy-contact.js's header comment — jsPDF's base-14 fonts are
//     helvetica/times/courier, none cursive), and this app's house rule
//     for every custom template so far has been to leave that space
//     blank for the applicant to print and sign by hand rather than fake
//     a signature with an italic font that wouldn't read as a real
//     signature anyway — kept consistent here too.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['slate-accent'] = {
    name: 'Slate Accent',
    pinned: false, // shows up once its gallery card is posted through admin.html
    swatch: '#7f98b8',

    renderFull: function (doc, ctx) {
        const fullName = (ctx.fullName || '').trim() || 'Your Name';
        const phone    = (ctx.phone || '').trim();
        const email    = (ctx.email || '').trim();
        const address  = (ctx.address || '').trim();
        const jobTitle = (ctx.jobTitle || '').trim();

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const mL = 72, mR = 64;
        const maxW = pageW - mL - mR;

        const CREAM      = [250, 248, 245];
        const SLATE      = [127, 152, 184];
        const SLATE_DARK = [90, 112, 140];
        const TEXT       = [26, 26, 26];

        // ── Background ────────────────────────────────────────────────────
        doc.setFillColor(CREAM[0], CREAM[1], CREAM[2]);
        doc.rect(0, 0, pageW, pageH, 'F');
        doc.setFillColor(255, 255, 255);
        doc.rect(24, 24, pageW - 48, pageH - 48, 'F');
        drawPaleWaves(doc, 24, 24, 1, 1, SLATE);          // top-left
        drawPaleWaves(doc, pageW - 24, pageH - 24, -1, -1, SLATE); // bottom-right

        const parsed = parseGeneratedLetterBodyRich(ctx);

        // ── Name, big bold serif, wraps onto its own lines ───────────────
        let y = 86;
        doc.setFont('times', 'bold');
        doc.setFontSize(30);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const nameLines = wrapPlainTextLines(doc, fullName, 420, 'times', 'bold', 30);
        nameLines.forEach(words => { doc.text(words.join(' '), mL, y); y += 36; });

        // ── Job-title subtitle + short rule ──────────────────────────────
        y += 4;
        if (jobTitle) {
            doc.setFont('times', 'normal');
            doc.setFontSize(15);
            doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
            doc.text(jobTitle, mL, y);
            y += 16;
        }
        doc.setDrawColor(SLATE[0], SLATE[1], SLATE[2]);
        doc.setLineWidth(2.2);
        doc.line(mL, y, mL + 120, y);

        // ── Right-aligned contact column (location, email, phone) ───────
        const items = [];
        if (address) items.push({ icon: 'location', text: address });
        if (email)   items.push({ icon: 'email',    text: email });
        if (phone)   items.push({ icon: 'phone',     text: phone });

        if (items.length) {
            let cy = 70;
            const r = 12;
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(11);
            // Every row's icon+text group was previously right-aligned
            // independently, so a long line (e.g. an email address) pushed
            // its own icon further left than a short one (e.g. a phone
            // number) — the icons ended up staggered instead of forming a
            // straight column. Fixed by sizing the icon column's left edge
            // (gx) ONCE from the WIDEST row's group width, then reusing
            // that same gx for every row — so every icon starts at the same
            // x regardless of how long that row's own text is, and only
            // the longest line actually touches the right margin.
            const maxGroupW = Math.max(...items.map(item => r * 2 + 10 + doc.getTextWidth(item.text)));
            const gx = pageW - mR - maxGroupW;
            items.forEach(item => {
                drawContactIcon(doc, item.icon, gx + r, cy, r, SLATE);
                doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
                doc.text(item.text, gx + r * 2 + 10, cy + 4);
                cy += 40;
            });
        }

        y += 56;

        // ── Vertical slate accent bar alongside greeting/body/sign-off ──
        const barTop = y - 14;

        // ── Greeting, bold, NO trailing comma (matches reference exactly) ─
        doc.setFont('times', 'bold');
        doc.setFontSize(13);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(parsed.greeting, mL, y);
        y += 30;

        // ── Body paragraphs, JUSTIFIED ────────────────────────────────────
        const bottomReserve = 150;
        for (const para of parsed.bodyParagraphs) {
            if (y > pageH - bottomReserve) {
                doc.setDrawColor(SLATE[0], SLATE[1], SLATE[2]);
                doc.setLineWidth(2.2);
                doc.line(mL - 16, barTop, mL - 16, y);
                doc.addPage();
                y = 72;
            }
            y = drawRichParagraph(doc, para, mL, y, maxW, 'times', 11.5, TEXT, 18, true);
            y += 16;
        }

        // ── Sign-off, left-aligned, blank for a hand signature ──────────
        y += 4;
        doc.setFont('times', 'bold');
        doc.setFontSize(12.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(parsed.signOff || 'Kind regards,', mL, y);
        y += 54; // blank space to print and sign by hand — no auto-drawn signature

        doc.setFont('times', 'bold');
        doc.setFontSize(12.5);
        doc.text(fullName, mL, y);

        doc.setDrawColor(SLATE[0], SLATE[1], SLATE[2]);
        doc.setLineWidth(2.2);
        doc.line(mL - 16, barTop, mL - 16, y + 4);
    }
};

// A few faint, pale slate-blue wavy bezier strands in one page corner —
// a simplified stand-in for the reference image's thin line-art pattern,
// drawn with jsPDF's relative-bezier lines() op rather than a traced path.
function drawPaleWaves(doc, ox, oy, sx, sy, color) {
    const strands = [
        { len: 170, amp: 40, w: 0.6 },
        { len: 145, amp: 32, w: 0.6 },
        { len: 120, amp: 24, w: 0.5 },
        { len: 95,  amp: 18, w: 0.5 }
    ];
    doc.setDrawColor(color[0], color[1], color[2]);
    strands.forEach((s, i) => {
        const startX = ox + sx * (10 + i * 9);
        const startY = oy + sy * (8 + i * 6);
        const dx = sx * s.len;
        const dy = sy * (s.len * 0.3);
        doc.setLineWidth(s.w);
        doc.lines(
            [[dx * 0.3, sy * s.amp, dx * 0.7, -sy * s.amp * 0.5, dx, dy * 0.1]],
            startX, startY,
            [1, 1], 'S', false
        );
    });
}
