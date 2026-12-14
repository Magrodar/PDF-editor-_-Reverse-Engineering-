// What we need to know about a PDF font to *read* text drawn with it:
//  - how many bytes each character code uses,
//  - which Unicode text each code stands for (ToUnicode CMap / Encoding),
//  - how wide each glyph is (to know where the text ends on the page).
import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';
import { Encodings, Font, FontNames } from '@pdf-lib/standard-fonts';

export interface FontReader {
  name: string; // BaseFont without the subset prefix
  bold: boolean;
  italic: boolean;
  serif: boolean;
  multiByte: boolean;
  /** Split a shown string into character codes. */
  codes(bytes: Uint8Array): number[];
  unicode(code: number): string | undefined;
  /** Glyph advance in text space units (1/1000 of the font size, already scaled). */
  width(code: number): number;
}

export function streamBytes(s: unknown): Uint8Array | null {
  try {
    if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
    if (s instanceof PDFStream) return (s as unknown as { getUnencodedContents(): Uint8Array }).getUnencodedContents();
  } catch {
    /* unsupported filter */
  }
  return null;
}

const nameOf = (o: unknown): string | undefined => (o instanceof PDFName ? o.asString().slice(1) : undefined);
const numOf = (o: unknown, d = 0): number => (o instanceof PDFNumber ? o.asNumber() : d);

// ---------- ToUnicode CMap ----------
interface CMap {
  map: Map<number, string>;
  ranges: { lo: number; hi: number; bytes: number }[];
}

function hexToNum(h: string) {
  return parseInt(h || '0', 16);
}
function hexToUtf16(h: string): string {
  let s = '';
  for (let i = 0; i < h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4).padEnd(4, '0'), 16));
  return s;
}

export function parseCMap(text: string): CMap {
  const map = new Map<number, string>();
  const ranges: CMap['ranges'] = [];
  const sections = (kw: string) => {
    const out: string[] = [];
    const re = new RegExp(`begin${kw}([\\s\\S]*?)end${kw}`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) out.push(m[1]);
    return out;
  };
  for (const sec of sections('codespacerange')) {
    const hex = [...sec.matchAll(/<([0-9a-fA-F]*)>/g)].map((m) => m[1]);
    for (let k = 0; k + 1 < hex.length; k += 2) ranges.push({ lo: hexToNum(hex[k]), hi: hexToNum(hex[k + 1]), bytes: Math.max(1, hex[k].length / 2) });
  }
  for (const sec of sections('bfchar')) {
    const hex = [...sec.matchAll(/<([0-9a-fA-F]*)>/g)].map((m) => m[1]);
    for (let k = 0; k + 1 < hex.length; k += 2) map.set(hexToNum(hex[k]), hexToUtf16(hex[k + 1]));
  }
  for (const sec of sections('bfrange')) {
    const re = /<([0-9a-fA-F]*)>\s*<([0-9a-fA-F]*)>\s*(?:<([0-9a-fA-F]*)>|\[([^\]]*)\])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sec))) {
      const lo = hexToNum(m[1]);
      const hi = Math.min(hexToNum(m[2]), lo + 65535);
      if (m[3] !== undefined) {
        const base = hexToUtf16(m[3]);
        const last = base.charCodeAt(base.length - 1);
        for (let c = lo; c <= hi; c++) map.set(c, base.slice(0, -1) + String.fromCharCode(last + (c - lo)));
      } else {
        const list = [...m[4].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]);
        list.forEach((h, k) => lo + k <= hi && map.set(lo + k, hexToUtf16(h)));
      }
    }
  }
  return { map, ranges };
}

// ---------- simple-font encodings ----------
const WIN_ANSI_HIGH: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

const GLYPH_NAMES: Record<string, string> = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'",
  quoteright: '’', quoteleft: '‘', parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-',
  minus: '−', period: '.', slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6',
  seven: '7', eight: '8', nine: '9', colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?',
  at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`',
  braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', bullet: '•', endash: '–', emdash: '—', ellipsis: '…',
  quotedblleft: '“', quotedblright: '”', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', degree: '°',
  copyright: '©', registered: '®', trademark: '™', section: '§', paragraph: '¶', periodcentered: '·', dagger: '†',
  daggerdbl: '‡', guillemotleft: '«', guillemotright: '»', multiply: '×', divide: '÷', Euro: '€', nbspace: ' ',
};

function glyphNameToUnicode(name: string): string | undefined {
  if (GLYPH_NAMES[name]) return GLYPH_NAMES[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  let m = /^uni([0-9A-Fa-f]{4,})$/.exec(name);
  if (m) return m[1].match(/.{4}/g)!.map((h) => String.fromCharCode(parseInt(h, 16))).join('');
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) return String.fromCodePoint(parseInt(m[1], 16));
  m = /^([A-Za-z]+)\.\w+$/.exec(name); // e.g. a.sc
  if (m) return glyphNameToUnicode(m[1]);
  return undefined;
}

function simpleEncoding(fontDict: PDFDict): (code: number) => string | undefined {
  const enc = fontDict.lookup(PDFName.of('Encoding'));
  const diffs = new Map<number, string>();
  let base = 'WinAnsiEncoding';
  if (enc instanceof PDFName) base = nameOf(enc)!;
  else if (enc instanceof PDFDict) {
    base = nameOf(enc.lookup(PDFName.of('BaseEncoding'))) ?? base;
    const d = enc.lookup(PDFName.of('Differences'));
    if (d instanceof PDFArray) {
      let code = 0;
      for (let k = 0; k < d.size(); k++) {
        const it = d.lookup(k);
        if (it instanceof PDFNumber) code = it.asNumber();
        else if (it instanceof PDFName) diffs.set(code++, nameOf(it)!);
      }
    }
  }
  return (code) => {
    const g = diffs.get(code);
    if (g) return glyphNameToUnicode(g);
    if (code < 32) return undefined;
    if (code < 127) return String.fromCharCode(code);
    if (base === 'WinAnsiEncoding' || base === 'StandardEncoding') {
      if (WIN_ANSI_HIGH[code]) return String.fromCharCode(WIN_ANSI_HIGH[code]);
      if (code >= 0xa0) return String.fromCharCode(code);
    }
    if (code >= 0xa0) return String.fromCharCode(code);
    return undefined;
  };
}

const STD14: Record<string, string> = {
  Helvetica: FontNames.Helvetica,
  'Helvetica-Bold': FontNames.HelveticaBold,
  'Helvetica-Oblique': FontNames.HelveticaOblique,
  'Helvetica-BoldOblique': FontNames.HelveticaBoldOblique,
  'Times-Roman': FontNames.TimesRoman,
  'Times-Bold': FontNames.TimesRomanBold,
  'Times-Italic': FontNames.TimesRomanItalic,
  'Times-BoldItalic': FontNames.TimesRomanBoldItalic,
  Courier: FontNames.Courier,
  'Courier-Bold': FontNames.CourierBold,
  'Courier-Oblique': FontNames.CourierOblique,
  'Courier-BoldOblique': FontNames.CourierBoldOblique,
  Arial: FontNames.Helvetica,
  'Arial,Bold': FontNames.HelveticaBold,
  ArialMT: FontNames.Helvetica,
  TimesNewRoman: FontNames.TimesRoman,
  TimesNewRomanPSMT: FontNames.TimesRoman,
};

export function fontReader(fontDict: PDFDict | undefined): FontReader {
  if (!fontDict) return fallbackReader();
  const subtype = nameOf(fontDict.lookup(PDFName.of('Subtype'))) ?? 'Type1';
  const rawName = nameOf(fontDict.lookup(PDFName.of('BaseFont'))) ?? 'Unknown';
  const name = rawName.replace(/^[A-Z]{6}\+/, '');
  const type0 = subtype === 'Type0';
  const descendant = type0 ? (fontDict.lookup(PDFName.of('DescendantFonts')) as PDFArray | undefined)?.lookup(0) : undefined;
  const cid = descendant instanceof PDFDict ? descendant : undefined;
  const descriptor = (cid ?? fontDict).lookup(PDFName.of('FontDescriptor'));
  const flags = descriptor instanceof PDFDict ? numOf(descriptor.lookup(PDFName.of('Flags'))) : 0;
  const fontWeight = descriptor instanceof PDFDict ? numOf(descriptor.lookup(PDFName.of('FontWeight'))) : 0;
  const lname = name.toLowerCase();
  const bold = /bold|black|heavy|semibold|demi/.test(lname) || fontWeight >= 600 || !!(flags & (1 << 18));
  const italic = /italic|oblique/.test(lname) || !!(flags & (1 << 6));
  const serif = (/times|serif|georgia|garamond|cambria|book|naskh|amiri|traditional|minion|palatino|simplified arabic|mudir|lotus|badr/.test(lname) && !/sans/.test(lname)) || (!!(flags & 2) && !/sans|arial|helvetica|calibri|tahoma|verdana|segoe/.test(lname));

  // Unicode mapping
  let cmap: CMap | null = null;
  const tu = fontDict.lookup(PDFName.of('ToUnicode'));
  const tuBytes = tu ? streamBytes(tu) : null;
  if (tuBytes) cmap = parseCMap(String.fromCharCode(...(tuBytes.length > 200000 ? tuBytes.subarray(0, 200000) : tuBytes)));
  const enc = type0 ? null : simpleEncoding(fontDict);

  // Byte length per code
  const encName = nameOf(fontDict.lookup(PDFName.of('Encoding'))) ?? '';
  const twoByte = type0 && (/Identity|UCS2|UTF16/.test(encName) || !cmap?.ranges.length);
  const codes = (bytes: Uint8Array): number[] => {
    const out: number[] = [];
    if (!type0) {
      for (const v of bytes) out.push(v);
      return out;
    }
    if (twoByte || !cmap?.ranges.length) {
      for (let k = 0; k + 1 < bytes.length; k += 2) out.push((bytes[k] << 8) | bytes[k + 1]);
      return out;
    }
    for (let k = 0; k < bytes.length; ) {
      let code = 0;
      let used = 0;
      for (let len = 1; len <= 4 && k + len <= bytes.length; len++) {
        code = (code << 8) | bytes[k + len - 1];
        if (cmap.ranges.some((r) => r.bytes === len && code >= r.lo && code <= r.hi)) {
          used = len;
          break;
        }
      }
      if (!used) {
        used = 1;
        code = bytes[k];
      }
      out.push(code);
      k += used;
    }
    return out;
  };

  // Widths
  let width: (code: number) => number;
  if (cid) {
    const dw = numOf(cid.lookup(PDFName.of('DW')), 1000);
    const w = new Map<number, number>();
    const arr = cid.lookup(PDFName.of('W'));
    if (arr instanceof PDFArray) {
      for (let k = 0; k < arr.size(); ) {
        const first = numOf(arr.lookup(k));
        const next = arr.lookup(k + 1);
        if (next instanceof PDFArray) {
          for (let j = 0; j < next.size(); j++) w.set(first + j, numOf(next.lookup(j)));
          k += 2;
        } else {
          const last = numOf(next);
          const v = numOf(arr.lookup(k + 2));
          for (let c = first; c <= last && c - first < 65536; c++) w.set(c, v);
          k += 3;
        }
      }
    }
    width = (c) => w.get(c) ?? dw;
  } else {
    const first = numOf(fontDict.lookup(PDFName.of('FirstChar')));
    const widths = fontDict.lookup(PDFName.of('Widths'));
    const missing = descriptor instanceof PDFDict ? numOf(descriptor.lookup(PDFName.of('MissingWidth'))) : 0;
    let fm = 1;
    if (subtype === 'Type3') {
      const m = fontDict.lookup(PDFName.of('FontMatrix'));
      if (m instanceof PDFArray) fm = numOf(m.lookup(0), 0.001) * 1000;
    }
    if (widths instanceof PDFArray) {
      width = (c) => {
        const k = c - first;
        return (k >= 0 && k < widths.size() ? numOf(widths.lookup(k), missing) : missing) * fm;
      };
    } else {
      const std = STD14[name] ?? (lname.includes('courier') ? FontNames.Courier : serif ? (bold ? FontNames.TimesRomanBold : FontNames.TimesRoman) : bold ? FontNames.HelveticaBold : FontNames.Helvetica);
      let metrics: Font | null = null;
      try {
        metrics = Font.load(std as FontNames);
      } catch {
        metrics = null;
      }
      width = (c) => {
        if (!metrics) return 500;
        const u = enc?.(c);
        if (!u) return 500;
        try {
          const g = Encodings.WinAnsi.encodeUnicodeCodePoint(u.codePointAt(0)!);
          return metrics.getWidthOfGlyph(g.name) ?? 500;
        } catch {
          return 500;
        }
      };
    }
  }

  const unicode = (code: number): string | undefined => {
    const u = cmap?.map.get(code);
    if (u !== undefined) return u;
    if (enc) return enc(code);
    return undefined;
  };

  return { name, bold, italic, serif, multiByte: type0, codes, unicode, width };
}

function fallbackReader(): FontReader {
  return {
    name: 'Unknown',
    bold: false,
    italic: false,
    serif: false,
    multiByte: false,
    codes: (b) => Array.from(b),
    unicode: (c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : undefined),
    width: () => 500,
  };
}
