import { useSyncExternalStore } from 'react';
import { MonitorDown } from 'lucide-react';
import { canInstall, install, onInstallChange } from '../lib/pwa';

/** Shown only when the browser is ready to install the app. */
export function InstallButton() {
  const ready = useSyncExternalStore(onInstallChange, canInstall);
  if (!ready) return null;
  return (
    <button className="btn install-btn" onClick={() => install()}>
      <MonitorDown size={16} /> Install Nour PDF on this computer
    </button>
  );
}
