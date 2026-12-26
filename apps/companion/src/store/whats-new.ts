import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import { parseStoredOtaItemIds, WHATS_NEW_LAST_OTA_ITEM_IDS_KEY } from '../lib/release-notes';

interface WhatsNewStore {
  lastOtaItemIds: string[];
  setLastOtaItemIds: (lastOtaItemIds: string[]) => void;
  hydrateLastOtaItemIds: () => Promise<void>;
}

/** The last OTA's item IDs, read from storage where shown and updated when a prompt is dismissed. */
export const useWhatsNewStore = create<WhatsNewStore>((set) => ({
  lastOtaItemIds: [],
  setLastOtaItemIds: (lastOtaItemIds) => set({ lastOtaItemIds }),
  hydrateLastOtaItemIds: async () => {
    const raw = await AsyncStorage.getItem(WHATS_NEW_LAST_OTA_ITEM_IDS_KEY);
    set({ lastOtaItemIds: parseStoredOtaItemIds(raw) });
  },
}));
