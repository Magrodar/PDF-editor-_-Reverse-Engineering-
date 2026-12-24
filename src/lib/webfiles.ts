// Files and fonts for the web app (including when it is installed from Chrome or
// Edge): real Open / Save dialogs, saving back to the same file, installed fonts.
import fontkit from '@pdf-lib/fontkit';
import type { OpenedFile, SystemFont } from '../platform';

interface FileHandle {
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(d: BlobPart): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
}
interface FontData {
  family: string;
  style: string;
  postscriptName: string;
  blob(): Promise<Blob>;
}
interface BrowserApis {
  showOpenFilePicker?(o: object): Promise<FileHandle[]>;
  showSaveFilePicker?(o: object): Promise<FileHandle>;
  queryLocalFonts?(): Promise<FontData[]>;
}
const api = () => window as unknown as BrowserApis;
const cancelled = (e: unknown) => (e as { name?: string })?.name === 'AbortError';

export const canPick = () => !!api().showOpenFilePicker && !!api().showSaveFilePicker;

// The app refers to a saved file by a string; this maps it to the browser's handle.
const handles = new Map<string, FileHandle>();
let next = 1;
function remember(h: FileHandle) {
  const key = `web:${next++}:${h.name}`;
  handles.set(key, h);
  return key;
}

export async function readHandle(h: FileHandle): Promise<OpenedFile> {
  return { name: h.name, data: new Uint8Array(await (await h.getFile()).arrayBuffer()) };
}

export async function openPdfs(multiple: boolean): Promise<OpenedFile[]> {
  try {
    const hs = await api().showOpenFilePicker!({
      multiple,
      types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }],
    });
    return Promise.all(hs.map(readHandle));
  } catch (e) {
    if (cancelled(e)) return [];
    throw e;
  }
}

async function put(h: FileHandle, data: Uint8Array) {
  const w = await h.createWritable(); // written to a temporary file, swapped in on close()
  try {
    await w.write(data as BlobPart);
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
  await w.close();
}

/** 'blocked' = the browser no longer accepts a dialog (the click was too long ago): use a download. */
export async function saveAs(name: string, data: Uint8Array, mime: string, description: string, ext: string): Promise<{ path: string; name: string } | null | 'blocked'> {
  let h: FileHandle;
  try {
    h = await api().showSaveFilePicker!({ suggestedName: name, types: [{ description, accept: { [mime]: [`.${ext}`] } }] });
  } catch (e) {
    if (cancelled(e)) return null;
    if ((e as { name?: string })?.name === 'SecurityError') return 'blocked';
    throw e;
  }
  await put(h, data);
  return { path: remember(h), name: h.name };
}

export async function write(path: string, data: Uint8Array) {
  const h = handles.get(path);
  if (!h) throw new Error('Use "Save as…" to choose where to save.');
  await put(h, data);
  return { path, name: h.name };
}

// ---- installed fonts (Local Font Access) ----

export const canAskFonts = () => !window.desktop && !!api().queryLocalFonts;
const fontData = new Map<string, FontData>();

/** Without `ask`, only lists fonts if permission was already given (no prompt). */
export async function listFonts(ask: boolean): Promise<SystemFont[]> {
  if (!canAskFonts()) return [];
  if (!ask) {
    const st = await navigator.permissions.query({ name: 'local-fonts' as PermissionName }).catch(() => null);
    if (st?.state !== 'granted') return [];
  }
  const list = await api().queryLocalFonts!();
  return list.map((f) => {
    fontData.set(f.postscriptName, f);
    return {
      family: f.family,
      style: f.style,
      path: f.postscriptName,
      bold: /bold|black|heavy/i.test(f.style) && !/semi|demi/i.test(f.style),
      italic: /italic|oblique/i.test(f.style),
    };
  });
}

export async function readFont(postscriptName: string): Promise<Uint8Array> {
  const f = fontData.get(postscriptName);
  if (!f) throw new Error('Unknown font');
  return singleFont(new Uint8Array(await (await f.blob()).arrayBuffer()), postscriptName);
}

/** Some Windows fonts (Cambria, Sakkal…) come as .ttc collections; pull out the one face. */
export function singleFont(bytes: Uint8Array, postscriptName: string): Uint8Array {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0) !== 0x74746366 /* 'ttcf' */) return bytes;
  const count = v.getUint32(8);
  let first: Uint8Array | null = null;
  for (let i = 0; i < count; i++) {
    const face = extractFace(bytes, v, v.getUint32(12 + 4 * i));
    first ??= face;
    const f = fontkit.create(face as unknown as Parameters<typeof fontkit.create>[0]) as unknown as { postscriptName: string };
    if (f.postscriptName === postscriptName) return face;
  }
  if (!first) throw new Error('Empty font collection');
  return first;
}

function extractFace(src: Uint8Array, v: DataView, at: number): Uint8Array {
  const n = v.getUint16(at + 4);
  const head = 12 + 16 * n;
  let size = head;
  for (let i = 0; i < n; i++) size += (v.getUint32(at + 12 + 16 * i + 12) + 3) & ~3;
  const out = new Uint8Array(size);
  out.set(src.subarray(at, at + head));
  const o = new DataView(out.buffer);
  let pos = head;
  for (let i = 0; i < n; i++) {
    const rec = 12 + 16 * i;
    const off = v.getUint32(at + rec + 8);
    const len = v.getUint32(at + rec + 12);
    out.set(src.subarray(off, off + len), pos);
    o.setUint32(rec + 8, pos);
    pos += (len + 3) & ~3;
  }
  return out;
}
