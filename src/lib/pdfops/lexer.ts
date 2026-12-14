// Content-stream parser.
//
// A PDF page's "content stream" is a tiny postfix program: operands followed by
// an operator, e.g.  `BT /F1 12 Tf 72 700 Td (Hello) Tj ET`.
// We parse it into a list of operations and remember the exact byte range of
// each one, so the editor can later delete or wrap single operations and leave
// every other byte of the original stream untouched.

export type Operand =
  | number
  | boolean
  | null
  | { name: string }
  | { str: Uint8Array; hex: boolean }
  | Operand[]
  | { dict: Map<string, Operand> };

export interface Op {
  op: string;
  args: Operand[];
  start: number; // byte offset of the first operand (or the operator)
  end: number; // byte offset just after the operator (after EI for inline images)
  inlineData?: { start: number; end: number }; // BI ... ID <data> EI
}

const WS = new Uint8Array(256);
[0, 9, 10, 12, 13, 32].forEach((c) => (WS[c] = 1));
const DELIM = new Uint8Array(256);
'()<>[]{}/%'.split('').forEach((c) => (DELIM[c.charCodeAt(0)] = 1));

const isRegular = (c: number) => !WS[c] && !DELIM[c];

export const isName = (o: Operand | undefined): o is { name: string } =>
  !!o && typeof o === 'object' && !Array.isArray(o) && 'name' in o;
export const isStr = (o: Operand | undefined): o is { str: Uint8Array; hex: boolean } =>
  !!o && typeof o === 'object' && !Array.isArray(o) && 'str' in o;
export const isDict = (o: Operand | undefined): o is { dict: Map<string, Operand> } =>
  !!o && typeof o === 'object' && !Array.isArray(o) && 'dict' in o;
export const num = (o: Operand | undefined, d = 0): number => (typeof o === 'number' && isFinite(o) ? o : d);

export function parseContent(b: Uint8Array): Op[] {
  const ops: Op[] = [];
  let i = 0;
  const n = b.length;
  let stack: Operand[] = [];
  let opStart = -1;

  const skipWs = () => {
    while (i < n) {
      const c = b[i];
      if (WS[c]) i++;
      else if (c === 37 /* % */) {
        while (i < n && b[i] !== 10 && b[i] !== 13) i++;
      } else break;
    }
  };

  const readLiteral = (): Uint8Array => {
    // at '('
    i++;
    const out: number[] = [];
    let depth = 1;
    while (i < n) {
      const c = b[i++];
      if (c === 92 /* \ */) {
        const e = b[i++];
        switch (e) {
          case 110: out.push(10); break; // n
          case 114: out.push(13); break; // r
          case 116: out.push(9); break; // t
          case 98: out.push(8); break; // b
          case 102: out.push(12); break; // f
          case 13: if (b[i] === 10) i++; break; // line continuation
          case 10: break;
          default:
            if (e >= 48 && e <= 55) {
              let v = e - 48;
              for (let k = 0; k < 2 && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + (b[i++] - 48);
              out.push(v & 255);
            } else out.push(e);
        }
      } else if (c === 40) {
        depth++;
        out.push(c);
      } else if (c === 41) {
        if (--depth === 0) break;
        out.push(c);
      } else out.push(c);
    }
    return Uint8Array.from(out);
  };

  const readHex = (): Uint8Array => {
    i++; // '<'
    const digits: number[] = [];
    while (i < n && b[i] !== 62) {
      const c = b[i++];
      const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
      if (v >= 0) digits.push(v);
    }
    i++; // '>'
    if (digits.length % 2) digits.push(0);
    const out = new Uint8Array(digits.length / 2);
    for (let k = 0; k < out.length; k++) out[k] = digits[2 * k] * 16 + digits[2 * k + 1];
    return out;
  };

  const readName = (): string => {
    i++; // '/'
    let s = '';
    while (i < n && isRegular(b[i])) {
      if (b[i] === 35 /* # */ && i + 2 < n) {
        const h = String.fromCharCode(b[i + 1], b[i + 2]);
        const v = parseInt(h, 16);
        if (!isNaN(v)) {
          s += String.fromCharCode(v);
          i += 3;
          continue;
        }
      }
      s += String.fromCharCode(b[i++]);
    }
    return s;
  };

  const readWord = (): string => {
    const s = i;
    while (i < n && isRegular(b[i])) i++;
    return String.fromCharCode(...b.subarray(s, i));
  };

  // Read one operand-level object; returns undefined at an operator (word not a keyword).
  const readObject = (): Operand | { op: string } | undefined => {
    skipWs();
    if (i >= n) return undefined;
    const c = b[i];
    if (c === 40) return { str: readLiteral(), hex: false };
    if (c === 60) {
      if (b[i + 1] === 60) {
        i += 2;
        const dict = new Map<string, Operand>();
        for (;;) {
          skipWs();
          if (i >= n) break;
          if (b[i] === 62 && b[i + 1] === 62) {
            i += 2;
            break;
          }
          const k = readObject();
          if (!k || !isName(k as Operand)) {
            // malformed: skip a byte to guarantee progress
            if (k === undefined) i++;
            continue;
          }
          const v = readObject();
          if (v !== undefined && !(typeof v === 'object' && v && 'op' in v)) dict.set((k as { name: string }).name, v as Operand);
        }
        return { dict };
      }
      return { str: readHex(), hex: true };
    }
    if (c === 47) return { name: readName() };
    if (c === 91) {
      i++;
      const arr: Operand[] = [];
      for (;;) {
        skipWs();
        if (i >= n) break;
        if (b[i] === 93) {
          i++;
          break;
        }
        const v = readObject();
        if (v === undefined) {
          i++;
          continue;
        }
        if (typeof v === 'object' && v && 'op' in v) continue; // stray keyword inside array
        arr.push(v as Operand);
      }
      return arr;
    }
    if (c === 93 || c === 41 || c === 62 || c === 123 || c === 125) {
      i++; // stray delimiter
      return readObject();
    }
    // number or keyword/operator
    if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
      const w = readWord();
      const v = Number(w);
      if (!isNaN(v)) return v;
      // e.g. "--5" or "1.2.3": treat leniently as 0
      const f = parseFloat(w.replace(/^[-+]+/, (m) => (m.length % 2 ? '-' : '')));
      return isNaN(f) ? 0 : f;
    }
    const w = readWord();
    if (w === 'true') return true;
    if (w === 'false') return false;
    if (w === 'null') return null;
    if (w === '') {
      i++;
      return readObject();
    }
    return { op: w };
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    if (opStart < 0) opStart = i;
    const v = readObject();
    if (v === undefined) break;
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && 'op' in v) {
      const op = (v as { op: string }).op;
      if (op === 'BI') {
        // inline image: key/value pairs until ID, then raw data until EI
        const dict = new Map<string, Operand>();
        for (;;) {
          const k = readObject();
          if (k === undefined) break;
          if (typeof k === 'object' && k && 'op' in k) {
            if ((k as { op: string }).op === 'ID') break;
            continue;
          }
          const val = readObject();
          if (isName(k as Operand) && val !== undefined && !(typeof val === 'object' && val && 'op' in val)) dict.set((k as { name: string }).name, val as Operand);
        }
        // exactly one whitespace byte after ID
        if (WS[b[i]]) i++;
        const dataStart = i;
        const len = num(dict.get('L') ?? dict.get('Length'), -1);
        let dataEnd = -1;
        if (len >= 0 && dataStart + len <= n) {
          let j = dataStart + len;
          while (j < n && WS[b[j]]) j++;
          if (b[j] === 69 && b[j + 1] === 73) dataEnd = dataStart + len;
        }
        if (dataEnd < 0) {
          // search "EI" surrounded by whitespace/EOF
          for (let j = dataStart; j < n - 1; j++) {
            if (b[j] === 69 && b[j + 1] === 73 && (j === dataStart || WS[b[j - 1]]) && (j + 2 >= n || WS[b[j + 2]] || DELIM[b[j + 2]])) {
              dataEnd = j;
              break;
            }
          }
        }
        if (dataEnd < 0) dataEnd = n;
        i = dataEnd;
        while (i < n && WS[b[i]]) i++;
        if (b[i] === 69 && b[i + 1] === 73) i += 2;
        ops.push({ op: 'BI', args: [{ dict }], start: opStart, end: i, inlineData: { start: dataStart, end: dataEnd } });
      } else {
        ops.push({ op, args: stack, start: opStart, end: i });
      }
      stack = [];
      opStart = -1;
    } else {
      stack.push(v as Operand);
    }
  }
  return ops;
}

// ---------- 2x3 affine matrices [a b c d e f] (PDF row-vector convention) ----------
export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** a × b : apply `a` first, then `b`. */
export function mul(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

export function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return null;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
}

export const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export function bboxOf(points: [number, number][]) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [x, y] of points) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1 };
}

export const fmt = (v: number) => {
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? '0' : String(r);
};
