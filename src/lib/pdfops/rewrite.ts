// Apply "real" edits to a page's content stream: remove text-drawing
// operations, delete / move / resize / replace images, graphics and shapes.
// Everything not edited is copied byte-for-byte from the original stream.
import { PDFName, PDFPage } from 'pdf-lib';
import type { PageEdits } from '../../types';
import { analyzeContent, type PageContent } from './analyze';
import { type Matrix, fmt, invert, mul, num } from './lexer';

const enc = new TextEncoder();
const cm = (m: Matrix) => m.map(fmt).join(' ') + ' cm';

export function hasEdits(e: PageEdits | undefined): e is PageEdits {
  return !!e && (e.removed.length > 0 || Object.keys(e.objects).length > 0);
}

function dataUrlBytes(dataUrl: string): { bytes: Uint8Array; png: boolean } {
  const m = /^data:image\/(png|jpe?g);base64,(.*)$/.exec(dataUrl);
  if (!m) throw new Error('Unsupported image format (use PNG or JPEG)');
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, png: m[1] === 'png' };
}

/** Rewrite the page's content stream in place. Returns false if nothing changed. */
export async function applyPageEdits(page: PDFPage, edits: PageEdits, content?: PageContent): Promise<boolean> {
  if (!hasEdits(edits)) return false;
  const pc = content ?? analyzeContent(page);
  const { ops, bytes } = pc;
  const patches: { start: number; end: number; text: string | null; keep?: boolean }[] = [];
  // "keep" patches insert text without removing anything: start === end

  const removed = new Set(edits.removed);
  for (const i of removed) {
    const o = ops[i];
    if (!o) continue;
    if (o.op === 'Tj' || o.op === 'TJ') patches.push({ start: o.start, end: o.end, text: '' });
    else if (o.op === "'") patches.push({ start: o.start, end: o.end, text: 'T*' });
    else if (o.op === '"') patches.push({ start: o.start, end: o.end, text: `${fmt(num(o.args[0]))} Tw ${fmt(num(o.args[1]))} Tc T*` });
  }

  for (const [key, e] of Object.entries(edits.objects)) {
    const opIndex = Number(key);
    const obj = pc.objects.find((x) => x.op === opIndex);
    const o = ops[opIndex];
    if (!obj || !o) continue;
    if (e.deleted) {
      if (obj.kind === 'path') patches.push({ start: o.start, end: o.end, text: 'n' });
      else patches.push({ start: o.start, end: o.end, text: '' });
      continue;
    }
    const U: Matrix = (e.transform as Matrix | undefined) ?? [1, 0, 0, 1, 0, 0];
    const C = obj.ctm;
    const Ci = invert(C);
    if (!Ci) continue;
    if (e.replace && (obj.kind === 'image' || obj.kind === 'inline')) {
      const { bytes: imgBytes, png } = dataUrlBytes(e.replace.dataUrl);
      const img = png ? await page.doc.embedPng(imgBytes) : await page.doc.embedJpg(imgBytes);
      const name = page.node.newXObject('NourImg', img.ref);
      const m = mul(mul(e.replace.base as Matrix, U), Ci);
      patches.push({ start: o.start, end: o.end, text: `q ${cm(m)} ${name.asString()} Do Q` });
      continue;
    }
    const m = mul(mul(C, U), Ci);
    if (obj.kind === 'path') {
      if (obj.clip) continue; // moving it would change what is clipped
      const s = ops[obj.startOp];
      if (!s) continue;
      patches.push({ start: s.start, end: s.start, text: `q ${cm(m)}\n`, keep: true });
      patches.push({ start: o.end, end: o.end, text: '\nQ', keep: true });
    } else {
      // inline image data is binary; latin1 round-trips bytes 1:1 (see encodeLatin1)
      const orig = decodeLatin1(bytes.subarray(o.start, o.end));
      patches.push({ start: o.start, end: o.end, text: `q ${cm(m)}\n${orig}\nQ` });
    }
  }

  if (!patches.length) return false;
  patches.sort((a, b) => a.start - b.start || (a.keep ? -1 : 1));
  const chunks: Uint8Array[] = [];
  let pos = 0;
  for (const p of patches) {
    if (p.start < pos) continue; // overlapping edit: keep the first one
    chunks.push(bytes.subarray(pos, p.start));
    if (p.text) chunks.push(encodeLatin1(` ${p.text} `));
    pos = p.end;
  }
  chunks.push(bytes.subarray(pos));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  const ctx = page.doc.context;
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(out)));
  return true;
}

function encodeLatin1(s: string): Uint8Array {
  let ascii = true;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) ascii = false;
  if (ascii) return enc.encode(s);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
  return out;
}

function decodeLatin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
