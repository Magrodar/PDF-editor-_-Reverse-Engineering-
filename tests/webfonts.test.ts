import { readFileSync } from 'node:fs';
import fontkit from '@pdf-lib/fontkit';
import { describe, expect, it } from 'vitest';
import { singleFont } from '../src/lib/webfiles';

/** Pack fonts into one TrueType collection, the way Windows ships some fonts. */
function collection(fonts: Uint8Array[]) {
  const head = 12 + 4 * fonts.length;
  const starts: number[] = [];
  let size = head;
  for (const f of fonts) {
    starts.push(size);
    size += (f.length + 3) & ~3;
  }
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x74746366);
  v.setUint32(4, 0x00010000);
  v.setUint32(8, fonts.length);
  fonts.forEach((f, k) => {
    out.set(f, starts[k]);
    v.setUint32(12 + 4 * k, starts[k]);
    const n = v.getUint16(starts[k] + 4);
    for (let i = 0; i < n; i++) {
      const p = starts[k] + 12 + 16 * i + 8;
      v.setUint32(p, v.getUint32(p) + starts[k]);
    }
  });
  return out;
}

const load = (n: string) => new Uint8Array(readFileSync(new URL(`../src/assets/fonts/${n}.ttf`, import.meta.url)));
type F = { postscriptName: string; layout(s: string): { glyphs: { id: number }[] } };
const open = (b: Uint8Array) => fontkit.create(b as never) as unknown as F;

describe('installed fonts in the web app', () => {
  it('returns single fonts unchanged and takes the right face out of a collection', () => {
    const cairo = load('Cairo_400Regular');
    const amiri = load('Amiri_700Bold');
    expect(singleFont(cairo, 'x')).toBe(cairo);
    const want = open(amiri);
    const got = open(singleFont(collection([cairo, amiri]), want.postscriptName));
    expect(got.postscriptName).toBe(want.postscriptName);
    const ids = (f: F) => f.layout('مرحبا').glyphs.map((g) => g.id);
    expect(ids(got)).toEqual(ids(want));
  });
});
