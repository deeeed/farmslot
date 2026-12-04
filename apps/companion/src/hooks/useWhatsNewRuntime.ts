import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { useMemo } from 'react';

import { getCompanionEnvironment } from '../lib/app-environment';
import { extractOtaReleaseNotes, type WhatsNewRuntimeContext } from '../lib/release-notes';

export function useWhatsNewRuntime(): WhatsNewRuntimeContext {
  const { currentlyRunning } = Updates.useUpdates();
  const { appVersion } = getCompanionEnvironment();
  const isEmbeddedLaunch = currentlyRunning.isEmbeddedLaunch ?? Updates.isEmbeddedLaunch;
  const currentUpdateId = currentlyRunning.updateId ?? Updates.updateId ?? null;
  const createdAt = currentlyRunning.createdAt ?? Updates.createdAt ?? null;
  const createdAtMs = createdAt instanceof Date ? createdAt.getTime() : null;
  const manifest = currentlyRunning.manifest ?? Updates.manifest;
  const fallbackExtra = Constants.expoConfig?.extra;

  return useMemo<WhatsNewRuntimeContext>(
    () => ({
      appVersion,
      isEmbeddedLaunch,
      currentUpdateId,
      createdAt: createdAtMs === null ? null : new Date(createdAtMs),
      otaReleaseNotes: extractOtaReleaseNotes(manifest, fallbackExtra),
    }),
    [appVersion, createdAtMs, currentUpdateId, fallbackExtra, isEmbeddedLaunch, manifest],
  );
}
