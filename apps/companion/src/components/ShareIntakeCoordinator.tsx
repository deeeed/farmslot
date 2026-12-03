import { useRouter } from 'expo-router';
import { useEffect } from 'react';
import { Platform } from 'react-native';

import {
  addShareReceivedListener,
  consumePendingShares,
  isShareIntakeAvailable,
  setActiveShareIntakeAuthority,
  type SharedPayload,
} from '@farmslot/mobile-share-intake';

import {
  enqueueCopilotShare,
  isEligibleColdStartShare,
  pruneCopilotSharesForAuthority,
} from '../lib/share-intake';
import { deleteLocalTempFile } from '../lib/share-intake-fs';
import { useConnectionStore } from '../store/connection';

function discardPayloadFiles(payload: SharedPayload): void {
  if (!Array.isArray(payload.files)) return;
  for (const file of payload.files) {
    if (file?.uri) {
      void deleteLocalTempFile(file.uri);
    }
  }
}

/**
 * Listens for Android Share Sheet payloads (cold start + warm resume), queues them bound to the
 * active farm authority epoch, and routes straight to the Co-Pilot tab so the embedded native
 * composer stages shared screenshots, files, and text locally for user confirmation.
 */
export function ShareIntakeCoordinator() {
  const router = useRouter();
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const activeProfileId = useConnectionStore((state) => state.activeProfileId);

  useEffect(() => {
    pruneCopilotSharesForAuthority(authorityEpoch, deleteLocalTempFile);
  }, [authorityEpoch]);

  useEffect(() => {
    if (Platform.OS !== 'android' || !isShareIntakeAvailable()) return;

    let active = true;
    const expectedEpoch = authorityEpoch;
    const expectedEpochStr = String(expectedEpoch);
    const expectedProfileId = activeProfileId;

    setActiveShareIntakeAuthority(expectedEpochStr);

    const isSameFarmAuthority = (): boolean => {
      const state = useConnectionStore.getState();
      return (
        state.workspaceAccess === 'farm' &&
        state.authorityEpoch === expectedEpoch &&
        state.activeProfileId === expectedProfileId
      );
    };

    const matchesCapturedAuthority = (payload: SharedPayload, allowColdStart: boolean): boolean => {
      if (payload.authorityEpoch !== undefined) {
        return payload.authorityEpoch === expectedEpochStr;
      }
      if (!allowColdStart) return false;
      return isEligibleColdStartShare(payload, { authorityEpoch: expectedEpoch });
    };

    const handleWarmPayload = (payload: SharedPayload) => {
      if (!active || !isSameFarmAuthority() || !matchesCapturedAuthority(payload, false)) {
        discardPayloadFiles(payload);
        return;
      }
      const queued = enqueueCopilotShare(payload, expectedEpoch, deleteLocalTempFile);
      if (queued) {
        router.navigate('/(tabs)/copilot');
      }
    };

    const subscription = addShareReceivedListener(handleWarmPayload);

    void consumePendingShares()
      .then((payloads) => {
        if (!payloads.length) return;
        if (!active || !isSameFarmAuthority()) {
          for (const payload of payloads) discardPayloadFiles(payload);
          return;
        }
        let enqueuedAny = false;
        for (const payload of payloads) {
          if (!matchesCapturedAuthority(payload, true)) {
            discardPayloadFiles(payload);
            continue;
          }
          if (enqueueCopilotShare(payload, expectedEpoch, deleteLocalTempFile)) {
            enqueuedAny = true;
          }
        }
        if (enqueuedAny) {
          router.navigate('/(tabs)/copilot');
        }
      })
      .catch(() => {
        // Ignore native share-intake errors if the module is unavailable in an older binary.
      });

    return () => {
      active = false;
      setActiveShareIntakeAuthority(null);
      subscription.remove();
    };
  }, [activeProfileId, authorityEpoch, router]);

  return null;
}
