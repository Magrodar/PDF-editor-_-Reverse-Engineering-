// Electron main process: owns the window, native dialogs, file access and the
// signature library. The UI (renderer) never touches the disk directly; it asks
// through the narrow API exposed in preload.cjs.
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFile } = require('node:child_process');

const DEV_URL = process.env.VITE_DEV_SERVER_URL;
let mainWindow = null;
let pendingFile = null; // a PDF passed on the command line / "Open with"
let pickedOffice = null; // only the file the user picked may be converted

function pdfFromArgv(argv) {
  return argv.slice(1).find((a) => a.toLowerCase().endsWith('.pdf') && fsSync.existsSync(a)) || null;
}

async function readPdf(filePath) {
  const data = await fs.readFile(filePath);
  return { name: path.basename(filePath), path: filePath, data: new Uint8Array(data) };
}

// ---------- signature library (stored as PNG files in the user's app data) ----------
const sigDir = () => path.join(app.getPath('userData'), 'signatures');

async function listSignatures() {
  await fs.mkdir(sigDir(), { recursive: true });
  const files = (await fs.readdir(sigDir())).filter((f) => f.endsWith('.png'));
  const out = [];
  for (const f of files) {
    const full = path.join(sigDir(), f);
    const stat = await fs.stat(full);
    const b64 = (await fs.readFile(full)).toString('base64');
    out.push({ id: f.replace(/\.png$/, ''), dataUrl: `data:image/png;base64,${b64}`, created: stat.mtimeMs });
  }
  return out.sort((a, b) => b.created - a.created);
}

function safeId(id) {
  if (!/^[a-f0-9-]{8,64}$/i.test(id)) throw new Error('bad id');
  return id;
}

// ---------- installed fonts ----------
// We read only the font's "name" table to show a friendly family name; the file
// itself is read when the user actually picks the font.
function fontDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const win = process.env.WINDIR || 'C:\\Windows';
    return [path.join(win, 'Fonts'), path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts')];
  }
  if (process.platform === 'darwin') return ['/Library/Fonts', '/System/Library/Fonts', '/System/Library/Fonts/Supplemental', path.join(home, 'Library', 'Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.fonts'), path.join(home, '.local', 'share', 'fonts')];
}

async function walkFonts(dir, depth, out) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth < 4) await walkFonts(full, depth + 1, out);
    else if (/\.(ttf|otf)$/i.test(e.name)) out.push(full);
  }
}

function readNameTable(buf) {
  const numTables = buf.readUInt16BE(4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (buf.toString('latin1', rec, rec + 4) !== 'name') continue;
    const off = buf.readUInt32BE(rec + 8);
    return off;
  }
  return -1;
}

async function fontInfo(file) {
  const fh = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(12 + 64 * 16);
    await fh.read(head, 0, head.length, 0);
    const off = readNameTable(head);
    if (off < 0) return null;
    const nb = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(nb, 0, nb.length, off);
    const t = nb.subarray(0, bytesRead);
    const count = t.readUInt16BE(2);
    const strOff = t.readUInt16BE(4);
    const names = {};
    for (let i = 0; i < count; i++) {
      const r = 6 + i * 12;
      if (r + 12 > t.length) break;
      const platformId = t.readUInt16BE(r);
      const lang = t.readUInt16BE(r + 4);
      const nameId = t.readUInt16BE(r + 6);
      const len = t.readUInt16BE(r + 8);
      const o = strOff + t.readUInt16BE(r + 10);
      if (![1, 2, 16, 17].includes(nameId) || o + len > t.length) continue;
      let v;
      if (platformId === 3 || platformId === 0) {
        const b = Buffer.from(t.subarray(o, o + len));
        b.swap16();
        v = b.toString('utf16le');
      } else if (platformId === 1) v = t.toString('latin1', o, o + len);
      else continue;
      // prefer English (Windows 0x409 / Mac 0)
      const english = (platformId === 3 && lang === 0x409) || (platformId === 1 && lang === 0) || platformId === 0;
      if (!names[nameId] || english) names[nameId] = v;
    }
    const family = (names[16] || names[1] || '').trim();
    const style = (names[17] || names[2] || 'Regular').trim();
    if (!family) return null;
    return { family, style, path: file, bold: /bold|black|heavy/i.test(style), italic: /italic|oblique/i.test(style) };
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

let fontListPromise = null;
const allowedFonts = new Set();
function listFonts() {
  if (!fontListPromise) {
    fontListPromise = (async () => {
      const files = [];
      for (const d of fontDirs()) await walkFonts(d, 0, files);
      const out = [];
      for (const f of files) {
        const info = await fontInfo(f);
        if (info) {
          out.push(info);
          allowedFonts.add(f);
        }
      }
      return out;
    })();
  }
  return fontListPromise;
}

// ---------- Office -> PDF ----------
// Uses Microsoft Office if installed (best fidelity), else LibreOffice. File
// paths are passed through environment variables, never pasted into the script.
const OFFICE_PS = `
$ErrorActionPreference = 'Stop'
$in = $env:NOUR_IN; $out = $env:NOUR_OUT; $kind = $env:NOUR_KIND
if ($kind -eq 'word') {
  $app = New-Object -ComObject Word.Application
  $app.Visible = $false; $app.DisplayAlerts = 0
  try { $d = $app.Documents.Open($in, $false, $true); $d.ExportAsFixedFormat($out, 17); $d.Close(0) } finally { $app.Quit() }
} elseif ($kind -eq 'excel') {
  $app = New-Object -ComObject Excel.Application
  $app.Visible = $false; $app.DisplayAlerts = $false
  try { $w = $app.Workbooks.Open($in, 0, $true); $w.ExportAsFixedFormat(0, $out); $w.Close($false) } finally { $app.Quit() }
} else {
  $app = New-Object -ComObject PowerPoint.Application
  try { $p = $app.Presentations.Open($in, -1, 0, 0); $p.SaveAs($out, 32); $p.Close() } finally { $app.Quit() }
}
`;

const OFFICE_KIND = {
  doc: 'word', docx: 'word', rtf: 'word', odt: 'word', txt: 'word',
  xls: 'excel', xlsx: 'excel', ods: 'excel', csv: 'excel',
  ppt: 'powerpoint', pptx: 'powerpoint', odp: 'powerpoint',
};

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 180000, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || '').toString().slice(0, 500)));
      else resolve(stdout);
    });
  });
}

function sofficeCandidates() {
  if (process.platform === 'win32')
    return ['C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'];
  if (process.platform === 'darwin') return ['/Applications/LibreOffice.app/Contents/MacOS/soffice'];
  return ['/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/snap/bin/libreoffice'];
}

async function convertOffice(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const kind = OFFICE_KIND[ext];
  if (!kind) throw new Error('Unsupported file type');
  const name = path.basename(file).replace(/\.[^.]+$/, '') + '.pdf';
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nourpdf-'));
  try {
    if (process.platform === 'win32') {
      const out = path.join(tmp, 'out.pdf');
      try {
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', OFFICE_PS], {
          env: { ...process.env, NOUR_IN: file, NOUR_OUT: out, NOUR_KIND: kind },
        });
        const data = await fs.readFile(out);
        return { name, data: new Uint8Array(data), engine: kind };
      } catch (e) {
        console.warn('Office conversion failed:', e.message);
      }
    }
    for (const soffice of sofficeCandidates()) {
      if (!fsSync.existsSync(soffice)) continue;
      try {
        await run(soffice, ['--headless', '--norestore', '--convert-to', 'pdf', '--outdir', tmp, file]);
        const produced = (await fs.readdir(tmp)).find((f) => f.toLowerCase().endsWith('.pdf'));
        if (produced) return { name, data: new Uint8Array(await fs.readFile(path.join(tmp, produced))), engine: 'libreoffice' };
      } catch (e) {
        console.warn('LibreOffice conversion failed:', e.message);
      }
    }
    return { name, data: new Uint8Array(0), engine: 'none', source: new Uint8Array(await fs.readFile(file)) };
  } finally {
    fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// Render HTML (from the built-in .docx reader) to PDF with Chromium.
async function htmlToPdf(html) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nourpdf-'));
  const file = path.join(tmp, 'doc.html');
  await fs.writeFile(file, html, 'utf8');
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true } });
  try {
    await win.loadFile(file);
    const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'default' } });
    return new Uint8Array(pdf);
  } finally {
    win.destroy();
    fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

const safeFileName = (n) => path.basename(String(n)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180) || 'file';

// ---------- window ----------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Nour PDF',
    backgroundColor: '#1f2228',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (DEV_URL) mainWindow.loadURL(DEV_URL);
  else mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));

  // Links inside PDFs open in the real browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow.webContents.getURL()) e.preventDefault();
  });

  // Ask the renderer before closing so unsaved work is not lost.
  let allowClose = false;
  mainWindow.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    mainWindow.webContents.send('app:close-requested');
  });
  ipcMain.removeHandler('app:confirm-close');
  ipcMain.handle('app:confirm-close', () => {
    allowClose = true;
    mainWindow.close();
  });

  buildMenu();
}

function send(channel, ...args) {
  if (mainWindow) mainWindow.webContents.send(channel, ...args);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => send('menu', 'open') },
        { label: 'Add PDF pages…', click: () => send('menu', 'append') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send('menu', 'save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('menu', 'saveAs') },
        { label: 'Export selected pages…', click: () => send('menu', 'exportSelected') },
        { type: 'separator' },
        { label: 'All tools…', accelerator: 'CmdOrCtrl+T', click: () => send('menu', 'tools') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => send('menu', 'undo') },
        { label: 'Redo', accelerator: 'CmdOrCtrl+Y', click: () => send('menu', 'redo') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => send('menu', 'zoomIn') },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => send('menu', 'zoomOut') },
        { label: 'Fit Width', accelerator: 'CmdOrCtrl+0', click: () => send('menu', 'fitWidth') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(DEV_URL ? [{ role: 'reload' }, { role: 'toggleDevTools' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('dialog:open-pdfs', async (_e, { multiple }) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (res.canceled) return [];
    return Promise.all(res.filePaths.map(readPdf));
  });

  ipcMain.handle('dialog:open-image', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const p = res.filePaths[0];
    const ext = path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg');
    const b64 = (await fs.readFile(p)).toString('base64');
    return { name: path.basename(p), dataUrl: `data:image/${ext};base64,${b64}` };
  });

  ipcMain.handle('dialog:save-pdf', async (_e, { suggestedName, data }) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath: suggestedName,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (res.canceled || !res.filePath) return null;
    let target = res.filePath;
    if (!target.toLowerCase().endsWith('.pdf')) target += '.pdf';
    await atomicWrite(target, data);
    return { path: target, name: path.basename(target) };
  });

  ipcMain.handle('file:write-pdf', async (_e, { filePath, data }) => {
    if (!filePath.toLowerCase().endsWith('.pdf')) throw new Error('Only PDF files can be written');
    await atomicWrite(filePath, data);
    return { path: filePath, name: path.basename(filePath) };
  });

  ipcMain.handle('dialog:open-images', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
    });
    if (res.canceled) return [];
    return Promise.all(
      res.filePaths.map(async (p) => {
        const ext = path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg');
        return { name: path.basename(p), dataUrl: `data:image/${ext};base64,${(await fs.readFile(p)).toString('base64')}` };
      }),
    );
  });

  ipcMain.handle('fonts:list', () => listFonts());
  ipcMain.handle('fonts:read', async (_e, p) => {
    await listFonts();
    if (!allowedFonts.has(p)) throw new Error('Unknown font');
    return new Uint8Array(await fs.readFile(p));
  });

  ipcMain.handle('dialog:save-file', async (_e, { suggestedName, data, filterName, ext }) => {
    const res = await dialog.showSaveDialog(mainWindow, { defaultPath: safeFileName(suggestedName), filters: [{ name: filterName, extensions: [ext] }] });
    if (res.canceled || !res.filePath) return null;
    let target = res.filePath;
    if (!target.toLowerCase().endsWith('.' + ext)) target += '.' + ext;
    await atomicWrite(target, data);
    return { path: target, name: path.basename(target) };
  });

  ipcMain.handle('dialog:save-to-folder', async (_e, files) => {
    const res = await dialog.showOpenDialog(mainWindow, { title: 'Choose a folder to save the files in', properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const folder = res.filePaths[0];
    for (const f of files) await atomicWrite(path.join(folder, safeFileName(f.name)), f.data);
    return { folder, count: files.length };
  });

  ipcMain.handle('dialog:pick-office', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [
        { name: 'Office documents', extensions: Object.keys(OFFICE_KIND) },
        { name: 'Word', extensions: ['doc', 'docx', 'rtf', 'odt'] },
        { name: 'Excel', extensions: ['xls', 'xlsx', 'ods', 'csv'] },
        { name: 'PowerPoint', extensions: ['ppt', 'pptx', 'odp'] },
      ],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    pickedOffice = res.filePaths[0];
    return { name: path.basename(pickedOffice), path: pickedOffice };
  });
  ipcMain.handle('office:convert', async (_e, p) => {
    if (p !== pickedOffice) throw new Error('Pick the file first');
    return convertOffice(p);
  });
  ipcMain.handle('html:to-pdf', (_e, html) => htmlToPdf(String(html)));
  ipcMain.handle('shell:reveal', (_e, p) => {
    if (typeof p === 'string' && fsSync.existsSync(p)) shell.showItemInFolder(p);
  });

  ipcMain.handle('app:initial-file', async () => {
    const f = pendingFile;
    pendingFile = null;
    return f ? readPdf(f) : null;
  });

  ipcMain.handle('sig:list', () => listSignatures());
  ipcMain.handle('sig:save', async (_e, dataUrl) => {
    const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl);
    if (!m) throw new Error('Signature must be a PNG data URL');
    await fs.mkdir(sigDir(), { recursive: true });
    const id = crypto.randomUUID();
    await fs.writeFile(path.join(sigDir(), `${id}.png`), Buffer.from(m[1], 'base64'));
    return id;
  });
  ipcMain.handle('sig:delete', async (_e, id) => {
    await fs.rm(path.join(sigDir(), `${safeId(id)}.png`), { force: true });
  });
}

// Write to a temp file then rename, so a crash never leaves a half-written PDF.
async function atomicWrite(target, data) {
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(tmp, Buffer.from(data));
  await fs.rename(tmp, target);
}

// ---------- lifecycle ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  pendingFile = pdfFromArgv(process.argv);

  app.on('second-instance', async (_e, argv) => {
    const f = pdfFromArgv(argv);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (f) send('app:open-file', await readPdf(f));
    }
  });

  app.on('open-file', async (e, filePath) => {
    // macOS "Open with"
    e.preventDefault();
    if (mainWindow) send('app:open-file', await readPdf(filePath));
    else pendingFile = filePath;
  });

  app.whenReady().then(() => {
    registerIpc();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
