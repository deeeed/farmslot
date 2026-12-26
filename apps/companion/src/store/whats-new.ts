import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  type LastOtaDelta,
  parseStoredOtaItemIds,
  WHATS_NEW_LAST_OTA_ITEM_IDS_KEY,
  WHATS_NEW_SEEN_UPDATE_ID_KEY,
} from '../lib/release-notes';

interface WhatsNewStore {
  lastOta: LastOtaDelta;
  setLastOta: (lastOta: LastOtaDelta) => void;
  hydrateLastOta: () => Promise<void>;
}

/** The last OTA's delta, read from storage where shown and updated whenever it is persisted. */
export const useWhatsNewStore = create<WhatsNewStore>((set) => ({
  lastOta: { seenUpdateId: null, lastOtaItemIds: [] },
  setLastOta: ({ seenUpdateId, lastOtaItemIds }) =>
    set({ lastOta: { seenUpdateId, lastOtaItemIds } }),
  hydrateLastOta: async () => {
    const entries = await AsyncStorage.multiGet([
      WHATS_NEW_SEEN_UPDATE_ID_KEY,
      WHATS_NEW_LAST_OTA_ITEM_IDS_KEY,
    ]);
    const byKey = new Map(entries);
    set({
      lastOta: {
        seenUpdateId: byKey.get(WHATS_NEW_SEEN_UPDATE_ID_KEY) ?? null,
        lastOtaItemIds: parseStoredOtaItemIds(byKey.get(WHATS_NEW_LAST_OTA_ITEM_IDS_KEY)),
      },
    });
  },
}));
