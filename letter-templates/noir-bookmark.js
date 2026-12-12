// letter-templates/noir-bookmark.js
//
// Hand-coded recipe for the "Noir Bookmark" application-letter template —
// modeled on a sixth cover-letter design the user shared: a minimalist
// black-and-white layout with a solid black "bookmark" ribbon tag in the
// top-left corner (a rectangle with a triangular notch cut upward out of
// its bottom edge, like a bookmark/tag icon), a bold "Cover Letter" label
// top-right, a thin full-width rule underneath, the date, a greeting, plain
// JUSTIFIED body paragraphs, "Sincerely," followed by blank space for the
// applicant to print and sign by hand (same rule as every other custom
// template in this app — see navy-contact.js's header comment for why),
// their printed name in bold ALL CAPS, another thin rule, and a footer row
// of phone / email / address centered along the bottom of the page.
//
// Structurally custom (its own renderFull(doc, ctx)) — see
// letter-templates/default.js for the simpler {style} kind and
// letter-templates/_shared.js for the word-wrap/justify/text-parsing
// helpers this file reuses (loaded once, shared with every custom
// template).
//
// Recipient block: the reference image's "Anika Shah / Chief Operations
// Officer / Secure Financial Services / 123 Anywhere Street..." lines are
// the template's own placeholder content, not data this app actually has —
// we reliably know the company's NAME (ctx.company, from the job posting
// the user is applying to), never a hiring manager's personal name, title
// or the company's street address. Rather than guess or fabricate any of
// that, this template omits the recipient block entirely and relies on the
// greeting line (which already addresses the right person/role, parsed
// from the AI-generated letter text) to carry that context instead.
//
// Known simplifications vs. the reference screenshot (documented rather
// than silently guessed at):
//   - No recipient name/title/company address block, for the reason above.
//   - No auto-drawn signature — blank space instead, for the applicant to
//     print and sign by hand, consistent with every other custom template
//     already in this app.
//   - The footer contact row is plain text only (no separating icons),
//     matching the reference image, which also has none.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['noir-bookmark'] = {
    name: 'Noir Bookmark',
    pinned: false, // shows up once its gallery card is posted through admin.html
    swatch: '#262626',

    renderFull: function (doc, ctx) {
        const fullName = (ctx.fullName || '').trim() || 'Your Name';
        const phone    = (ctx.phone || '').trim();
        const email    = (ctx.email || '').trim();
        const address  = (ctx.address || '').trim();

        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const mL = 56, mR = 56;
        const maxW = pageW - mL - mR;

        const BLACK = [30, 30, 30];
        const TEXT  = [40, 40, 40];
        const RULE  = [60, 60, 60];

        // ── Black "bookmark" ribbon tag, top-left corner ─────────────────
        // Sized from the reference screenshot's own proportions (measured
        // directly off its pixels: a ~190×174px tag with a ~33px notch on
        // a 1414×2000px page, i.e. ~13.4% of page width and ~8.7% of page
        // height) — NOT the earlier guessed 92×128/notch 34, which came out
        // visibly oversized (too tall in particular) next to the real
        // design once compared side-by-side against a rendered PDF.
        const ribbonW = 80, ribbonH = 73, notch = 14;
        drawBookmarkRibbon(doc, mL, 0, ribbonW, ribbonH, notch, BLACK);

        // ── "Cover Letter" label, bold, top-right ────────────────────────
        // Baseline at y≈85pt — measured from the same reference image, the
        // label sits a little lower than the ribbon's own bottom edge
        // (ribbonH above), not vertically centered on it.
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(15);
        doc.setTextColor(BLACK[0], BLACK[1], BLACK[2]);
        const labelText = 'Cover Letter';
        doc.text(labelText, pageW - mR - doc.getTextWidth(labelText), 85);

        // ── Full-width rule, below the ribbon + label ────────────────────
        // y≈100pt in the reference, just under both the ribbon and the
        // label — not pushed further down by the ribbon's old, oversized
        // height.
        let y = 100;
        doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
        doc.setLineWidth(1);
        doc.line(mL, y, pageW - mR, y);
        y += 24; // matches the reference's rule-to-date gap

        const parsed = parseGeneratedLetterBodyRich(ctx);

        // ── Date ──────────────────────────────────────────────────────────
        const dateStr = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(dateStr, mL, y);
        y += 46;

        // ── Greeting ──────────────────────────────────────────────────────
        const greetingText = parsed.greeting + (/[,:]$/.test(parsed.greeting) ? '' : ',');
        doc.text(greetingText, mL, y);
        y += 26;

        // ── Body paragraphs, justified ────────────────────────────────────
        const bottomReserve = 150; // room for "Sincerely," + signature space + footer
        for (const para of parsed.bodyParagraphs) {
            if (y > pageH - bottomReserve) { doc.addPage(); y = 72; }
            y = drawRichParagraph(doc, para, mL, y, maxW, 'helvetica', 11.5, TEXT, 17, true);
            y += 14;
        }

        // ── Sign-off, left blank for the applicant to sign by hand ───────
        y += 8;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(11.5);
        doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
        doc.text(parsed.signOff || 'Sincerely,', mL, y);
        y += 58; // blank space to print and sign by hand — no auto-drawn signature

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(12.5);
        doc.text(fullName.toUpperCase(), mL, y);

        // ── Footer rule + centered contact row, pinned near the bottom ───
        const items = [phone, email, address].filter(Boolean);
        if (items.length) {
            const footerRuleY = pageH - 56;
            doc.setDrawColor(RULE[0], RULE[1], RULE[2]);
            doc.setLineWidth(1);
            doc.line(mL, footerRuleY, pageW - mR, footerRuleY);

            doc.setFont('helvetica', 'normal');
            doc.setFontSize(10.5);
            doc.setTextColor(TEXT[0], TEXT[1], TEXT[2]);
            const gap = 28;
            const widths = items.map(t => doc.getTextWidth(t));
            const totalW = widths.reduce((a, b) => a + b, 0) + gap * (items.length - 1);
            let x = mL + (maxW - totalW) / 2;
            const footerTextY = footerRuleY + 22;
            items.forEach((t, i) => {
                doc.text(t, x, footerTextY);
                x += widths[i] + gap;
            });
        }
    }
};

// Solid black "bookmark" ribbon tag: a rectangle anchored at (x, y) —
// (x,y) is its top-left corner — with a triangular notch cut upward out of
// the middle of its bottom edge, drawn as one filled polygon via jsPDF's
// relative-line `lines()` op. Produces the classic bookmark/tag silhouette
// seen in the reference image (flat top and sides, a shallow V cut into
// the bottom-center leaving two short "legs" at the bottom corners).
function drawBookmarkRibbon(doc, x, y, w, h, notchDepth, color) {
    doc.setFillColor(color[0], color[1], color[2]);
    doc.lines(
        [
            [w, 0],                 // top-left -> top-right
            [0, h],                 // top-right -> bottom-right
            [-(w / 2), -notchDepth], // bottom-right -> notch point (up into the shape)
            [-(w / 2), notchDepth]   // notch point -> bottom-left
        ],
        x, y,
        [1, 1], 'F', true // closed:true draws the final edge back up to the start
    );
}
