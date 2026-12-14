// "All tools" actions: conversions and page tools that create new files.
import { appendFiles, build, openFiles } from './actions';
import { docxToHtml, imagesToPdf, pdfToDocx, pdfToImages, type ImagesToPdfOptions, type PdfToImagesOptions } from './lib/convert';
import { normalizeImage } from './lib/image';
import { platform } from './platform';
import { getState, setState, toast } from './store';

export interface PickedImage {
  id: string;
  name: string;
  dataUrl: string;
  w: number;
  h: number;
}

export async function pickImages(): Promise<PickedImage[]> {
  const files = await platform.openImages();
  const out: PickedImage[] = [];
  for (const f of files) {
    try {
      const n = await normalizeImage(f.dataUrl, 3000);
      out.push({ id: Math.random().toString(36).slice(2), name: f.name, ...n });
    } catch {
      toast(`Could not read ${f.name}`, 'error');
    }
  }
  return out;
}

const baseName = () => (getState().fileName ?? 'document.pdf').replace(/\.pdf$/i, '');

async function busy<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  setState({ busy: label });
  try {
    return await fn();
  } catch (e) {
    toast((e as Error).message || String(e), 'error');
    return undefined;
  } finally {
    setState({ busy: null });
  }
}

export async function createPdfFromImages(images: PickedImage[], opt: ImagesToPdfOptions, mode: 'new' | 'insert') {
  if (!images.length) return;
  const data = await busy('Creating PDF…', () => imagesToPdf(images, opt));
  if (!data) return;
  const name = images.length === 1 ? images[0].name.replace(/\.[^.]+$/, '') + '.pdf' : 'Images.pdf';
  if (mode === 'insert' && getState().doc.pages.length) {
    await appendFiles([{ name, data }], getState().currentPage);
  } else {
    if (!(await openFiles([{ name, data }]))) return;
    setState({ dirty: true });
    toast(`Created a PDF with ${images.length} page${images.length === 1 ? '' : 's'} — press Save to keep it.`);
  }
}

export async function convertPdfToWord() {
  if (!getState().doc.pages.length) return;
  const res = await busy('Converting to Word…', async () => {
    const bytes = await build();
    return pdfToDocx(bytes, (i, n) => setState({ busy: `Converting to Word… page ${i} of ${n}` }));
  });
  if (!res) return;
  const saved = await platform.saveFile(
    `${baseName()}.docx`,
    res.data,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Word document',
    'docx',
  );
  if (!saved) return;
  const { stats } = res;
  if (stats.scannedPages === stats.pages)
    toast(`Saved ${saved.name}. This PDF is scanned (pictures of pages, no text), so Word got the pictures only. Text recognition (OCR) is not available yet.`, 'error');
  else if (stats.scannedPages)
    toast(`Saved ${saved.name}. ${stats.scannedPages} scanned page(s) came out as pictures (no OCR yet).`);
  else toast(`Saved ${saved.name} (${stats.paragraphs} paragraphs, ${stats.images} images).`);
}

export async function exportPagesAsImages(opt: PdfToImagesOptions) {
  if (!getState().doc.pages.length) return;
  const files = await busy('Rendering pages…', async () => {
    const bytes = await build();
    return pdfToImages(bytes, baseName(), opt, (i, n) => setState({ busy: `Rendering page ${i} of ${n}…` }));
  });
  if (!files) return;
  const where = files.length === 1 ? (await platform.saveFile(files[0].name, files[0].data, files[0].mime, 'Image', opt.format === 'png' ? 'png' : 'jpg'))?.name : await platform.saveFiles(files);
  if (where) toast(`Saved ${files.length} image${files.length === 1 ? '' : 's'}${files.length > 1 ? ` to ${where}` : ''}.`);
}

/** "1-3, 5, 8-10" -> [[0,1,2],[4],[7,8,9]] (each part becomes one file). */
export function parseRanges(text: string, pageCount: number): number[][] | string {
  const groups: number[][] = [];
  for (const raw of text.split(/[,;،]/)) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(\d+)\s*(?:-|–|to)\s*(\d+|end)$/i.exec(part) ?? /^(\d+)$/.exec(part);
    if (!m) return `"${part}" is not a page or range (use e.g. 1-3, 5, 8-end)`;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : /end/i.test(m[2]) ? pageCount : Number(m[2]);
    if (a < 1 || b < a || b > pageCount) return `"${part}" is outside 1–${pageCount}`;
    groups.push(Array.from({ length: b - a + 1 }, (_, k) => a - 1 + k));
  }
  return groups.length ? groups : 'Enter at least one page range';
}

export async function splitDocument(groups: number[][]) {
  const pages = getState().doc.pages;
  const files = await busy('Splitting…', async () => {
    const out: { name: string; data: Uint8Array; mime: string }[] = [];
    for (const g of groups) {
      const label = g.length === 1 ? `${g[0] + 1}` : `${g[0] + 1}-${g[g.length - 1] + 1}`;
      out.push({ name: `${baseName()}_pages_${label}.pdf`, data: await build(g.map((i) => pages[i].id)), mime: 'application/pdf' });
    }
    return out;
  });
  if (!files) return;
  const where = await platform.saveFiles(files);
  if (where) toast(`Saved ${files.length} PDF file${files.length === 1 ? '' : 's'} to ${where}.`);
}

export async function convertOfficeToPdf() {
  const d = window.desktop;
  if (!d) return browserDocxToPdf();
  const picked = await d.pickOfficeFile();
  if (!picked) return;
  const res = await busy(`Converting ${picked.name}…`, async () => {
    const r = await d.convertOffice(picked.path);
    if (r.engine !== 'none') return { name: r.name, data: r.data, note: '' };
    if (/\.docx$/i.test(picked.name) && r.source) {
      const html = await docxToHtml(r.source);
      const data = await d.htmlToPdf(html);
      return {
        name: r.name,
        data,
        note: 'Microsoft Office / LibreOffice was not found, so the built-in converter was used: text, tables and pictures are kept, but the layout is simplified.',
      };
    }
    throw new Error('To convert this file, Microsoft Office or LibreOffice (free) must be installed on this computer.');
  });
  if (!res) return;
  if (!(await openFiles([{ name: res.name, data: res.data }]))) return;
  setState({ dirty: true });
  toast(res.note || `Converted ${picked.name} — press Save to keep the PDF.`, res.note ? 'error' : 'info');
}

// Browser version: no Office here, so a .docx is laid out by the browser and
// printed; the print dialog's "Save as PDF" keeps real, selectable text.
async function browserDocxToPdf() {
  const file = await new Promise<File | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
  if (!file) return;
  if (!/\.docx$/i.test(file.name)) {
    toast('The browser version converts Word .docx files only. Excel and PowerPoint need the desktop app.', 'error');
    return;
  }
  let html: string;
  try {
    html = await docxToHtml(new Uint8Array(await file.arrayBuffer()));
  } catch {
    toast(`Could not read ${file.name}`, 'error');
    return;
  }
  const title = file.name.replace(/\.docx$/i, '');
  html = html.replace('<head>', `<head><title>${title.replace(/[<>&]/g, '')}</title><style>@page { size: A4; margin: 20mm; }</style>`);
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write(html);
  doc.close();
  await new Promise((r) => setTimeout(r, 400));
  toast('In the print window choose "Save as PDF" as the destination.', 'info');
  const prevTitle = document.title;
  document.title = title; // Chrome suggests this as the PDF file name
  frame.contentWindow!.focus();
  frame.contentWindow!.print();
  document.title = prevTitle;
  setTimeout(() => frame.remove(), 1000);
}
