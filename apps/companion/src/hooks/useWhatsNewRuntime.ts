import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { useMemo } from 'react';

import { getCompanionEnvironment } from '../lib/app-environment';
import {
  buildManualWhatsNewPayload,
  extractOtaReleaseNotes,
  type WhatsNewDisplayPayload,
  type WhatsNewRuntimeContext,
} from '../lib/release-notes';
import { useWhatsNewStore } from '../store/whats-new';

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

/** What's New as opened by hand, with the most recent OTA's changes first. */
export function useManualWhatsNewPayload(): WhatsNewDisplayPayload | null {
  const runtime = useWhatsNewRuntime();
  const lastOtaItemIds = useWhatsNewStore((s) => s.lastOtaItemIds);
  return useMemo(
    () => buildManualWhatsNewPayload(runtime, lastOtaItemIds),
    [runtime, lastOtaItemIds],
  );
}
