import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { analyzeContent } from '../src/lib/pdfops/analyze';
import { parseContent } from '../src/lib/pdfops/lexer';
import { buildLayout } from '../src/lib/layout';
import { exportPdf } from '../src/lib/exporter';
import type { PageRef } from '../src/types';
import { fonts } from './helpers';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

async function sample() {
  const d = await PDFDocument.create();
  d.registerFontkit(fontkit);
  const page = d.addPage([400, 300]);
  const helv = await d.embedFont(StandardFonts.Helvetica);
  const cairo = await d.embedFont(readFileSync('src/assets/fonts/Cairo_400Regular.ttf'), { subset: true });
  page.drawText('Hello World', { x: 40, y: 250, size: 14, font: helv, color: rgb(0.8, 0, 0) });
  page.drawText('second line here', { x: 40, y: 233, size: 14, font: helv, color: rgb(0.8, 0, 0) });
  // pdf-lib draws Arabic glyphs left-to-right (visual order), like most PDF producers
  page.drawText('مرحبا بكم', { x: 200, y: 180, size: 16, font: cairo });
  const img = await d.embedPng(Buffer.from(PNG, 'base64'));
  page.drawImage(img, { x: 50, y: 50, width: 80, height: 60 });
  page.drawRectangle({ x: 250, y: 40, width: 100, height: 50, color: rgb(0, 0, 1) });
  return d.save();
}

const ref = (): PageRef => ({ id: 'p', docId: 'd', srcIndex: 0, baseRotation: 0, userRotation: 0, width: 400, height: 300 });

describe('content stream lexer', () => {
  it('parses operators, strings, arrays and inline images', () => {
    const src = 'q 1 0 0 1 5 5 cm BT /F1 12 Tf (a\\(b\\)) Tj [(x) -250 <0041>] TJ ET BI /W 1 /H 1 /BPC 8 /CS /G ID \x00 EI Q';
    const ops = parseContent(new TextEncoder().encode(src));
    expect(ops.map((o) => o.op)).toEqual(['q', 'cm', 'BT', 'Tf', 'Tj', 'TJ', 'ET', 'BI', 'Q']);
    expect(new TextDecoder().decode((ops[4].args[0] as { str: Uint8Array }).str)).toBe('a(b)');
  });
});

describe('edit mode: reading the page', () => {
  it('finds paragraphs (with Arabic in logical order), images and shapes', async () => {
    const bytes = await sample();
    const doc = await PDFDocument.load(bytes);
    const pc = analyzeContent(doc.getPage(0));
    const layout = buildLayout(pc, { x: 0, y: 0, w: 400, h: 300 }, ref());
    const texts = layout.blocks.map((b) => b.text);
    expect(texts).toContain('Hello World\nsecond line here'); // short first line = real line break
    expect(texts).toContain('مرحبا بكم');
    const hello = layout.blocks.find((b) => b.text.startsWith('Hello'))!;
    expect(hello.fontSize).toBeCloseTo(14, 0);
    expect(hello.color).toBe('#cc0000');
    expect(hello.x).toBeCloseTo(40, 0);
    expect(layout.blocks.find((b) => b.text === 'مرحبا بكم')!.rtl).toBe(true);
    const kinds = layout.objects.map((o) => o.kind).sort();
    expect(kinds).toEqual(['image', 'path']);
    const img = layout.objects.find((o) => o.kind === 'image')!;
    expect([img.x, img.y, img.w, img.h].map(Math.round)).toEqual([50, 190, 80, 60]);
  });
});

describe('edit mode: writing the page', () => {
  it('really removes text, deletes an image and moves a shape', async () => {
    const bytes = await sample();
    const doc = await PDFDocument.load(bytes);
    const pc = analyzeContent(doc.getPage(0));
    const layout = buildLayout(pc, { x: 0, y: 0, w: 400, h: 300 }, ref());
    const hello = layout.blocks.find((b) => b.text.startsWith('Hello'))!;
    const img = layout.objects.find((o) => o.kind === 'image')!;
    const rect = layout.objects.find((o) => o.kind === 'path')!;
    const out = await exportPdf({
      docs: { d: { id: 'd', name: 'x.pdf', bytes } },
      state: {
        pages: [ref()],
        overlays: { p: [{ id: 't', type: 'text', x: 40, y: 40, w: 300, text: 'Edited text', fontSize: 14, color: '#000000', font: 'cairo', bold: false, align: 'left' }] },
        formValues: {},
        edits: { p: { removed: hello.ops, objects: { [img.op]: { deleted: true }, [rect.op]: { transform: [1, 0, 0, 1, -200, 100] } } } },
      },
      fonts,
      formFields: {},
    });
    writeFileSync('/tmp/nour-edit-test.pdf', out);
    const after = await PDFDocument.load(out);
    const pc2 = analyzeContent(after.getPage(0));
    const l2 = buildLayout(pc2, { x: 0, y: 0, w: 400, h: 300 }, ref());
    const t2 = l2.blocks.map((b) => b.text);
    expect(t2.some((t) => t.includes('Hello'))).toBe(false);
    expect(t2).toContain('مرحبا بكم');
    expect(t2).toContain('Edited text');
    expect(l2.objects.filter((o) => o.kind === 'image')).toHaveLength(0);
    const moved = l2.objects.find((o) => o.kind === 'path')!;
    expect(Math.round(moved.x)).toBe(Math.round(rect.x - 200));
    expect(Math.round(moved.y)).toBe(Math.round(rect.y - 100));
  });
});
