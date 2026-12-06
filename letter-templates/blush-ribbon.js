// letter-templates/blush-ribbon.js
//
// Hand-coded recipe for the "Blush Ribbon" application-letter template —
// modeled on a third Canva cover-letter design the user shared: a soft
// cream/blush page with a thin, flowing peach "ribbon" of wavy lines
// swirling in from the top-left and bottom-right corners, a right-aligned
// applicant contact block (name/phone/email/address/date, NOT bold — plain
// weight, unlike navy-contact.js's bold header), a left-aligned recipient
// block (just the company name) underneath it, a centered
// BOLD ALL-CAPS title line naming the role ("APPLICATION FOR ... ") instead
// of a "SUBJECT: ..." line, a plain greeting, LEFT-aligned (not justified —
// the reference image's body lines have a visibly ragged right edge) body
// paragraphs, and "Yours faithfully," followed by blank space for the
// applicant to print and sign by hand, then their bold printed name — same
// "no auto-drawn signature" rule as navy-contact.js/navy-banner.js.
//
// Structurally custom (its own renderFull(doc, ctx)) — see
// letter-templates/default.js for the simpler {style} kind and
// letter-templates/_shared.js for the word-wrap/text-parsing helpers this
// file reuses (loaded once, shared with every custom template).
//
// Recipient block: the reference image's "The General Manager / Luxe
// Hotel / 123 Anywhere St., Any City" lines are Canva's own placeholder
// content, not data this app actually has — we only reliably know the
// company's NAME (ctx.company, from the job posting the user is applying
// to), never a hiring manager's title or the company's street address.
// Per the admin's own follow-up ("the company name is enough"), this
// template no longer invents a "The General Manager" title line either —
// it prints just the company name, and nothing at all when even that
// isn't available.
//
// Known simplifications vs. the reference screenshot (documented rather
// than silently guessed at):
//   - The flowing ribbon corner decoration is a hand-drawn approximation
//     (a handful of parallel wavy bezier strands in two shades of peach),
//     not a traced copy of the original multi-layer artwork.
//   - No auto-drawn signature — blank space instead, per the same user
//     feedback already applied to every other custom template.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['blush-ribbon'] = {
    name: 'Blush Ribbon',
    pinned: false, // shows up once its gallery card is posted through admin.html
    swatch: '#e3a27e',

    renderFull: function (doc, ctx) {
        const fullName = (ctx.fullName || '').trim() || 'Your Name';
        const phone    = (ctx.phone || '').trim();
        const email    = (ctx.email || '').trim();
        const address  = (ctx.address || '').trim();
        const company  = (ctx.company || '').trim();
        const jobTitle = (ctx.jobTitle || '').trim();

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const mL = 58, mR = 58;
        const maxW = pageW - mL - mR;

        const CREAM      = [253, 246, 241];
        const PEACH_DARK = [217, 150, 112];
        const PEACH_SOFT = [237, 199, 173];
        const TEXT       = [47, 44, 42];
        const TEXT_SOFT  = [90, 86, 83];

        // ── Background ────────────────────────────────────────────────────
        doc.setFillColor(CREAM[0], CREAM[1], CREAM[2]);
        doc.rect(0, 0, pageW, pageH, 'F');

        drawRibbonCorner(doc, 0, 0, 1, 1, PEACH_SOFT, PEACH_DARK);
        drawRibbonCorner(doc, pageW, pageH, -1, -1, PEACH_SOFT, PEACH_DARK);

        const parsed = parseGeneratedLetterBodyRich(ctx);

        // ── Applicant contact block, right-aligned, plain weight ─────────
        const dateStr = formatOrdinalDate(new Date());
        const contactLines = [fullName, phone, email, address, dateStr].filter(Boolean);
        let y = 72;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        contactLines.forEach(line => {
            doc.text(line, pageW - mR - doc.getTextWidth(line), y);
            y += 17;
        });

        // ── Recipient block, left-aligned, below the contact block ──────
        // Company name only — no "The General Manager" line. That was
        // placeholder content copied from the reference design, naming a
        // title this app has no real data for; the admin asked for it to
        // be dropped since the company name on its own is enough.
        let ry = 150;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        if (company) { doc.text(company, mL, ry); ry += 17; }

        y = Math.max(y, ry) + 36;

        // ── Centered bold ALL-CAPS title line, in place of "SUBJECT: ..." ─
        const titleText = 'APPLICATION FOR ' + (jobTitle ? jobTitle.toUpperCase() : 'THIS POSITION');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(14);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const titleLines = wrapPlainTextLines(doc, titleText, maxW, 'helvetica', 'bold', 14);
        titleLines.forEach(words => {
            const line = words.join(' ');
            doc.text(line, mL + (maxW - doc.getTextWidth(line)) / 2, y);
            y += 20;
        });
        y += 20;

        // ── Greeting ──────────────────────────────────────────────────────
        // parseGeneratedLetterBody() strips a trailing ":"/"," from the
        // greeting (other templates re-add their own punctuation, or have
        // none in the reference art) — this reference image specifically
        // shows "Dear General Manager," with a comma, so restore one here.
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        const greetingText = parsed.greeting + (/[,:]$/.test(parsed.greeting) ? '' : ',');
        doc.text(greetingText, mL, y);
        y += 26;

        // ── Body paragraphs, LEFT-aligned (not justified, per reference) ─
        const bottomReserve = 150;
        for (const para of parsed.bodyParagraphs) {
            if (y > pageH - bottomReserve) { doc.addPage(); y = 72; }
            y = drawRichParagraph(doc, para, mL, y, maxW, 'helvetica', 11.5, TEXT_SOFT, 17, false);
            y += 14;
        }

        // ── Sign-off, left blank for the applicant to sign by hand ───────
        y += 6;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text('Yours faithfully,', mL, y);
        y += 56; // blank space to print and sign by hand — no auto-drawn signature

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12);
        doc.text(fullName, mL, y);
    }
};

// "2nd May, 2021" — ordinal-day date format matching the reference image,
// distinct from the long-form "December 2, 2026" style the navy templates
// use (each template's own hand-picked date style, not shared in _shared.js
// since it's a one-line format only this template needs so far).
function formatOrdinalDate(d) {
    const day = d.getDate();
    const suffix = (day % 10 === 1 && day !== 11) ? 'st'
        : (day % 10 === 2 && day !== 12) ? 'nd'
        : (day % 10 === 3 && day !== 13) ? 'rd' : 'th';
    const month = d.toLocaleDateString('en-US', { month: 'long' });
    return `${day}${suffix} ${month}, ${d.getFullYear()}`;
}

// A handful of parallel wavy bezier strands swirling in from one page
// corner, in alternating peach shades — a simplified stand-in for the
// reference image's multi-layer flowing-ribbon artwork, drawn with jsPDF's
// relative-bezier `lines()` op rather than an exact traced vector path.
// (ox, oy) is the corner anchor; (sx, sy) is +1/-1, which direction the
// ribbon sweeps away from that corner (so the same function draws both the
// top-left sweep and, mirrored, the bottom-right one).
function drawRibbonCorner(doc, ox, oy, sx, sy, colorSoft, colorDark) {
    const strands = [
        { len: 230, amp: 46, w: 1.1, color: colorSoft },
        { len: 205, amp: 40, w: 1.1, color: colorDark },
        { len: 180, amp: 34, w: 0.9, color: colorSoft },
        { len: 155, amp: 28, w: 0.9, color: colorDark },
        { len: 130, amp: 22, w: 0.7, color: colorSoft }
    ];
    strands.forEach((s, i) => {
        const startX = ox + sx * (14 + i * 11);
        const startY = oy + sy * (10 + i * 7);
        const dx = sx * s.len;
        const dy = sy * (s.len * 0.42);
        doc.setDrawColor(s.color[0], s.color[1], s.color[2]);
        doc.setLineWidth(s.w);
        doc.lines(
            [[dx * 0.25, sy * s.amp, dx * 0.7, -sy * s.amp * 0.6, dx, dy * 0.05]],
            startX, startY,
            [1, 1], 'S', false
        );
    });
}
