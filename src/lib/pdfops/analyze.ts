// Interpret a page's content stream (like a renderer would, but without
// painting) to find WHAT is on the page and WHERE: text runs, images, embedded
// graphics (form XObjects) and vector shapes. Every item remembers the index
// of the operation(s) that drew it, so the editor can remove or move exactly
// that item in the original stream.
import { PDFArray, PDFDict, PDFName, PDFPage, PDFRef, PDFStream } from 'pdf-lib';
import { IDENTITY, type Matrix, type Op, apply, isName, isStr, mul, num, parseContent } from './lexer';
import { fontReader, streamBytes, type FontReader } from './fonts';

export interface TextSeg {
  op: number;
  glyphs: string[]; // unicode text of each glyph, in drawing order
  ok: boolean; // false when some glyph could not be decoded to Unicode
  x0: number; // baseline start (user space)
  y0: number;
  x1: number; // baseline end
  y1: number;
  size: number; // font size in user units
  up: [number, number]; // unit vector pointing "up" for the glyphs
  font: FontReader;
  color: string;
  invisible: boolean; // render mode 3 (OCR text layers over scans)
}

export interface ContentObject {
  kind: 'image' | 'form' | 'inline' | 'path';
  op: number; // the operation that paints it (Do / BI / path-painting op)
  startOp: number; // first operation belonging to it (path construction start)
  ctm: Matrix; // CTM in effect when it was painted
  corners: [number, number][]; // outline in user space
  clip?: boolean; // path also sets a clipping path (cannot be moved safely)
  name?: string; // XObject resource name
}

export interface PageContent {
  bytes: Uint8Array;
  ops: Op[];
  texts: TextSeg[];
  objects: ContentObject[];
}

export function pageContentBytes(page: PDFPage): Uint8Array {
  const c = page.node.lookup(PDFName.of('Contents'));
  const parts: Uint8Array[] = [];
  const add = (s: unknown) => {
    const b = streamBytes(s);
    if (b) parts.push(b);
  };
  if (c instanceof PDFArray) for (let i = 0; i < c.size(); i++) add(c.lookup(i));
  else if (c instanceof PDFStream) add(c);
  // join with a newline so tokens from different streams never merge
  const total = parts.reduce((n, p) => n + p.length + 1, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
    out[o++] = 10;
  }
  return out;
}

const hex2 = (v: number) =>
  Math.round(Math.min(1, Math.max(0, v)) * 255)
    .toString(16)
    .padStart(2, '0');

function colorFrom(args: number[], space: 'gray' | 'rgb' | 'cmyk' | 'other'): string {
  let r = 0,
    g = 0,
    b = 0;
  if (space === 'gray' || args.length === 1) r = g = b = args[0] ?? 0;
  else if (space === 'cmyk' || args.length === 4) {
    const [c, m, y, k] = args;
    r = (1 - c) * (1 - k);
    g = (1 - m) * (1 - k);
    b = (1 - y) * (1 - k);
  } else if (args.length >= 3) [r, g, b] = args;
  return '#' + hex2(r) + hex2(g) + hex2(b);
}

interface GState {
  ctm: Matrix;
  fill: string;
  fillSpace: 'gray' | 'rgb' | 'cmyk' | 'other';
  font: FontReader | null;
  fontSize: number;
  tc: number;
  tw: number;
  th: number;
  tl: number;
  rise: number;
  tr: number;
}

export function analyzeContent(page: PDFPage, bytes = pageContentBytes(page)): PageContent {
  const ops = parseContent(bytes);
  const resources = page.node.Resources();
  const fontDicts = resources?.lookup(PDFName.of('Font'));
  const xobjects = resources?.lookup(PDFName.of('XObject'));
  const readers = new Map<string, FontReader>();
  const getFont = (name: string): FontReader => {
    let r = readers.get(name);
    if (!r) {
      const d = fontDicts instanceof PDFDict ? fontDicts.lookup(PDFName.of(name)) : undefined;
      r = fontReader(d instanceof PDFDict ? d : undefined);
      readers.set(name, r);
    }
    return r;
  };
  const xobj = (name: string): PDFStream | undefined => {
    if (!(xobjects instanceof PDFDict)) return undefined;
    const v = xobjects.get(PDFName.of(name));
    const s = v instanceof PDFRef ? page.doc.context.lookup(v) : v;
    return s instanceof PDFStream ? s : undefined;
  };

  let gs: GState = {
    ctm: IDENTITY,
    fill: '#000000',
    fillSpace: 'gray',
    font: null,
    fontSize: 12,
    tc: 0,
    tw: 0,
    th: 1,
    tl: 0,
    rise: 0,
    tr: 0,
  };
  const stack: GState[] = [];
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;
  const texts: TextSeg[] = [];
  const objects: ContentObject[] = [];
  let path: [number, number][] = [];
  let pathStart = -1;
  let clip = false;

  const td = (tx: number, ty: number) => {
    tlm = mul([1, 0, 0, 1, tx, ty], tlm);
    tm = tlm;
  };

  const show = (opIndex: number, bytes: Uint8Array) => {
    const f = gs.font ?? getFont('');
    const fs = gs.fontSize;
    const trm0 = mul(mul([fs * gs.th, 0, 0, fs, 0, gs.rise], tm), gs.ctm);
    const [x0, y0] = apply(trm0, 0, 0);
    const upv = [trm0[2], trm0[3]];
    const size = Math.hypot(upv[0], upv[1]);
    const glyphs: string[] = [];
    let ok = true;
    let adv = 0;
    for (const code of f.codes(bytes)) {
      const u = f.unicode(code);
      if (u === undefined || u === '�') ok = false;
      glyphs.push(u ?? '�');
      const w0 = f.width(code) / 1000;
      const ws = !f.multiByte && code === 32 ? gs.tw : 0;
      adv += (w0 * fs + gs.tc + ws) * gs.th;
    }
    tm = mul([1, 0, 0, 1, adv, 0], tm);
    const trm1 = mul(mul([fs * gs.th, 0, 0, fs, 0, gs.rise], tm), gs.ctm);
    const [x1, y1] = apply(trm1, 0, 0);
    if (!glyphs.length) return;
    texts.push({
      op: opIndex,
      glyphs,
      ok,
      x0,
      y0,
      x1,
      y1,
      size,
      up: size ? [upv[0] / size, upv[1] / size] : [0, 1],
      font: f,
      color: gs.fill,
      invisible: gs.tr === 3 || gs.tr === 7,
    });
  };

  const addPoint = (opIndex: number, x: number, y: number) => {
    if (pathStart < 0) pathStart = opIndex;
    path.push(apply(gs.ctm, x, y));
  };

  ops.forEach((o, i) => {
    const a = o.args;
    switch (o.op) {
      case 'q':
        stack.push(gs);
        gs = { ...gs };
        break;
      case 'Q':
        gs = stack.pop() ?? gs;
        break;
      case 'cm':
        if (a.length >= 6) gs = { ...gs, ctm: mul(a.slice(0, 6).map((v) => num(v)) as Matrix, gs.ctm) };
        break;
      case 'g':
        gs = { ...gs, fill: colorFrom([num(a[0])], 'gray'), fillSpace: 'gray' };
        break;
      case 'rg':
        gs = { ...gs, fill: colorFrom(a.map((v) => num(v)), 'rgb'), fillSpace: 'rgb' };
        break;
      case 'k':
        gs = { ...gs, fill: colorFrom(a.map((v) => num(v)), 'cmyk'), fillSpace: 'cmyk' };
        break;
      case 'cs': {
        const n = isName(a[0]) ? a[0].name : '';
        const sp = /Gray/.test(n) ? 'gray' : /RGB/.test(n) ? 'rgb' : /CMYK/.test(n) ? 'cmyk' : 'other';
        gs = { ...gs, fillSpace: sp, fill: sp === 'cmyk' ? '#000000' : '#000000' };
        break;
      }
      case 'sc':
      case 'scn': {
        const nums = a.filter((v) => typeof v === 'number') as number[];
        if (nums.length === 1 || nums.length === 3 || nums.length === 4) gs = { ...gs, fill: colorFrom(nums, gs.fillSpace) };
        break;
      }
      case 'BT':
        tm = tlm = IDENTITY;
        break;
      case 'Tf':
        gs = { ...gs, font: isName(a[0]) ? getFont(a[0].name) : gs.font, fontSize: num(a[1], gs.fontSize) };
        break;
      case 'Tc':
        gs = { ...gs, tc: num(a[0]) };
        break;
      case 'Tw':
        gs = { ...gs, tw: num(a[0]) };
        break;
      case 'Tz':
        gs = { ...gs, th: num(a[0], 100) / 100 };
        break;
      case 'TL':
        gs = { ...gs, tl: num(a[0]) };
        break;
      case 'Ts':
        gs = { ...gs, rise: num(a[0]) };
        break;
      case 'Tr':
        gs = { ...gs, tr: num(a[0]) };
        break;
      case 'Td':
        td(num(a[0]), num(a[1]));
        break;
      case 'TD':
        gs = { ...gs, tl: -num(a[1]) };
        td(num(a[0]), num(a[1]));
        break;
      case 'Tm':
        if (a.length >= 6) tm = tlm = a.slice(0, 6).map((v) => num(v)) as Matrix;
        break;
      case 'T*':
        td(0, -gs.tl);
        break;
      case 'Tj':
        if (isStr(a[0])) show(i, a[0].str);
        break;
      case "'":
        td(0, -gs.tl);
        if (isStr(a[0])) show(i, a[0].str);
        break;
      case '"':
        gs = { ...gs, tw: num(a[0]), tc: num(a[1]) };
        td(0, -gs.tl);
        if (isStr(a[2])) show(i, a[2].str);
        break;
      case 'TJ': {
        const arr = Array.isArray(a[0]) ? a[0] : [];
        for (const el of arr) {
          if (isStr(el)) show(i, el.str);
          else if (typeof el === 'number') tm = mul([1, 0, 0, 1, (-el / 1000) * gs.fontSize * gs.th, 0], tm);
        }
        break;
      }
      case 'Do': {
        if (!isName(a[0])) break;
        const s = xobj(a[0].name);
        const sub = s?.dict.lookup(PDFName.of('Subtype'));
        const subtype = sub instanceof PDFName ? sub.asString() : '';
        if (subtype === '/Image') {
          objects.push({ kind: 'image', op: i, startOp: i, ctm: gs.ctm, corners: [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => apply(gs.ctm, x, y)), name: a[0].name });
        } else if (subtype === '/Form' && s) {
          const bb = s.dict.lookup(PDFName.of('BBox'));
          const mm = s.dict.lookup(PDFName.of('Matrix'));
          const box = bb instanceof PDFArray ? [0, 1, 2, 3].map((k) => (bb.lookup(k) as { asNumber?: () => number })?.asNumber?.() ?? 0) : [0, 0, 0, 0];
          const fm = mm instanceof PDFArray ? ([0, 1, 2, 3, 4, 5].map((k) => (mm.lookup(k) as { asNumber?: () => number })?.asNumber?.() ?? 0) as Matrix) : IDENTITY;
          const m = mul(fm, gs.ctm);
          const corners: [number, number][] = [
            apply(m, box[0], box[1]),
            apply(m, box[2], box[1]),
            apply(m, box[2], box[3]),
            apply(m, box[0], box[3]),
          ];
          objects.push({ kind: 'form', op: i, startOp: i, ctm: gs.ctm, corners, name: a[0].name });
        }
        break;
      }
      case 'BI':
        objects.push({ kind: 'inline', op: i, startOp: i, ctm: gs.ctm, corners: [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => apply(gs.ctm, x, y)) });
        break;
      case 'm':
      case 'l':
        addPoint(i, num(a[0]), num(a[1]));
        break;
      case 'c':
        addPoint(i, num(a[0]), num(a[1]));
        addPoint(i, num(a[2]), num(a[3]));
        addPoint(i, num(a[4]), num(a[5]));
        break;
      case 'v':
      case 'y':
        addPoint(i, num(a[0]), num(a[1]));
        addPoint(i, num(a[2]), num(a[3]));
        break;
      case 're': {
        const [x, y, w, h] = [num(a[0]), num(a[1]), num(a[2]), num(a[3])];
        addPoint(i, x, y);
        addPoint(i, x + w, y);
        addPoint(i, x + w, y + h);
        addPoint(i, x, y + h);
        break;
      }
      case 'h':
        break;
      case 'W':
      case 'W*':
        clip = true;
        break;
      case 'S':
      case 's':
      case 'f':
      case 'F':
      case 'f*':
      case 'B':
      case 'B*':
      case 'b':
      case 'b*':
        if (path.length) objects.push({ kind: 'path', op: i, startOp: pathStart, ctm: gs.ctm, corners: path, clip });
        path = [];
        pathStart = -1;
        clip = false;
        break;
      case 'n':
        path = [];
        pathStart = -1;
        clip = false;
        break;
    }
  });

  return { bytes, ops, texts, objects };
}
