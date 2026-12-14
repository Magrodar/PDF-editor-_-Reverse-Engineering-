// Caches shared by Edit mode, previews and converters:
//  - the parsed pdf-lib document of every opened file,
//  - the analysed content of each page,
//  - rendered previews of pages whose original content was edited
//    (we rebuild a one-page PDF with the edits and let pdf.js render it, so
//    what you see is exactly what will be saved).
import { PDFDocument } from 'pdf-lib';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { PageEdits, PageRef, SourceDoc } from '../types';
import { analyzeContent, type PageContent } from './pdfops/analyze';
import { applyPageEdits, hasEdits } from './pdfops/rewrite';
import { getPage, loadPdfjs, releaseDoc } from './pdfjs';
import type { Crop } from './layout';

const libDocs = new Map<string, Promise<PDFDocument>>();
export function getLibDoc(src: SourceDoc): Promise<PDFDocument> {
  let p = libDocs.get(src.id);
  if (!p) {
    p = PDFDocument.load(src.bytes, { updateMetadata: false });
    libDocs.set(src.id, p);
    p.catch(() => libDocs.delete(src.id));
  }
  return p;
}

const contents = new Map<string, Promise<{ content: PageContent; crop: Crop }>>();
export function getPageContent(src: SourceDoc, index: number) {
  const key = `${src.id}:${index}`;
  let p = contents.get(key);
  if (!p) {
    p = getLibDoc(src).then((d) => {
      const page = d.getPage(index);
      const c = page.getCropBox();
      return { content: analyzeContent(page), crop: { x: c.x, y: c.y, w: c.width, h: c.height } };
    });
    contents.set(key, p);
    p.catch(() => contents.delete(key));
  }
  return p;
}

function hash(s: string) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const previews = new Map<string, Promise<void>>(); // previewId -> loaded
const currentPreview = new Map<string, string>(); // pageId -> previewId

/** The pdf.js page to draw for this page ref, with content edits applied. */
export async function renderablePage(src: SourceDoc, page: PageRef, edits: PageEdits | undefined): Promise<PDFPageProxy> {
  if (!hasEdits(edits)) return getPage(page.docId, page.srcIndex);
  const id = `prev:${page.id}:${hash(JSON.stringify(edits))}`;
  let p = previews.get(id);
  if (!p) {
    p = (async () => {
      const srcDoc = await getLibDoc(src);
      const out = await PDFDocument.create();
      const [copied] = await out.copyPages(srcDoc, [page.srcIndex]);
      out.addPage(copied);
      await applyPageEdits(copied, edits);
      const bytes = await out.save({ useObjectStreams: false });
      await loadPdfjs(id, bytes);
    })();
    previews.set(id, p);
    p.catch(() => previews.delete(id));
  }
  await p;
  const old = currentPreview.get(page.id);
  if (old && old !== id) {
    // keep only a few versions per page (undo/redo flips between them)
    setTimeout(() => {
      if (currentPreview.get(page.id) !== old) {
        previews.delete(old);
        releaseDoc(old);
      }
    }, 30000);
  }
  currentPreview.set(page.id, id);
  return getPage(id, 0);
}

export function forgetDoc(docId: string) {
  libDocs.delete(docId);
  for (const k of [...contents.keys()]) if (k.startsWith(docId + ':')) contents.delete(k);
}
