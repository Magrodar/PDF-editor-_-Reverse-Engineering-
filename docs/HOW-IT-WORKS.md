# How a PDF editor works

This is the "reverse engineering" part of the project. Adobe's code was not decompiled; its licence forbids that, and it is not needed.
The PDF format is a public ISO standard (ISO 32000-2). This document explains what is inside a PDF, why editing one is hard, and how Nour PDF is built.

---

## 1. What is inside a PDF file

A PDF is a small database of numbered **objects**, plus an index that says where each object starts in the file.

```
%PDF-1.7
1 0 obj  << /Type /Catalog /Pages 2 0 R /AcroForm 9 0 R >>        endobj   ← root
2 0 obj  << /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>           endobj   ← page tree
3 0 obj  << /Type /Page /MediaBox [0 0 595 842] /Rotate 0
            /Resources << /Font << /F1 5 0 R >> >>
            /Contents 4 0 R /Annots [10 0 R] >>                    endobj   ← one page
4 0 obj  << /Length 44 >> stream
         BT /F1 24 Tf 72 770 Td (Hello) Tj ET                      ← drawing program
         endstream                                                 endobj
5 0 obj  << /Type /Font /Subtype /Type0 ... /ToUnicode 6 0 R >>    endobj   ← embedded font
...
xref  0 11  0000000000 65535 f  0000000017 00000 n ...                      ← index (byte offsets)
trailer << /Root 1 0 R /Size 11 >>
startxref 1234
%%EOF
```

| Building block | Meaning |
|---|---|
| Dictionary `<< /Key value >>` | Most objects; like a JSON object |
| Reference `4 0 R` | Pointer to object number 4 |
| Stream | Binary data (page drawing commands, images, fonts), usually compressed |
| `xref` + `trailer` | Index of byte positions, so a reader can jump to any object |

### A page is a drawing program, not a document

The page's **content stream** is a list of drawing instructions in a stack-based language similar to PostScript:

| Operator | Meaning |
|---|---|
| `q` / `Q` | Save / restore the graphics state |
| `cm` | Change the coordinate system (move, scale, rotate) |
| `BT … ET` | Begin / end a text object |
| `/F1 24 Tf` | Use font F1 at 24 pt |
| `72 770 Td` | Move the text cursor to (72, 770) |
| `<0012003A> Tj` | Draw these **glyph IDs**, not letters |
| `re f` | Rectangle, fill |
| `Do` | Draw an image or other XObject |

Three facts make PDFs hard to edit:

1. **No words, lines or paragraphs.** There are only glyphs at coordinates. "Hello world" might be one `Tj`, or 11 separate ones, in any order.
2. **Text is glyph IDs in a subset font.** To write a new letter, that glyph must exist in the embedded font, and a subset font usually contains only the letters already used.
3. **Arabic is stored already shaped and in visual order.** The file holds the final connected letter forms laid out left to right. The logical text is only recoverable through an optional `/ToUnicode` map.

So "edit this paragraph", as Acrobat Pro does it, means reverse-engineering the layout from coordinates, re-shaping text, and finding or replacing fonts. Acrobat has had 30 years of work on that.

### Coordinates

- The unit is the **point** (1/72 inch). A4 is 595 × 842 pt.
- The origin is at the **bottom-left** and *y* points **up** (screens have *y* pointing down).
- `/MediaBox` is the paper size; `/CropBox` is the visible area and does not have to start at (0, 0).
- `/Rotate 90` rotates the page *when displayed*; the content inside is still drawn unrotated.

### Forms and annotations

Things that "float" over a page (comments, highlights, links, form fields) are **annotations** listed in the page's `/Annots`.
A form field (AcroForm) is a *field* dictionary (name and value) plus one or more *widget* annotations (where it appears and how it looks).

---

## 2. How Acrobat-class editors are structured

Every serious PDF editor has the same three layers:

```
┌──────────────────────────────────────────────┐
│  UI: toolbar, thumbnails, tools, selection   │
├──────────────────────────────────────────────┤
│  Document model: pages, edits, undo history  │
├────────────────────┬─────────────────────────┤
│  Renderer (read)   │  Writer (save)          │
│  parse → rasterize │  modify objects → file  │
└────────────────────┴─────────────────────────┘
```

Acrobat uses Adobe's own PDF Library for both renderer and writer. Chrome uses PDFium, Firefox uses pdf.js, and Preview uses Apple's PDFKit.
The engines are interchangeable; the product is mostly the UI and the edit model.

---

## 3. Nour PDF's architecture

```
electron/main.cjs        Desktop shell: window, menus, native file dialogs,
                         signature library on disk, "Open with" handling
                         installed-font listing, Office → PDF (Office COM / LibreOffice),
                         HTML → PDF
electron/preload.cjs     The ONLY bridge from UI to the operating system

src/lib/pdfjs.ts         READ  – pdf.js renders pages to <canvas>, finds text runs
                                 (for Edit text) and form fields
src/store.ts             MODEL – pages + overlays + form values, immutable, undo/redo
src/components/*         UI    – toolbar, page view, overlay editing, thumbnails, dialogs
src/lib/exporter.ts      WRITE – pdf-lib writes every edit into the real PDF on save
src/lib/bidi.ts          Arabic/English bidirectional layout for writing text
src/lib/geometry.ts      Coordinate conversions, including rotated pages
src/lib/pdfops/*         CONTENT – lexer, font decoding, interpreter and rewriter
                                   for the page content streams (Edit PDF)
src/lib/layout.ts        Groups decoded text into lines and paragraphs for editing
src/lib/doccache.ts      Rebuilds a one-page preview PDF with the content edits applied
src/lib/convert.ts       Images → PDF, PDF → images, PDF → Word, .docx → HTML
src/tools.ts             The "All tools" actions
```

### Key design decision: non-destructive overlays

The original file bytes are **never modified while you work**. Every edit (text, signature, shape) is an *overlay* object in the model, shown as an HTML element on top of the rendered page.
Only when you save does the exporter write the overlays into a new PDF. This gives:

- unlimited undo/redo (the model is immutable; each edit is a new snapshot),
- instant rendering, because pages are not re-rendered after each edit,
- safety: the original file stays untouched until you choose where to save.

### Saving: in place vs. rebuild

- If the pages are still the original pages in the original order, the exporter edits **that** document. Bookmarks, links, metadata and untouched form fields survive.
- If pages were deleted, reordered, merged or added, it builds a new document and copies pages into it.

Overlays are appended to each page's content stream as `q <matrix> cm … Q`.
The matrix (`viewToUserMatrix`) maps "what the user sees" to PDF user space for every `/Rotate` value and crop-box offset. That is why a signature lands exactly where you dropped it even on a sideways scanned page.

### Arabic text: the hard part

Writing Arabic into a PDF needs three steps that a browser normally does for you:

1. **Bidirectional algorithm (UBA, Unicode Annex #9).** `"عقد رقم 15 (Planning)"` contains right-to-left and left-to-right runs. `bidi-js` resolves the levels; `visualRuns()` reorders the runs into left-to-right drawing order and mirrors brackets: `(` inside Arabic becomes `)`.
2. **Shaping.** Each Arabic letter has up to four forms (isolated, initial, medial, final) plus ligatures such as `لا`. fontkit applies the font's OpenType GSUB tables.
3. **Embedding.** Only the glyphs used are embedded (subsetting), with a ToUnicode map, so the saved text stays searchable and copyable.

Fonts: **Cairo** (modern sans) and **Amiri** (classic Naskh serif), both under the SIL Open Font License, which allows embedding.

### "Edit PDF": how real content editing works

A page's text and images live in its **content stream**, a small program such as
`BT /F1 12 Tf 72 700 Td (Hello) Tj ET` or `q 200 0 0 80 50 600 cm /Im1 Do Q`.
Editing means changing that program, not drawing over it:

1. **Lex** (`pdfops/lexer.ts`): split the stream into operators, remembering each one's byte range.
2. **Decode fonts** (`pdfops/fonts.ts`): turn the string bytes into Unicode using the font's ToUnicode map or encoding, and get each glyph's width.
3. **Interpret** (`pdfops/analyze.ts`): replay the graphics state (CTM, text matrix, font, size, spacing, colour) to find where every piece of text, image and vector drawing sits on the page.
4. **Layout** (`layout.ts`): group the text into lines and paragraphs; Arabic glyphs are put back into logical order with the bidi algorithm, and diacritics are merged into their words.
5. **Rewrite** (`pdfops/rewrite.ts`): when you change a paragraph, its original `Tj`/`TJ` operators are cut out of the stream and the new text is written as an overlay (Cairo, Amiri, the original font if installed, or any installed font). Moving or resizing an image wraps its operator in `q <matrix> cm … Q`; deleting removes the operator; replacing embeds a new image XObject.

The page preview is rebuilt from the edited stream, so what you see is what will be saved.
Limits: text inside Form XObjects, rotated text and Type 3 fonts are not offered for editing yet.

### Conversions

- **Images → PDF**: each image is embedded once (JPEG as-is, others as PNG) and scaled to the chosen page size.
- **PDF → images**: pages are rendered with pdf.js at the chosen dpi.
- **PDF → Word**: the same paragraph analysis as *Edit PDF* is written as `.docx` (one section per page, page size kept, fonts, sizes, colours, right-to-left). Images are cropped from a page render. Tables are not rebuilt.
- **Office → PDF**: the desktop app asks Microsoft Office (through PowerShell COM automation) or LibreOffice (`soffice --convert-to pdf`) to do it, because only they lay out Office files exactly. Without either, `.docx` files go through a simplified built-in converter (mammoth → HTML → Chromium print to PDF).

### Signatures from a scan

`cleanSignature()` converts luminance to transparency with a soft edge (no jagged outline), crops to the ink bounding box, and optionally recolours the ink.
Result: a transparent PNG that sits naturally on any document. It is stored in the app's data folder (`%APPDATA%/Nour PDF/signatures` on Windows).

Note: this is a **visual** signature (an image), like a wet signature that has been scanned.
It is not a cryptographic **digital signature** (PKI certificate per ISO 32000 §12.8 / PAdES). That would be a separate feature.

---

## 4. Testing

- `tests/edit.test.ts`: content-stream lexer, reading paragraphs (English and Arabic, colour, image boxes) and writing edits (text removed, image deleted, drawing moved).
- `tests/exporter.test.ts`: bidi ordering, bracket mirroring, overlays on all four rotations with an offset crop box, page reorder/delete/blank/rotate, form filling with no dangling objects, missing-glyph warnings.
- End-to-end runs (Playwright) drove the real UI: open → import a scanned signature → place → add Arabic text → fill form → edit existing text → highlight → rotate → save. The saved PDF was rendered with Poppler and compared with the screen.
- The Electron app was launched headless to check "Open with", the signature library on disk, renderer isolation (no Node.js in the page), and saving through the native dialog path.

---

## 5. Possible next steps (in order of value)

1. Password-protected PDFs: decrypt on open and save edits.
2. Arabic UI language.
3. Reuse the original embedded font when it has all the needed glyphs.
4. OCR for scanned documents (Tesseract with the Arabic model).
5. Compress, page numbers and watermarks.
6. Cryptographic digital signatures (PAdES) with a certificate.
