import { create } from 'zustand';

interface WhatsNewStore {
  lastOtaItemIds: string[];
  setLastOtaItemIds: (lastOtaItemIds: string[]) => void;
}

/** The last OTA's item IDs, published by WhatsNewMonitor from storage and on dismiss. */
export const useWhatsNewStore = create<WhatsNewStore>((set) => ({
  lastOtaItemIds: [],
  setLastOtaItemIds: (lastOtaItemIds) => set({ lastOtaItemIds }),
}));
