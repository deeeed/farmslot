import {
  Methods,
  type SlotCaptureScreenshotParams,
  type SlotCaptureScreenshotResult,
  type SlotScreenshotSource,
} from '@farmslot/protocol';

import type { GatewayClient } from './gateway-client';
import type { UniversalImageTarget } from './universal-visual-feedback';

export const SLOT_LIVE_SCREENSHOT_TIMEOUT_MS = 22_000;
export const SLOT_LIVE_SCREENSHOT_DEFAULT_MAX_WIDTH = 1280;

export interface CapturedSlotScreenshot {
  slotId: string;
  runId?: string;
  sessionScope?: string;
  uri: string;
  cacheFileUri?: string;
  filename: string;
  mimeType: 'image/png' | 'image/jpeg';
  base64: string;
  width?: number;
  height?: number;
  targetLabel: string;
  source: SlotScreenshotSource;
  capturedAt: string;
}

export type SlotLiveScreenshotOutcome =
  | { ok: true; capture: CapturedSlotScreenshot }
  | { ok: false; unavailableReason: string; stale?: boolean };

export interface SlotLiveScreenshotAttachmentPayload {
  filename: string;
  mimeType: 'image/png' | 'image/jpeg';
  base64: string;
  previewUri?: string;
}

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 40) || 'slot';
}

export function buildSlotCaptureFilename(
  slotId: string,
  source: SlotScreenshotSource,
  mimeType: 'image/png' | 'image/jpeg',
  capturedAt: string,
): string {
  const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
  const slotPart = sanitizeFilenameSegment(slotId);
  const stamp = capturedAt.replace(/[-:T.Z]/g, '').slice(0, 14) || String(Date.now());
  return `slot-capture-${slotPart}-${source}-${stamp}.${ext}`;
}

export function toUniversalTargetFromLiveCapture(
  capture: CapturedSlotScreenshot,
): UniversalImageTarget {
  return {
    uri: capture.uri,
    label: capture.targetLabel,
    ...(capture.width && capture.height ? { width: capture.width, height: capture.height } : {}),
    ...(capture.runId ? { runId: capture.runId } : {}),
  };
}

export function toAttachmentPayloadFromLiveCapture(
  capture: CapturedSlotScreenshot,
): SlotLiveScreenshotAttachmentPayload {
  return {
    filename: capture.filename,
    mimeType: capture.mimeType,
    base64: capture.base64,
    ...(capture.cacheFileUri ? { previewUri: capture.cacheFileUri } : {}),
  };
}

function mapCaptureError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (/unknown method.*slot\.captureScreenshot/i.test(cleaned)) {
    return 'Gateway does not support live slot screenshot capture yet. Update gateway or pick a photo instead.';
  }
  if (/timed?\s*out/i.test(cleaned)) {
    return 'Live screenshot capture timed out. Check the slot target or pick a photo instead.';
  }
  if (/not connected|connection closed|offline/i.test(cleaned)) {
    return 'Gateway connection interrupted. Reconnect or pick a photo instead.';
  }
  return cleaned || 'Could not capture live slot screen. Pick a photo or inspect evidence instead.';
}

export async function captureLiveSlotScreenshot(params: {
  client: Pick<GatewayClient, 'request'> | null | undefined;
  connected: boolean;
  slotId: string;
  runId?: string | null;
  sessionScope?: string | null;
  resourceId?: string;
  maxWidth?: number;
  writeCacheFile?: (filename: string, base64: string) => Promise<string | undefined>;
  deleteCacheFile?: (uri: string) => Promise<void>;
  isStale?: () => boolean;
}): Promise<SlotLiveScreenshotOutcome> {
  if (!params.connected || !params.client) {
    return {
      ok: false,
      unavailableReason: 'Gateway is offline. Reconnect or pick a photo from your library.',
    };
  }
  const slotId = params.slotId.trim();
  if (!slotId) {
    return {
      ok: false,
      unavailableReason: 'No slot is selected for live screenshot capture.',
    };
  }

  const requestParams: SlotCaptureScreenshotParams = {
    slotId,
    ...(params.resourceId ? { resourceId: params.resourceId } : {}),
    maxWidth: params.maxWidth ?? SLOT_LIVE_SCREENSHOT_DEFAULT_MAX_WIDTH,
  };

  let response: SlotCaptureScreenshotResult;
  try {
    response = await params.client.request<SlotCaptureScreenshotResult>(
      Methods.SLOT_CAPTURE_SCREENSHOT,
      requestParams,
      SLOT_LIVE_SCREENSHOT_TIMEOUT_MS,
    );
  } catch (error) {
    if (params.isStale?.()) {
      return { ok: false, unavailableReason: '', stale: true };
    }
    return { ok: false, unavailableReason: mapCaptureError(error) };
  }

  if (params.isStale?.()) {
    return { ok: false, unavailableReason: '', stale: true };
  }

  if (!response || typeof response !== 'object') {
    return {
      ok: false,
      unavailableReason: 'Unexpected response from live screenshot capture.',
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      unavailableReason:
        response.unavailableReason?.trim() ||
        'This slot has no active device, simulator, or browser target to capture.',
    };
  }

  const base64 = response.dataBase64.replace(/\s+/g, '');
  if (!base64) {
    return {
      ok: false,
      unavailableReason: 'Captured screenshot was empty. Try again or pick a photo instead.',
    };
  }

  const mimeType: 'image/png' | 'image/jpeg' =
    response.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const capturedAt = response.capturedAt || new Date().toISOString();
  const filename = buildSlotCaptureFilename(slotId, response.source, mimeType, capturedAt);

  let cacheFileUri: string | undefined;
  if (params.writeCacheFile) {
    try {
      cacheFileUri = await params.writeCacheFile(filename, base64);
    } catch {
      cacheFileUri = undefined;
    }
  }

  if (params.isStale?.()) {
    if (cacheFileUri && params.deleteCacheFile) {
      await params.deleteCacheFile(cacheFileUri).catch(() => undefined);
    }
    return { ok: false, unavailableReason: '', stale: true };
  }

  const uri = cacheFileUri ?? `data:${mimeType};base64,${base64}`;
  return {
    ok: true,
    capture: {
      slotId,
      ...(params.runId?.trim() ? { runId: params.runId.trim() } : {}),
      ...(params.sessionScope?.trim() ? { sessionScope: params.sessionScope.trim() } : {}),
      uri,
      ...(cacheFileUri ? { cacheFileUri } : {}),
      filename,
      mimeType,
      base64,
      ...(typeof response.width === 'number' && response.width > 0
        ? { width: response.width }
        : {}),
      ...(typeof response.height === 'number' && response.height > 0
        ? { height: response.height }
        : {}),
      targetLabel: response.targetLabel || `${slotId} screen`,
      source: response.source,
      capturedAt,
    },
  };
}
