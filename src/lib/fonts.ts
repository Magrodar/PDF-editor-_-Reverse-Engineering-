// Fonts the editor can write with: two bundled Arabic+Latin families (always
// available, embeddable) plus every TrueType/OpenType font installed on the
// computer, so edited text can match the original document.
import fontkit from '@pdf-lib/fontkit';
import cairoUrl from '../assets/fonts/Cairo_400Regular.ttf?url';
import cairoBoldUrl from '../assets/fonts/Cairo_700Bold.ttf?url';
import amiriUrl from '../assets/fonts/Amiri_400Regular.ttf?url';
import amiriBoldUrl from '../assets/fonts/Amiri_700Bold.ttf?url';
import { platform, type SystemFont } from '../platform';
import { listFonts } from './webfiles';
import type { FontFamily } from '../types';

export interface FontProvider {
  /** Bytes of the font file to use for this family/weight, with a stable cache key. */
  get(family: FontFamily, bold: boolean): Promise<{ key: string; bytes: Uint8Array }>;
}

const BUNDLED: Record<string, { regular: string; bold: string; label: string; css: string }> = {
  cairo: { regular: cairoUrl, bold: cairoBoldUrl, label: 'Cairo (sans)', css: "'Cairo', sans-serif" },
  amiri: { regular: amiriUrl, bold: amiriBoldUrl, label: 'Amiri (serif)', css: "'Amiri', serif" },
};

const bytesCache = new Map<string, Promise<Uint8Array>>();
function cached(key: string, load: () => Promise<Uint8Array>) {
  let p = bytesCache.get(key);
  if (!p) {
    p = load();
    bytesCache.set(key, p);
    p.catch(() => bytesCache.delete(key));
  }
  return p;
}

let sysPromise: Promise<SystemFont[]> | null = null;
let sysList: SystemFont[] = [];
export function loadSystemFonts(): Promise<SystemFont[]> {
  if (!sysPromise) {
    sysPromise = platform
      .listSystemFonts()
      .then((l) => (sysList = l))
      .catch(() => (sysList = []));
  }
  return sysPromise;
}
/** Web app only: ask the browser for permission to use the installed fonts (needs a click). */
export async function requestSystemFonts(): Promise<number> {
  const l = await listFonts(true);
  sysPromise = Promise.resolve(l);
  sysList = l;
  return l.length;
}
export const systemFontsNow = () => sysList;

export function systemFamilies(): string[] {
  return [...new Set(sysList.map((f) => f.family))].sort((a, b) => a.localeCompare(b));
}

function pickFile(family: string, bold: boolean): SystemFont | undefined {
  const files = sysList.filter((f) => f.family === family);
  return (
    files.find((f) => f.bold === bold && !f.italic) ??
    files.find((f) => !f.italic) ??
    files[0]
  );
}

export const fontProvider: FontProvider = {
  async get(family, bold) {
    const b = BUNDLED[family];
    if (b) {
      const url = bold ? b.bold : b.regular;
      const key = `${family}${bold ? '-bold' : ''}`;
      return { key, bytes: await cached(key, async () => new Uint8Array(await (await fetch(url)).arrayBuffer())) };
    }
    if (family.startsWith('sys:')) {
      await loadSystemFonts();
      const f = pickFile(family.slice(4), bold);
      if (f) return { key: f.path, bytes: await cached(f.path, () => platform.readFont(f.path)) };
    }
    return fontProvider.get('cairo', bold);
  },
};

export function fontLabel(family: FontFamily): string {
  if (BUNDLED[family]) return BUNDLED[family].label;
  return family.startsWith('sys:') ? family.slice(4) : family;
}

const registered = new Map<string, Promise<void>>();
const cssName = (family: string) => `NourSys ${family.replace(/[^\w\s-]/g, '')}`;

/** CSS font-family for showing text in the editor (loads installed fonts on demand). */
export function cssFamily(family: FontFamily): string {
  if (BUNDLED[family]) return BUNDLED[family].css;
  if (family.startsWith('sys:')) {
    const fam = family.slice(4);
    if (!registered.has(fam)) {
      const p = (async () => {
        await loadSystemFonts();
        for (const bold of [false, true]) {
          const f = pickFile(fam, bold);
          if (!f || (bold && !f.bold)) continue;
          const bytes = await cached(f.path, () => platform.readFont(f.path));
          const face = new FontFace(cssName(fam), bytes.slice().buffer as ArrayBuffer, { weight: bold ? '700' : '400' });
          await face.load();
          document.fonts.add(face);
        }
      })().catch(() => {});
      registered.set(fam, p);
    }
    return `'${cssName(fam)}', 'Cairo', sans-serif`;
  }
  return BUNDLED.cairo.css;
}

const metricsCache = new Map<string, { ascent: number; descent: number }>();
export async function fontMetrics(family: FontFamily, bold: boolean) {
  const { key, bytes } = await fontProvider.get(family, bold);
  let m = metricsCache.get(key);
  if (!m) {
    const f = fontkit.create(bytes as unknown as Parameters<typeof fontkit.create>[0]);
    m = { ascent: f.ascent / f.unitsPerEm, descent: Math.abs(f.descent) / f.unitsPerEm };
    metricsCache.set(key, m);
  }
  return m;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/^[a-z]{6}\+/, '')
    .replace(/[,_-](bold|italic|oblique|regular|semibold|light|medium|black).*$/, '')
    .replace(/(psmt|mt|ps)$/, '')
    .replace(/[^a-z0-9]/g, '');

/** Best font to continue writing text that was set in `pdfFontName`. */
export function matchFont(pdfFontName: string, serif: boolean, needsArabic: boolean): FontFamily {
  const want = norm(pdfFontName);
  if (want && sysList.length) {
    const fams = systemFamilies();
    const exact = fams.find((f) => norm(f) === want);
    const loose = exact ?? fams.find((f) => norm(f).length > 3 && (want.startsWith(norm(f)) || norm(f).startsWith(want)));
    if (loose) return `sys:${loose}`;
  }
  void needsArabic;
  return serif ? 'amiri' : 'cairo';
}
