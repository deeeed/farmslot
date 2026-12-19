import { create } from 'zustand';

/** Counts opened settings links, so opening the same link again highlights it again. */
export const useSettingsLinkStore = create<{ opened: number }>(() => ({ opened: 0 }));

export function noteSettingsLinkOpened(): void {
  useSettingsLinkStore.setState(({ opened }) => ({ opened: opened + 1 }));
}
