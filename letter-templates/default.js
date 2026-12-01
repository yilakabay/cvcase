// letter-templates/default.js
//
// Hand-coded design recipe for the "default" (Classic) application-letter
// template — the pinned, always-first entry in the template strip on
// app.html's letter result page.
//
// This mirrors the CV template split (functions/lib/cv-template-<id>.js):
// each letter template is its own small file here, registering itself into
// a shared global registry, window.LETTER_TEMPLATES_LIB. A file defines
// ONLY the visual recipe (font, margin, accent bar) — the actual PDF
// drawing engine (renderHtmlToPdf / wrapBlockToPdfLines / renderPdfLine)
// lives once in app.html and is shared by every template, the same way
// cv-template-<id>.js modules share functions/lib/cv-shared.js's helpers.
//
// To add a new template later:
//   1. Design its recipe in a new letter-templates/<id>.js file, following
//      this file's shape (an entry keyed by the new id).
//   2. Load it with a plain <script src="letter-templates/<id>.js"></script>
//      right next to this one's <script> tag in app.html — NOT a `defer`
//      tag, so it's guaranteed to run before the main inline script reads
//      window.LETTER_TEMPLATES_LIB at the top of its letter-template setup.
//   3. Tell the admin the new id + a display name so they can post its
//      gallery thumbnail through admin.html's "Letter Templates" page.
//      Until they post it, nothing shows it in the strip; once they do,
//      this recipe is what makes it actually render that way. An id posted
//      ahead of its recipe being written safely falls back to 'default' in
//      the meantime (same resolveTemplate() fallback pattern as CVs), so
//      posting the gallery card first is never blocked on the design.
//
// 'pinned: true' means this entry is a permanent, always-first member of
// the strip — it is never bumped later, and anything posted through the
// admin "Letter Templates" page is inserted right after every pinned entry
// (newest posted sits closest to the pinned ones), never before it and
// never appended to the very end.
window.LETTER_TEMPLATES_LIB = window.LETTER_TEMPLATES_LIB || {};
window.LETTER_TEMPLATES_LIB['default'] = {
    name: 'Classic',
    pinned: true,
    swatch: '#111827', // shown in the strip until/unless a thumbnail is posted for it
    style: {
        font: 'times',
        margin: 72,
        accentColor: null
    }
};
