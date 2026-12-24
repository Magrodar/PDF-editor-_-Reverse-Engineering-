// Makes the web version installable as a normal desktop program from Chrome or
// Edge: offline cache, install prompt and "Open with" for PDF files.
import type { OpenedFile } from '../platform';
import { readHandle } from './webfiles';

interface InstallEvent extends Event {
  prompt(): Promise<unknown>;
}
interface LaunchQueue {
  setConsumer(cb: (p: { files?: Parameters<typeof readHandle>[0][] }) => void): void;
}

let installEvent: InstallEvent | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

export function startPwa() {
  if (window.desktop || !location.protocol.startsWith('http')) return;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e as InstallEvent;
    changed();
  });
  window.addEventListener('appinstalled', () => {
    installEvent = null;
    changed();
  });
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Offline mode is not available', e));
    // ask the browser not to clear saved signatures when disk space is low
    navigator.storage?.persist?.().catch(() => {});
  }
}

export const canInstall = () => !!installEvent;
export function onInstallChange(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
export async function install() {
  const e = installEvent;
  installEvent = null; // the browser allows one prompt per event
  changed();
  await e?.prompt();
}

export function onLaunchFiles(open: (files: OpenedFile[]) => void) {
  const q = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
  q?.setConsumer(async ({ files }) => {
    if (files?.length) open(await Promise.all(files.map(readHandle)));
  });
}
