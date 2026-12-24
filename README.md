# Nour PDF

A personal desktop PDF editor (Windows / macOS / Linux) with full Arabic support.
Built from the open PDF standard (ISO 32000) and open-source libraries, not by copying Adobe Acrobat.

## What it does

The home screen shows **All tools** (also `Ctrl+T` or the *All tools* button):

| Tool | What you can do |
|---|---|
| **Edit PDF** (`E`) | Click any paragraph to retype it (Arabic and English): fix a word, add or delete letters, change font (Cairo, Amiri or any font installed on your computer), size, colour, bold. The old text is really removed from the file, not covered. Click an image or drawing to move, resize, replace or delete it. |
| **Images → PDF** | Combine many photos or scans into one PDF; reorder by drag, page size A4 / Letter / fit to image, portrait / landscape / auto, margins |
| **Word / Excel / PowerPoint → PDF** | Uses Microsoft Office if installed, otherwise LibreOffice; without either, a built-in simplified converter for `.docx` only |
| **PDF → Word** | Creates an editable `.docx`: one Word page per PDF page, paragraphs with font, size, bold, colour and Arabic right-to-left, plus images |
| **PDF → Images** | Every page, the current page or a range as PNG or JPG at 72–300 dpi |
| **Combine PDFs** | Merge other PDFs into the open one |
| **Organize pages** | Reorder (drag thumbnails), rotate, delete, insert blank page, insert images as new pages |
| **Split PDF** | Split by ranges (`1-3, 5, 8-end`) or every N pages |
| **Sign** | Scanned or drawn signature with automatic background removal, reusable library, place on all pages |

Also: add new text, fill forms (Arabic values too), highlight, pen, shapes, whiteout, sticky-note comments, undo/redo, zoom, drag and drop, unsaved-changes protection.
The first save always asks for a new file name (`<name>_edited.pdf`), so the original is never overwritten by accident.

### Keyboard shortcuts

`V` select · `E` edit PDF · `T` add text · `S` sign · `I` image · `H` highlight · `D` draw · `R` box · `O` ellipse · `L` line · `A` arrow · `W` whiteout · `N` comment
`Ctrl+T` all tools · `Ctrl+O` open · `Ctrl+S` save · `Ctrl+Shift+S` save as · `Ctrl+Z` / `Ctrl+Y` undo / redo · `Ctrl+D` duplicate · `Del` delete selected · arrow keys nudge (Shift = 10 pt) · `Esc` cancel

## Install as a desktop app (recommended)

This works on Windows 11 with **Smart App Control** switched on, because the program that runs is Chrome or Edge, which is signed.

1. Open **https://magrodar.github.io/PDF-editor-_-Reverse-Engineering-/** in Chrome or Edge.
2. Click **Install Nour PDF on this computer** on the home screen (or the install icon at the end of the address bar).

You get a Start-menu entry, its own window and *Open with → Nour PDF* for PDF files. It works offline after the first start and updates itself. Your PDFs are never uploaded anywhere.

Differences from the `.exe` version below: Word → PDF handles `.docx` only, through the print dialog (*Save as PDF*); Excel and PowerPoint need the `.exe`; to use the fonts on your computer choose *Fonts on this computer…* in the font list once and allow it.

## Windows `.exe` version

Every push to GitHub builds the Windows app automatically (*Actions* tab → latest **Build desktop app** run → artifact **NourPDF-Windows**). It contains:

- `Nour PDF-<version>-setup.exe`: installer. It adds a Start-menu entry and the *Open with* association for PDFs.
- `Nour PDF-<version>-portable.exe`: runs without installing.

The app is not code-signed, so Windows SmartScreen shows *"Windows protected your PC"* the first time. Click **More info → Run anyway**. If **Smart App Control** is on, Windows blocks unsigned programs with no way to continue: use the desktop app above instead.

## Build from source

Requires Node.js 20 or newer.

```bash
npm install
npm run dev        # run the app with live reload
npm test           # unit + export tests
npm run dist:win   # build Windows installer + portable into release/
npm run dist       # build for the current OS
```

## Known limitations

These are honest limits of the current version, not hidden bugs:

- **Editing text** rewrites a whole paragraph as a new text box. Text drawn inside Form XObjects, rotated text and text in Type 3 fonts cannot be selected for editing yet. If the original font cannot be found on your computer, Cairo or Amiri is used instead.
- **Scanned PDFs** are pictures of text: there is no OCR yet, so their text cannot be edited, and PDF → Word puts them in as images.
- **PDF → Word** is an approximation: paragraphs, fonts and images come across, but tables, columns and exact positions are not rebuilt.
- **Office → PDF** gives exact results only with Microsoft Office or LibreOffice installed. The built-in fallback handles `.docx` only, with simplified layout. The Microsoft Office path has not yet been tested on a real Windows machine.
- **Whiteout** hides content visually; the text underneath is still in the file. Use *Edit PDF* → delete to really remove it.
- **Filled form fields are flattened**: a field you change is written into the page and removed from the form.
- **Encrypted or password-protected PDFs** can be viewed, but saving edits is not supported yet. No password protection, compression or watermarks yet.

## Third-party components

| Component | Purpose | License |
|---|---|---|
| [pdf.js](https://github.com/mozilla/pdf.js) | Rendering and reading PDFs | Apache-2.0 |
| [pdf-lib](https://github.com/Hopding/pdf-lib) + fontkit | Writing PDFs, font embedding and Arabic shaping | MIT |
| [bidi-js](https://github.com/lojjic/bidi-js) | Unicode bidirectional algorithm | MIT |
| [docx](https://github.com/dolanmiu/docx) | Writing Word files | MIT |
| [mammoth](https://github.com/mwilliamson/mammoth.js) | Built-in `.docx` reader for the fallback converter | BSD-2-Clause |
| Electron, React, lucide icons | Desktop shell, UI, icons | MIT / ISC |
| Cairo, Amiri fonts | Arabic + Latin fonts embedded in saved PDFs | SIL Open Font License 1.1 |

See [`docs/HOW-IT-WORKS.md`](docs/HOW-IT-WORKS.md) for how PDFs and this editor work internally.
