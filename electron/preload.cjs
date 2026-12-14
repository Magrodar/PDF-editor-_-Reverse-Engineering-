// The only bridge between the UI and the operating system. Keep it small.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  openPdfs: (multiple) => ipcRenderer.invoke('dialog:open-pdfs', { multiple }),
  openImage: () => ipcRenderer.invoke('dialog:open-image'),
  savePdfAs: (suggestedName, data) => ipcRenderer.invoke('dialog:save-pdf', { suggestedName, data }),
  writePdf: (filePath, data) => ipcRenderer.invoke('file:write-pdf', { filePath, data }),
  openImages: () => ipcRenderer.invoke('dialog:open-images'),
  listSystemFonts: () => ipcRenderer.invoke('fonts:list'),
  readFont: (p) => ipcRenderer.invoke('fonts:read', p),
  saveFile: (suggestedName, data, filterName, ext) => ipcRenderer.invoke('dialog:save-file', { suggestedName, data, filterName, ext }),
  saveFilesToFolder: (files) => ipcRenderer.invoke('dialog:save-to-folder', files),
  pickOfficeFile: () => ipcRenderer.invoke('dialog:pick-office'),
  convertOffice: (p) => ipcRenderer.invoke('office:convert', p),
  htmlToPdf: (html) => ipcRenderer.invoke('html:to-pdf', html),
  revealFile: (p) => ipcRenderer.invoke('shell:reveal', p),
  initialFile: () => ipcRenderer.invoke('app:initial-file'),
  listSignatures: () => ipcRenderer.invoke('sig:list'),
  saveSignature: (dataUrl) => ipcRenderer.invoke('sig:save', dataUrl),
  deleteSignature: (id) => ipcRenderer.invoke('sig:delete', id),
  confirmClose: () => ipcRenderer.invoke('app:confirm-close'),
  onMenu: (cb) => {
    const h = (_e, cmd) => cb(cmd);
    ipcRenderer.on('menu', h);
    return () => ipcRenderer.removeListener('menu', h);
  },
  onOpenFile: (cb) => {
    const h = (_e, file) => cb(file);
    ipcRenderer.on('app:open-file', h);
    return () => ipcRenderer.removeListener('app:open-file', h);
  },
  onCloseRequested: (cb) => {
    const h = () => cb();
    ipcRenderer.on('app:close-requested', h);
    return () => ipcRenderer.removeListener('app:close-requested', h);
  },
});
