// Abstraction over "where do files come from". In the desktop app this talks to
// Electron's main process. In the web / installed-from-browser app it uses the
// browser's file-system and local-font APIs, falling back to downloads.
import * as web from './lib/webfiles';

export interface OpenedFile {
  name: string;
  path?: string;
  data: Uint8Array;
}

export interface SavedSignature {
  id: string;
  dataUrl: string;
  created: number;
}

export interface SystemFont {
  family: string;
  style: string;
  path: string;
  bold: boolean;
  italic: boolean;
}

export interface OfficeResult {
  name: string; // output name (.pdf)
  data: Uint8Array;
  engine: 'word' | 'excel' | 'powerpoint' | 'libreoffice' | 'none';
  source?: Uint8Array; // original bytes when no converter was found (for the built-in .docx fallback)
}

interface DesktopApi {
  openImages(): Promise<{ name: string; dataUrl: string }[]>;
  listSystemFonts(): Promise<SystemFont[]>;
  readFont(path: string): Promise<Uint8Array>;
  saveFile(suggestedName: string, data: Uint8Array, filterName: string, ext: string): Promise<{ path: string; name: string } | null>;
  saveFilesToFolder(files: { name: string; data: Uint8Array }[]): Promise<{ folder: string; count: number } | null>;
  pickOfficeFile(): Promise<{ name: string; path: string } | null>;
  convertOffice(path: string): Promise<OfficeResult>;
  htmlToPdf(html: string): Promise<Uint8Array>;
  revealFile(path: string): Promise<void>;
  openPdfs(multiple: boolean): Promise<OpenedFile[]>;
  openImage(): Promise<{ name: string; dataUrl: string } | null>;
  savePdfAs(suggestedName: string, data: Uint8Array): Promise<{ path: string; name: string } | null>;
  writePdf(filePath: string, data: Uint8Array): Promise<{ path: string; name: string }>;
  initialFile(): Promise<OpenedFile | null>;
  listSignatures(): Promise<SavedSignature[]>;
  saveSignature(dataUrl: string): Promise<string>;
  deleteSignature(id: string): Promise<void>;
  confirmClose(): Promise<void>;
  onMenu(cb: (cmd: string) => void): () => void;
  onOpenFile(cb: (f: OpenedFile) => void): () => void;
  onCloseRequested(cb: () => void): () => void;
}

declare global {
  interface Window {
    desktop?: DesktopApi;
  }
}

export const isDesktop = () => !!window.desktop;

function pickFiles(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.click();
  });
}

const fileToDataUrl = (f: Blob) =>
  new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });

function download(name: string, data: Uint8Array, mime: string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const SIG_KEY = 'nour-pdf-signatures';
function readLocalSigs(): SavedSignature[] {
  try {
    return JSON.parse(localStorage.getItem(SIG_KEY) ?? '[]');
  } catch {
    return [];
  }
}

export const platform = {
  async openPdfs(multiple: boolean): Promise<OpenedFile[]> {
    if (window.desktop) return window.desktop.openPdfs(multiple);
    if (web.canPick()) return web.openPdfs(multiple);
    const files = await pickFiles('application/pdf,.pdf', multiple);
    return Promise.all(files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
  },

  async openImage(): Promise<string | null> {
    if (window.desktop) return (await window.desktop.openImage())?.dataUrl ?? null;
    const [f] = await pickFiles('image/*', false);
    return f ? fileToDataUrl(f) : null;
  },

  fileToDataUrl,

  async saveAs(suggestedName: string, data: Uint8Array): Promise<{ path?: string; name: string } | null> {
    if (window.desktop) return window.desktop.savePdfAs(suggestedName, data);
    if (web.canPick()) {
      const r = await web.saveAs(suggestedName, data, 'application/pdf', 'PDF document', 'pdf');
      if (r !== 'blocked') return r;
    }
    download(suggestedName, data, 'application/pdf');
    return { name: suggestedName };
  },

  async openImages(): Promise<{ name: string; dataUrl: string }[]> {
    if (window.desktop) return window.desktop.openImages();
    const files = await pickFiles('image/*', true);
    return Promise.all(files.map(async (f) => ({ name: f.name, dataUrl: await fileToDataUrl(f) })));
  },

  async listSystemFonts(): Promise<SystemFont[]> {
    return window.desktop ? window.desktop.listSystemFonts() : web.listFonts(false);
  },

  async readFont(path: string): Promise<Uint8Array> {
    if (!window.desktop) return web.readFont(path);
    return window.desktop.readFont(path);
  },

  /** Save any file (Word document, image…). Returns the name, or null if cancelled. */
  async saveFile(suggestedName: string, data: Uint8Array, mime: string, filterName: string, ext: string): Promise<{ path?: string; name: string } | null> {
    if (window.desktop) return window.desktop.saveFile(suggestedName, data, filterName, ext);
    if (web.canPick()) {
      const r = await web.saveAs(suggestedName, data, mime, filterName, ext);
      if (r !== 'blocked') return r && { name: r.name };
    }
    download(suggestedName, data, mime);
    return { name: suggestedName };
  },

  /** Save several files at once (desktop: into a folder the user picks). */
  async saveFiles(files: { name: string; data: Uint8Array; mime: string }[]): Promise<string | null> {
    if (window.desktop) {
      const r = await window.desktop.saveFilesToFolder(files.map(({ name, data }) => ({ name, data })));
      return r ? r.folder : null;
    }
    for (const f of files) {
      download(f.name, f.data, f.mime);
      await new Promise((r) => setTimeout(r, 250));
    }
    return 'Downloads';
  },

  async write(path: string, data: Uint8Array) {
    if (!window.desktop) return web.write(path, data);
    return window.desktop.writePdf(path, data);
  },

  async listSignatures(): Promise<SavedSignature[]> {
    if (window.desktop) return window.desktop.listSignatures();
    return readLocalSigs();
  },

  async saveSignature(dataUrl: string): Promise<void> {
    if (window.desktop) {
      await window.desktop.saveSignature(dataUrl);
      return;
    }
    const list = readLocalSigs();
    list.unshift({ id: crypto.randomUUID(), dataUrl, created: Date.now() });
    try {
      localStorage.setItem(SIG_KEY, JSON.stringify(list));
    } catch {
      /* storage full or blocked */
    }
  },

  async deleteSignature(id: string): Promise<void> {
    if (window.desktop) return window.desktop.deleteSignature(id);
    try {
      localStorage.setItem(SIG_KEY, JSON.stringify(readLocalSigs().filter((s) => s.id !== id)));
    } catch {
      /* ignore */
    }
  },
};
