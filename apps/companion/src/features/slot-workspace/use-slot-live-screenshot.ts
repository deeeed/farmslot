import * as FileSystem from 'expo-file-system/legacy';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type CapturedSlotScreenshot,
  captureLiveSlotScreenshot,
} from '../../lib/slot-live-screenshot';
import { useConnectionStore } from '../../store/connection';

export interface SlotLiveScreenshotBridge {
  capturing: boolean;
  capture: CapturedSlotScreenshot | null;
  unavailableReason: string | null;
  captureNow: () => Promise<void>;
  dismissError: () => void;
  consumeCapture: () => void;
  cancelCapture: () => void;
}

async function writeScreenshotToCache(
  filename: string,
  base64: string,
): Promise<string | undefined> {
  const cacheDir = FileSystem.cacheDirectory;
  if (!cacheDir) return undefined;
  const suffix = Math.random().toString(36).slice(2, 8);
  const path = `${cacheDir}${suffix}-${filename}`;
  await FileSystem.writeAsStringAsync(path, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return path;
}

async function deleteScreenshotCacheFile(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    // Best-effort temp cache cleanup.
  }
}

export function useSlotLiveScreenshot({
  slotId,
  runId,
  enabled = true,
}: {
  slotId: string;
  runId?: string | null;
  enabled?: boolean;
}): SlotLiveScreenshotBridge {
  const client = useConnectionStore((s) => s.client);
  const connected = useConnectionStore((s) => s.status === 'connected');
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);

  const [capturing, setCapturing] = useState(false);
  const [capture, setCapture] = useState<CapturedSlotScreenshot | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);

  const capturingRef = useRef(false);
  const captureRef = useRef<CapturedSlotScreenshot | null>(null);
  captureRef.current = capture;
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const cleanupCurrentCapture = useCallback(() => {
    const current = captureRef.current;
    captureRef.current = null;
    if (current?.cacheFileUri) {
      void deleteScreenshotCacheFile(current.cacheFileUri);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      cleanupCurrentCapture();
    };
  }, [cleanupCurrentCapture]);

  // Reset state when switching slots, authority, or leaving live mode.
  useEffect(() => {
    requestSeqRef.current += 1;
    capturingRef.current = false;
    cleanupCurrentCapture();
    setCapturing(false);
    setCapture(null);
    setUnavailableReason(null);
  }, [authorityEpoch, cleanupCurrentCapture, enabled, slotId]);

  const dismissError = useCallback(() => {
    setUnavailableReason(null);
  }, []);

  const consumeCapture = useCallback(() => {
    // Ownership of cacheFileUri moved to the composer attachment; clear without deleting.
    captureRef.current = null;
    setCapture(null);
  }, []);

  const cancelCapture = useCallback(() => {
    cleanupCurrentCapture();
    setCapture(null);
  }, [cleanupCurrentCapture]);

  const captureNow = useCallback(async () => {
    if (!enabled || capturingRef.current) return;
    capturingRef.current = true;
    const mySeq = ++requestSeqRef.current;
    setCapturing(true);
    setUnavailableReason(null);

    try {
      const outcome = await captureLiveSlotScreenshot({
        client,
        connected,
        slotId,
        runId,
        writeCacheFile: writeScreenshotToCache,
        deleteCacheFile: deleteScreenshotCacheFile,
        isStale: () => !mountedRef.current || requestSeqRef.current !== mySeq,
      });

      if (!mountedRef.current || requestSeqRef.current !== mySeq) return;

      if (outcome.ok) {
        cleanupCurrentCapture();
        captureRef.current = outcome.capture;
        setCapture(outcome.capture);
      } else if (!outcome.stale) {
        setUnavailableReason(outcome.unavailableReason);
      }
    } finally {
      if (requestSeqRef.current === mySeq) {
        capturingRef.current = false;
        if (mountedRef.current) {
          setCapturing(false);
        }
      }
    }
  }, [cleanupCurrentCapture, client, connected, enabled, runId, slotId]);

  return useMemo(
    () => ({
      capturing,
      capture,
      unavailableReason,
      captureNow,
      dismissError,
      consumeCapture,
      cancelCapture,
    }),
    [
      cancelCapture,
      capture,
      captureNow,
      capturing,
      consumeCapture,
      dismissError,
      unavailableReason,
    ],
  );
}
