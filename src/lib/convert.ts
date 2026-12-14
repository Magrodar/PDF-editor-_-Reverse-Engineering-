// Conversions: images <-> PDF, PDF -> Word (.docx), Word/Office -> PDF.
import { PDFDocument } from 'pdf-lib';
import {
  AlignmentType,
  Document,
  ImageRun,
  Packer,
  Paragraph,
  TextRun,
  LineRuleType,
  type ISectionOptions,
} from 'docx';
import { loadPdfjs, releaseDoc } from './pdfjs';
import { analyzeContent } from './pdfops/analyze';
import { buildLayout, type TextBlock } from './layout';
import { loadImage } from './image';
import type { PageRef, Rotation } from '../types';

// ---------------------------------------------------------------- images -> PDF
export interface ImagesToPdfOptions {
  pageSize: 'a4' | 'letter' | 'fit';
  orientation: 'auto' | 'portrait' | 'landscape';
  margin: number; // points
}

const SIZES = { a4: [595.28, 841.89], letter: [612, 792] } as const;

function dataUrlBytes(dataUrl: string): { bytes: Uint8Array; png: boolean } {
  const m = /^data:image\/(png|jpe?g);base64,(.*)$/.exec(dataUrl);
  if (!m) throw new Error('Unsupported image format');
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, png: m[1] === 'png' };
}

/** One page per image (images must already be PNG or JPEG). */
export async function imagesToPdf(images: { dataUrl: string; w: number; h: number }[], opt: ImagesToPdfOptions): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setProducer('Nour PDF');
  for (const im of images) {
    const { bytes, png } = dataUrlBytes(im.dataUrl);
    const img = png ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
    let pw: number, ph: number;
    if (opt.pageSize === 'fit') {
      // 96 dpi, the size the picture has on screen
      pw = im.w * 0.75 + opt.margin * 2;
      ph = im.h * 0.75 + opt.margin * 2;
    } else {
      [pw, ph] = SIZES[opt.pageSize];
      const landscape = opt.orientation === 'landscape' || (opt.orientation === 'auto' && im.w > im.h);
      if (landscape) [pw, ph] = [ph, pw];
    }
    const page = doc.addPage([pw, ph]);
    const aw = pw - opt.margin * 2;
    const ah = ph - opt.margin * 2;
    const s = Math.min(aw / im.w, ah / im.h);
    const w = im.w * s;
    const h = im.h * s;
    page.drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
  }
  return doc.save({ useObjectStreams: true });
}

// ---------------------------------------------------------------- PDF -> images
export interface PdfToImagesOptions {
  format: 'png' | 'jpeg';
  dpi: number;
  pages?: number[]; // 0-based; default all
}

const canvasBytes = (c: HTMLCanvasElement, type: string) =>
  new Promise<Uint8Array>((res, rej) =>
    c.toBlob(async (b) => (b ? res(new Uint8Array(await b.arrayBuffer())) : rej(new Error('Could not encode image'))), type, 0.92),
  );

async function withPdfjs<T>(bytes: Uint8Array, fn: (doc: Awaited<ReturnType<typeof loadPdfjs>>) => Promise<T>): Promise<T> {
  const id = 'conv:' + Math.random().toString(36).slice(2);
  const doc = await loadPdfjs(id, bytes);
  try {
    return await fn(doc);
  } finally {
    releaseDoc(id);
  }
}

async function renderToCanvas(page: Awaited<ReturnType<Awaited<ReturnType<typeof loadPdfjs>>['getPage']>>, scale: number) {
  const viewport = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.floor(viewport.width));
  c.height = Math.max(1, Math.floor(viewport.height));
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return c;
}

export async function pdfToImages(bytes: Uint8Array, baseName: string, opt: PdfToImagesOptions, progress?: (i: number, n: number) => void) {
  return withPdfjs(bytes, async (doc) => {
    const list = opt.pages ?? Array.from({ length: doc.numPages }, (_, i) => i);
    const digits = String(doc.numPages).length;
    const out: { name: string; data: Uint8Array; mime: string }[] = [];
    for (let k = 0; k < list.length; k++) {
      progress?.(k + 1, list.length);
      const page = await doc.getPage(list[k] + 1);
      const c = await renderToCanvas(page, opt.dpi / 72);
      const mime = opt.format === 'png' ? 'image/png' : 'image/jpeg';
      out.push({
        name: `${baseName}_page-${String(list[k] + 1).padStart(digits, '0')}.${opt.format === 'png' ? 'png' : 'jpg'}`,
        data: await canvasBytes(c, mime),
        mime,
      });
      c.width = c.height = 0;
    }
    return out;
  });
}

// ---------------------------------------------------------------- PDF -> Word
const cleanFontName = (n: string) =>
  n
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/[,-](Bold|Italic|Oblique|Regular|BoldItalic|BoldMT|ItalicMT|BoldItalicMT|MT|PSMT|PS).*$/i, '')
    .replace(/(PSMT|MT|PS)$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .replace(/^Unknown$/, '') || 'Calibri';

const PX = 96 / 72; // docx image sizes are in pixels at 96 dpi
const TW = 20; // twips per point

export interface DocxStats {
  pages: number;
  paragraphs: number;
  images: number;
  scannedPages: number; // pages with no readable text
}

export async function pdfToDocx(bytes: Uint8Array, progress?: (i: number, n: number) => void): Promise<{ data: Uint8Array; stats: DocxStats }> {
  const lib = await PDFDocument.load(bytes, { updateMetadata: false });
  const stats: DocxStats = { pages: lib.getPageCount(), paragraphs: 0, images: 0, scannedPages: 0 };
  const sections: ISectionOptions[] = [];
  await withPdfjs(bytes, async (pdfjsDoc) => {
    for (let i = 0; i < lib.getPageCount(); i++) {
      progress?.(i + 1, lib.getPageCount());
      const page = lib.getPage(i);
      const crop = page.getCropBox();
      const rot = ((((page.getRotation().angle % 360) + 360) % 360) as Rotation);
      const ref: PageRef = { id: 'p', docId: 'd', srcIndex: i, baseRotation: rot, userRotation: 0, width: crop.width, height: crop.height };
      const layout = buildLayout(analyzeContent(page), { x: crop.x, y: crop.y, w: crop.width, h: crop.height }, ref, undefined, true);
      const vw = rot % 180 ? crop.height : crop.width;
      const vh = rot % 180 ? crop.width : crop.height;
      const hasText = layout.blocks.some((b) => b.text.trim());
      if (!hasText) stats.scannedPages++;

      type Item = { y: number; x: number; bottom: number; block?: TextBlock; img?: { x: number; y: number; w: number; h: number } };
      const items: Item[] = layout.blocks.filter((b) => b.text.trim()).map((b) => ({ y: b.y, x: b.x, bottom: b.y + b.h, block: b }));
      const pics = layout.objects.filter(
        (o) => (o.kind === 'image' || o.kind === 'inline' || o.kind === 'form') && o.w > 8 && o.h > 8 && !(hasText && o.w * o.h > 0.6 * vw * vh),
      );
      let canvas: HTMLCanvasElement | null = null;
      const scale = 2;
      if (pics.length) canvas = await renderToCanvas(await pdfjsDoc.getPage(i + 1), scale);
      for (const p of pics) {
        const x = Math.max(0, p.x);
        const y = Math.max(0, p.y);
        const w = Math.min(vw - x, p.w);
        const h = Math.min(vh - y, p.h);
        if (w > 4 && h > 4) items.push({ y, x, bottom: y + h, img: { x, y, w, h } });
      }
      items.sort((a, b) => (Math.abs(a.y - b.y) < 4 ? a.x - b.x : a.y - b.y));

      const margin = 36;
      const children: Paragraph[] = [];
      let lastBottom = margin;
      for (const it of items) {
        const gap = Math.max(0, Math.min(300, it.y - lastBottom));
        lastBottom = Math.max(lastBottom, it.bottom);
        if (it.img && canvas) {
          const c = document.createElement('canvas');
          c.width = Math.round(it.img.w * scale);
          c.height = Math.round(it.img.h * scale);
          c.getContext('2d')!.drawImage(canvas, it.img.x * scale, it.img.y * scale, c.width, c.height, 0, 0, c.width, c.height);
          const data = await canvasBytes(c, 'image/png');
          const maxW = vw - margin * 2;
          const k = Math.min(1, maxW / it.img.w);
          children.push(
            new Paragraph({
              spacing: { before: Math.round(gap * TW) },
              indent: { left: Math.round(Math.max(0, it.img.x - margin) * TW) },
              children: [new ImageRun({ type: 'png', data, transformation: { width: Math.round(it.img.w * k * PX), height: Math.round(it.img.h * k * PX) } })],
            }),
          );
          stats.images++;
          continue;
        }
        const b = it.block!;
        const font = cleanFontName(b.fontName);
        const size = Math.max(2, Math.round(b.fontSize * 2)); // half-points
        const color = b.color.replace('#', '');
        const runs: TextRun[] = [];
        b.text.split('\n').forEach((line, k) => {
          runs.push(
            new TextRun({
              text: line,
              break: k > 0 ? 1 : undefined,
              font: { ascii: font, hAnsi: font, cs: font, eastAsia: font },
              size,
              sizeComplexScript: size,
              bold: b.bold,
              boldComplexScript: b.bold,
              italics: b.italic,
              color: color === '000000' ? undefined : color,
              rightToLeft: b.rtl,
            }),
          );
        });
        const natural = b.rtl ? 'right' : 'left';
        // natural alignment (right for Arabic, left for English) is Word's default:
        // leave it out, older Word versions do not understand "start"/"end"
        const alignment =
          b.align === 'center' ? AlignmentType.CENTER : b.align === natural ? undefined : b.rtl ? undefined : AlignmentType.RIGHT;
        const leftIndent = Math.max(0, b.x - margin);
        const rightIndent = Math.max(0, vw - margin - (b.x + b.w));
        children.push(
          new Paragraph({
            bidirectional: b.rtl,
            alignment,
            // multi-line paragraphs keep the PDF's exact line distance
            spacing:
              b.lines.length > 1
                ? { before: Math.round(gap * TW), after: 0, line: Math.round(b.lineHeight * b.fontSize * TW), lineRule: LineRuleType.EXACT }
                : { before: Math.round(gap * TW), after: 0 },
            indent: b.align === 'center' ? undefined : b.rtl ? { right: Math.round(rightIndent * TW) } : { left: Math.round(leftIndent * TW) },
            children: runs,
          }),
        );
        stats.paragraphs++;
      }
      if (canvas) canvas.width = canvas.height = 0;
      if (!children.length) children.push(new Paragraph({ children: [] }));
      sections.push({
        properties: {
          page: {
            size: { width: Math.round(vw * TW), height: Math.round(vh * TW) },
            margin: { top: margin * TW, bottom: margin * TW, left: margin * TW, right: margin * TW },
          },
        },
        children,
      });
    }
  });
  const doc = new Document({ creator: 'Nour PDF', sections });
  const blob = await Packer.toBlob(doc);
  return { data: new Uint8Array(await blob.arrayBuffer()), stats };
}

// ---------------------------------------------------------------- Word -> PDF (built-in fallback)
/** Used when neither Microsoft Office nor LibreOffice is installed: .docx -> HTML -> PDF. */
export async function docxToHtml(bytes: Uint8Array): Promise<string> {
  const mammoth = (await import('mammoth/mammoth.browser.js')).default as {
    convertToHtml(input: { arrayBuffer: ArrayBuffer }): Promise<{ value: string }>;
  };
  const { value } = await mammoth.convertToHtml({ arrayBuffer: bytes.slice().buffer as ArrayBuffer });
  // every paragraph picks its own direction, so Arabic is right-to-left
  const body = value.replace(/<(p|h[1-6]|li|td)(\s|>)/g, '<$1 dir="auto"$2');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body { font-family: Calibri, Arial, 'Segoe UI', Tahoma, sans-serif; font-size: 11pt; line-height: 1.35; color: #000; }
    p { margin: 0 0 8pt; } table { border-collapse: collapse; } td, th { border: 1px solid #999; padding: 3pt 5pt; vertical-align: top; }
    img { max-width: 100%; } h1 { font-size: 20pt; } h2 { font-size: 16pt; } h3 { font-size: 13pt; }
  </style></head><body>${body}</body></html>`;
}

export async function imageSize(dataUrl: string) {
  const img = await loadImage(dataUrl);
  return { w: img.naturalWidth, h: img.naturalHeight };
}
