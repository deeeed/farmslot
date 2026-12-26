import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { useEffect, useState } from 'react';

import { useWhatsNewRuntime } from '../hooks/useWhatsNewRuntime';
import {
  COMPANION_RELEASE_NOTES,
  evaluateWhatsNewPrompt,
  parseStoredOtaItemIds,
  WHATS_NEW_LAST_OTA_ITEM_IDS_KEY,
  WHATS_NEW_SEEN_OTA_ITEM_IDS_KEY,
  WHATS_NEW_SEEN_UPDATE_ID_KEY,
  WHATS_NEW_SEEN_VERSION_KEY,
  type WhatsNewDisplayPayload,
  type WhatsNewPersistedState,
} from '../lib/release-notes';
import { useWhatsNewStore } from '../store/whats-new';

import { WhatsNewModal } from './WhatsNewModal';

async function loadPersistedWhatsNewState(): Promise<WhatsNewPersistedState> {
  const entries = await AsyncStorage.multiGet([
    WHATS_NEW_SEEN_VERSION_KEY,
    WHATS_NEW_SEEN_UPDATE_ID_KEY,
    WHATS_NEW_SEEN_OTA_ITEM_IDS_KEY,
    WHATS_NEW_LAST_OTA_ITEM_IDS_KEY,
  ]);
  const byKey = new Map(entries);
  return {
    seenVersion: byKey.get(WHATS_NEW_SEEN_VERSION_KEY) ?? null,
    seenUpdateId: byKey.get(WHATS_NEW_SEEN_UPDATE_ID_KEY) ?? null,
    seenOtaItemIds: parseStoredOtaItemIds(byKey.get(WHATS_NEW_SEEN_OTA_ITEM_IDS_KEY)),
    lastOtaItemIds: parseStoredOtaItemIds(byKey.get(WHATS_NEW_LAST_OTA_ITEM_IDS_KEY)),
  };
}

async function persistWhatsNewState(state: WhatsNewPersistedState): Promise<void> {
  const writes: Array<[string, string]> = [];
  if (state.seenVersion) {
    writes.push([WHATS_NEW_SEEN_VERSION_KEY, state.seenVersion]);
  }
  if (state.seenUpdateId) {
    writes.push([WHATS_NEW_SEEN_UPDATE_ID_KEY, state.seenUpdateId]);
  }
  if (state.seenOtaItemIds.length > 0) {
    writes.push([WHATS_NEW_SEEN_OTA_ITEM_IDS_KEY, JSON.stringify(state.seenOtaItemIds)]);
  }
  if (state.lastOtaItemIds.length > 0) {
    writes.push([WHATS_NEW_LAST_OTA_ITEM_IDS_KEY, JSON.stringify(state.lastOtaItemIds)]);
  }
  if (writes.length > 0) {
    await AsyncStorage.multiSet(writes);
  }
}

export const WhatsNewMonitor = React.memo(function WhatsNewMonitor() {
  const runtime = useWhatsNewRuntime();
  const setLastOtaItemIds = useWhatsNewStore((s) => s.setLastOtaItemIds);
  const [modalState, setModalState] = useState<{
    payload: WhatsNewDisplayPayload;
    onDismissState: WhatsNewPersistedState;
  } | null>(null);

  useEffect(() => {
    let disposed = false;
    const evaluate = async () => {
      const persisted = await loadPersistedWhatsNewState();
      if (disposed) return;
      setLastOtaItemIds(persisted.lastOtaItemIds);

      const targetVersion = COMPANION_RELEASE_NOTES.version || runtime.appVersion;
      if (__DEV__ && process.env.EXPO_PUBLIC_FARMSLOT_PREPARED === '1') {
        await persistWhatsNewState({
          seenVersion: targetVersion,
          seenUpdateId: runtime.currentUpdateId ?? persisted.seenUpdateId,
          seenOtaItemIds: runtime.otaReleaseNotes.map((item) => item.id),
          lastOtaItemIds: persisted.lastOtaItemIds,
        });
        return;
      }

      const result = evaluateWhatsNewPrompt(persisted, runtime);
      if (disposed) return;

      if (result.action === 'silent-update') {
        await persistWhatsNewState(result.nextState);
        return;
      }

      if (result.action === 'show') {
        setModalState({
          payload: result.payload,
          onDismissState: result.onDismissState,
        });
      }
    };
    void evaluate();
    return () => {
      disposed = true;
    };
  }, [runtime, setLastOtaItemIds]);

  const dismiss = async () => {
    if (!modalState) return;
    const nextState = modalState.onDismissState;
    setModalState(null);
    setLastOtaItemIds(nextState.lastOtaItemIds);
    await persistWhatsNewState(nextState);
  };

  if (!modalState) return null;

  return <WhatsNewModal visible notes={modalState.payload} onDismiss={() => void dismiss()} />;
});
