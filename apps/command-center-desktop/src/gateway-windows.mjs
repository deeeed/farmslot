// The open gateway windows: which one a request, a link or a menu item is for.
import { join } from 'node:path';

import { attentionBadge, attentionLabel } from './preferences.mjs';

const PRIMARY_PARTITION = 'persist:command-center';

/** Where a window keeps its page storage, port and UI cache. The first keeps the app's own. */
export function windowSlot(userData, number) {
  if (number === 1) return { number, partition: PRIMARY_PARTITION, directory: userData };
  return {
    number,
    partition: `${PRIMARY_PARTITION}-window-${number}`,
    directory: join(userData, 'windows', String(number)),
  };
}

/** The pending decisions of all windows, as one menu-bar state and one line per gateway. */
export function combineAttention(entries) {
  const live = entries.filter(({ attention }) => attention.connected);
  const total = {
    connected: live.length > 0,
    ready: live.some(({ attention }) => attention.ready),
    decisions: live.reduce(
      (sum, { attention }) => sum + (attention.ready ? attention.decisions : 0),
      0,
    ),
  };
  return {
    badge: attentionBadge(total),
    total,
    labels:
      entries.length > 1
        ? entries.map(({ name, attention }) => `${name}: ${attentionLabel(attention)}`)
        : [attentionLabel(total)],
  };
}

export function createGatewayWindows(userData) {
  const windows = [];
  const reserved = new Set();
  let current = null;
  return {
    all: () => [...windows],
    /** The window used last. Menus, the tray and links act on it, and never on its gateway. */
    current: () => current ?? windows[0] ?? null,
    focus(window) {
      if (windows.includes(window)) current = window;
    },
    /**
     * Creates a window on the first free slot of `preferred`, else on the lowest free one. The slot
     * is taken before anything loads, so two windows opened together never share storage; a failed
     * one gives it back.
     */
    async add(create, preferred = []) {
      let number = preferred.find((slot) => !reserved.has(slot)) ?? 1;
      while (reserved.has(number)) number += 1;
      reserved.add(number);
      try {
        const window = await create(windowSlot(userData, number));
        windows.push(window);
        return window;
      } catch (error) {
        reserved.delete(number);
        throw error;
      }
    },
    remove(window) {
      const index = windows.indexOf(window);
      if (index < 0) return;
      windows.splice(index, 1);
      if (current === window) current = null;
    },
    /** Call once the window's server and page are gone, so the next one can take its slot. */
    release: (window) => reserved.delete(window.slot.number),
    /** The window whose page sent `event`; anything else is refused. */
    ofSender(event) {
      const window = windows.find(
        (candidate) => candidate.getBrowserWindow()?.webContents === event.sender,
      );
      if (!window) throw new Error('Untrusted desktop request.');
      window.assertSender(event);
      return window;
    },
  };
}
