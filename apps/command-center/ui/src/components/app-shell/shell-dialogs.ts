import { dismissWhatsNew } from './modals-controller.js';
import { setQuickActionsOpen } from './quick-actions-renderers.js';
import type { AppShellHost } from './types.js';

let closingLayer = false;

/** True while a layer is being sent Escape: the shell must not close one of its own on it too. */
export function isClosingLayer(): boolean {
  return closingLayer;
}

export function whileClosingLayer(close: () => void): void {
  closingLayer = true;
  try {
    close();
  } finally {
    closingLayer = false;
  }
}

/** Closes the shell's own open dialog or menu. */
export function closeShellDialog(host: AppShellHost): boolean {
  if (host.commandPaletteOpen) host.commandPaletteOpen = false;
  // The open reference is a modal dialog and closes itself; this one is still loading.
  else if (host.shortcutsOpen) host.shortcutsOpen = false;
  else if (host.quickActionsOpen) setQuickActionsOpen(host, false);
  else if (host.versionDetailsOpen) host.versionDetailsOpen = false;
  else if (host.pairingOpen) host.pairingOpen = false;
  else if (host.whatsNewOpen) dismissWhatsNew(host);
  else return false;
  return true;
}
