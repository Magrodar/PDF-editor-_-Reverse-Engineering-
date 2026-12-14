// Turn the raw content of a page (text runs, images, shapes in PDF user space)
// into what a person sees and edits: paragraphs of text and objects, in view
// space (y down, after page rotation). Used by Edit mode and by PDF -> Word.
import bidiFactory from 'bidi-js';
import type { PageContent, TextSeg } from './pdfops/analyze';
import { type Matrix, apply, bboxOf, invert, mul } from './pdfops/lexer';
import type { PageEdits, PageRef, Rotation } from '../types';
import { totalRotation, viewSize, viewToUserMatrix } from './geometry';

const bidi = bidiFactory();

export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextLine {
  segs: TextSeg[];
  text: string; // logical order
  x0: number;
  x1: number;
  baseline: number; // view y of the baseline
  size: number;
}

export interface TextBlock {
  key: string;
  ops: number[];
  x: number;
  y: number;
  w: number;
  h: number;
  lines: TextLine[];
  text: string;
  fontSize: number;
  lineHeight: number; // baseline distance / font size
  firstBaseline: number;
  color: string;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  fontName: string;
  rtl: boolean;
  align: 'left' | 'center' | 'right';
  ok: boolean; // all glyphs decoded
  invisible: boolean;
}

export interface ViewObject {
  op: number;
  kind: 'image' | 'form' | 'inline' | 'path';
  x: number;
  y: number;
  w: number;
  h: number;
  movable: boolean;
  /** user-space corners after the current edit (for hit testing / transforms) */
  userBox: { x0: number; y0: number; x1: number; y1: number };
}

export interface PageLayout {
  blocks: TextBlock[];
  objects: ViewObject[];
  userToView: (x: number, y: number) => [number, number];
  viewToUser: Matrix; // y-down view -> user
  rotation: Rotation;
}

const RTL_CH = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const PRESENTATION = /[ﭐ-﷿ﹰ-﻿]/g;

/** Convert glyphs drawn left-to-right into logical text (handles Arabic). */
export function visualToLogical(glyphs: string[]): string {
  const text = glyphs.join('');
  if (!RTL_CH.test(text)) return text;
  // one probe character per glyph, so multi-character glyphs (ligatures) move as a unit
  const probe = glyphs.map((g) => {
    const c = g.charAt(0);
    return c >= '\ud800' && c <= '\udfff' ? '�' : c || ' ';
  });
  const probeStr = probe.join('');
  let rtl = 0,
    ltr = 0;
  for (const c of probeStr) {
    if (RTL_CH.test(c)) rtl++;
    else if (/[A-Za-zÀ-ɏ]/.test(c)) ltr++;
  }
  const levels = bidi.getEmbeddingLevels(probeStr, rtl >= ltr ? 'rtl' : 'ltr');
  const out = glyphs.slice();
  for (const [s, e] of bidi.getReorderSegments(probeStr, levels)) {
    const part = out.slice(s, e + 1).reverse();
    out.splice(s, part.length, ...part);
  }
  // reversed RTL glyph strings that hold several characters (e.g. ligature "لا")
  // are already in logical order inside; mirrored brackets were drawn mirrored.
  const mirrored = new Map<string, string>([
    ['(', ')'],
    [')', '('],
    ['[', ']'],
    [']', '['],
    ['{', '}'],
    ['}', '{'],
    ['<', '>'],
    ['>', '<'],
    ['«', '»'],
    ['»', '«'],
  ]);
  const lv = levels.levels;
  // map output positions back to levels: positions of reversed segments keep odd levels
  const resultLevels: number[] = [];
  const idx = glyphs.map((_, k) => k);
  for (const [s, e] of bidi.getReorderSegments(probeStr, levels)) {
    const part = idx.slice(s, e + 1).reverse();
    idx.splice(s, part.length, ...part);
  }
  idx.forEach((k) => resultLevels.push(lv[k]));
  const logical = out.map((g, k) => (resultLevels[k] % 2 === 1 && mirrored.has(g) ? mirrored.get(g)! : g)).join('');
  // presentation forms (ﻻ ﺑ ...) -> base letters so the text can be edited and re-shaped
  return logical.replace(PRESENTATION, (c) => c.normalize('NFKC'));
}

export function userToViewMatrix(rotation: Rotation, crop: Crop): Matrix {
  const vu = viewToUserMatrix(rotation, crop.x, crop.y, crop.w, crop.h) as Matrix; // y-up view -> user
  const viewH = rotation === 90 || rotation === 270 ? crop.w : crop.h;
  const flip: Matrix = [1, 0, 0, -1, 0, viewH]; // y-down <-> y-up
  const toUser = mul(flip, vu); // y-down view -> user
  return invert(toUser)!;
}

export function viewToUserDown(rotation: Rotation, crop: Crop): Matrix {
  const vu = viewToUserMatrix(rotation, crop.x, crop.y, crop.w, crop.h) as Matrix;
  const viewH = rotation === 90 || rotation === 270 ? crop.w : crop.h;
  return mul([1, 0, 0, -1, 0, viewH], vu);
}

interface VSeg {
  seg: TextSeg;
  x0: number;
  x1: number;
  base: number;
  size: number;
}

export function buildLayout(pc: PageContent, crop: Crop, page: PageRef, edits?: PageEdits, includeInvisible = false): PageLayout {
  const rotation = totalRotation(page);
  const u2v = userToViewMatrix(rotation, crop);
  const v2u = invert(u2v)!;
  const toView = (x: number, y: number) => apply(u2v, x, y);
  const removed = new Set(edits?.removed ?? []);

  // ---- text ----
  const vsegs: VSeg[] = [];
  for (const s of pc.texts) {
    if (removed.has(s.op)) continue;
    if (s.invisible && !includeInvisible) continue;
    if (!s.glyphs.join('').trim()) continue;
    const [ax, ay] = toView(s.x0, s.y0);
    const [bx, by] = toView(s.x1, s.y1);
    // "up" direction in view space (y down): must point straight up for editable text
    const ux = u2v[0] * s.up[0] + u2v[2] * s.up[1];
    const uy = u2v[1] * s.up[0] + u2v[3] * s.up[1];
    if (Math.abs(ux) > 0.08 || uy > -0.9) continue; // rotated / vertical / mirrored text
    if (Math.abs(by - ay) > s.size * 0.2) continue;
    if (s.size < 1) continue;
    vsegs.push({ seg: s, x0: Math.min(ax, bx), x1: Math.max(ax, bx), base: ay, size: s.size });
  }
  vsegs.sort((a, b) => a.base - b.base || a.x0 - b.x0);

  type L = { segs: VSeg[]; x0: number; x1: number; base: number; size: number };
  const lines: L[] = [];
  // Accents / Arabic diacritics (tanween, shadda…) are sometimes drawn as their
  // own little runs, slightly above the line: attach them to their line later.
  const isMarks = (v: VSeg) => /^[\p{M}\s]+$/u.test(v.seg.glyphs.join(''));
  const marks = vsegs.filter(isMarks);
  for (const v of vsegs) {
    if (isMarks(v)) continue;
    let target: L | undefined;
    for (let k = lines.length - 1; k >= 0 && k >= lines.length - 12; k--) {
      const l = lines[k];
      if (Math.abs(l.base - v.base) > 0.35 * Math.min(l.size, v.size)) continue;
      const ratio = Math.max(l.size, v.size) / Math.min(l.size, v.size);
      if (ratio > 1.6) continue;
      const gap = Math.max(v.x0 - l.x1, l.x0 - v.x1);
      if (gap > 1.3 * Math.max(l.size, v.size)) continue;
      target = l;
      break;
    }
    if (target) {
      target.segs.push(v);
      target.x0 = Math.min(target.x0, v.x0);
      target.x1 = Math.max(target.x1, v.x1);
      target.size = Math.max(target.size, v.size);
    } else lines.push({ segs: [v], x0: v.x0, x1: v.x1, base: v.base, size: v.size });
  }

  for (const m of marks) {
    const cx = (m.x0 + m.x1) / 2;
    const l = lines.find((l) => cx >= l.x0 - 1 && cx <= l.x1 + 1 && Math.abs(l.base - m.base) < l.size * 0.9);
    if (l) l.segs.push(m);
  }

  const toLine = (l: L): TextLine => {
    const segs = l.segs.slice().sort((a, b) => a.x0 - b.x0);
    const glyphs: string[] = [];
    let prevEnd = -Infinity;
    for (const v of segs) {
      if (glyphs.length && v.x0 - prevEnd > 0.18 * v.size) {
        const last = glyphs[glyphs.length - 1];
        if (!/\s$/.test(last) && !/^\s/.test(v.seg.glyphs[0] ?? '')) glyphs.push(' ');
      }
      glyphs.push(...v.seg.glyphs);
      prevEnd = Math.max(prevEnd, v.x1);
    }
    return { segs: segs.map((v) => v.seg), text: visualToLogical(glyphs).replace(/\s+/g, ' ').trim(), x0: l.x0, x1: l.x1, baseline: l.base, size: l.size };
  };

  // ---- paragraphs ----
  const tls = lines.map(toLine).filter((l) => l.text);
  tls.sort((a, b) => a.baseline - b.baseline || a.x0 - b.x0);
  type P = { lines: TextLine[]; x0: number; x1: number; lead: number };
  const paras: P[] = [];
  const styleOf = (l: TextLine) => {
    const s = l.segs[0];
    return { bold: s.font.bold, color: s.color };
  };
  for (const l of tls) {
    let target: P | undefined;
    for (let k = paras.length - 1; k >= 0 && k >= paras.length - 8; k--) {
      const p = paras[k];
      const last = p.lines[p.lines.length - 1];
      const ratio = Math.max(last.size, l.size) / Math.min(last.size, l.size);
      if (ratio > 1.25) continue;
      const dy = l.baseline - last.baseline;
      if (dy < 0.8 * l.size || dy > 2.1 * l.size) continue;
      if (p.lead && Math.abs(dy - p.lead) > 0.35 * l.size) continue;
      if (Math.max(p.x0, l.x0) >= Math.min(p.x1, l.x1)) continue; // no horizontal overlap
      const tol = 1.5 * l.size;
      const aligned =
        Math.abs(p.x0 - l.x0) < tol || Math.abs(p.x1 - l.x1) < tol || Math.abs((p.x0 + p.x1) / 2 - (l.x0 + l.x1) / 2) < tol;
      if (!aligned) continue;
      const a = styleOf(last);
      const b = styleOf(l);
      if (a.bold !== b.bold || a.color !== b.color) continue;
      target = p;
      break;
    }
    if (target) {
      const last = target.lines[target.lines.length - 1];
      if (!target.lead) target.lead = l.baseline - last.baseline;
      target.lines.push(l);
      target.x0 = Math.min(target.x0, l.x0);
      target.x1 = Math.max(target.x1, l.x1);
    } else paras.push({ lines: [l], x0: l.x0, x1: l.x1, lead: 0 });
  }

  const blocks: TextBlock[] = paras.map((p, idx) => {
    const first = p.lines[0];
    const all = p.lines.flatMap((l) => l.segs);
    const sizeCount = new Map<number, number>();
    all.forEach((s) => sizeCount.set(Math.round(s.size * 10) / 10, (sizeCount.get(Math.round(s.size * 10) / 10) ?? 0) + s.glyphs.length));
    const fontSize = [...sizeCount.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const w = p.x1 - p.x0;
    const text = p.lines
      .map((l, i) => {
        if (i === 0) return l.text;
        const prev = p.lines[i - 1];
        const wrapped = prev.x1 - prev.x0 >= 0.72 * w;
        return (wrapped ? ' ' : '\n') + l.text;
      })
      .join('');
    const rtl = RTL_CH.test(text) && (text.match(new RegExp(RTL_CH.source, 'g'))?.length ?? 0) >= (text.match(/[A-Za-z]/g)?.length ?? 0);
    let align: TextBlock['align'] = rtl ? 'right' : 'left';
    if (p.lines.length > 1) {
      const lefts = p.lines.map((l) => l.x0);
      const rights = p.lines.map((l) => l.x1);
      const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
      const centers = p.lines.map((l) => (l.x0 + l.x1) / 2);
      if (spread(centers) < fontSize * 0.6 && spread(lefts) > fontSize && spread(rights) > fontSize) align = 'center';
      else if (spread(rights) < fontSize * 0.5 && spread(lefts) > fontSize) align = 'right';
      else if (spread(lefts) < fontSize * 0.5 && spread(rights) > fontSize) align = 'left';
    }
    const lead = p.lines.length > 1 ? (p.lines[p.lines.length - 1].baseline - first.baseline) / (p.lines.length - 1) / fontSize : 1.25;
    const top = first.baseline - first.size * 0.95;
    const bottom = p.lines[p.lines.length - 1].baseline + p.lines[p.lines.length - 1].size * 0.3;
    const f = all[0].font;
    return {
      key: `b${idx}:${all[0].op}`,
      ops: [...new Set(all.map((s) => s.op))],
      x: p.x0,
      y: top,
      w,
      h: bottom - top,
      lines: p.lines,
      text,
      fontSize,
      lineHeight: Math.min(3, Math.max(1, lead)),
      firstBaseline: first.baseline,
      color: all[0].color,
      bold: f.bold,
      italic: f.italic,
      serif: f.serif,
      fontName: f.name,
      rtl,
      align,
      ok: all.every((s) => s.ok),
      invisible: all.every((s) => s.invisible),
    };
  });

  // ---- objects ----
  const objects: ViewObject[] = [];
  for (const o of pc.objects) {
    const e = edits?.objects[o.op];
    if (e?.deleted) continue;
    let corners = o.corners;
    if (e?.replace) corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => apply(e.replace!.base as Matrix, x, y));
    if (e?.transform) corners = corners.map(([x, y]) => apply(e.transform as Matrix, x, y));
    const ub = bboxOf(corners);
    const vb = bboxOf([toView(ub.x0, ub.y0), toView(ub.x1, ub.y0), toView(ub.x1, ub.y1), toView(ub.x0, ub.y1)]);
    if (!isFinite(vb.x0)) continue;
    objects.push({
      op: o.op,
      kind: o.kind,
      x: vb.x0,
      y: vb.y0,
      w: vb.x1 - vb.x0,
      h: vb.y1 - vb.y0,
      movable: !o.clip,
      userBox: ub,
    });
  }

  return { blocks, objects, userToView: toView, viewToUser: v2u, rotation };
}

/** User-space transform that maps the object's current box onto a new view box. */
export function transformForBox(
  layout: PageLayout,
  obj: ViewObject,
  next: { x: number; y: number; w: number; h: number },
  current: Matrix | undefined,
): Matrix {
  // view box -> user box (rotations are multiples of 90°, so boxes stay boxes)
  const toUser = (x: number, y: number) => apply(layout.viewToUser, x, y);
  const a = bboxOf([toUser(obj.x, obj.y), toUser(obj.x + obj.w, obj.y + obj.h)]);
  const b = bboxOf([toUser(next.x, next.y), toUser(next.x + next.w, next.y + next.h)]);
  // a line has no height (or width): keep that dimension, only move it
  const sx = a.x1 - a.x0 < 0.5 ? 1 : (b.x1 - b.x0) / (a.x1 - a.x0);
  const sy = a.y1 - a.y0 < 0.5 ? 1 : (b.y1 - b.y0) / (a.y1 - a.y0);
  const S: Matrix = [sx, 0, 0, sy, b.x0 - a.x0 * sx, b.y0 - a.y0 * sy];
  return current ? mul(current, S) : S;
}

export { viewSize };
