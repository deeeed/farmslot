import type {
  SlotCaptureScreenshotParams,
  SlotCaptureScreenshotResult,
  SlotScreenshotSource,
} from '@farmslot/protocol';

import {
  GatewayMethodError,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  type SlotVars,
} from '../../core/index.js';
import { type ConnectedNode, getNode } from '../../fleet/machine-registry.js';
import { getSlotLocality, sendNodeRequest } from '../../fleet/node-rpc.js';
import { resolveSlotStreamAsync, type SlotStreamInfo } from '../stream-resolve.js';

const DEFAULT_MAX_WIDTH = 1280;
const MAX_ALLOWED_WIDTH = 2400;
const MAX_INLINE_IMAGE_BYTES = 650 * 1024;
const CAPTURE_TIMEOUT_MS = 15_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type ResolvedSlotScreenshotTarget =
  | {
      ok: true;
      source: SlotScreenshotSource;
      nodePlatform: 'android' | 'ios' | 'chrome-extension' | 'web';
      targetLabel: string;
      androidSerial?: string;
      iosSimulator?: string;
      cdpPort?: number;
      browserDebugUrl?: string;
      repo?: string;
      runtimeDir?: string;
    }
  | {
      ok: false;
      unavailableReason: string;
      source?: SlotScreenshotSource;
      targetLabel?: string;
    };

export interface SlotCaptureScreenshotDeps {
  loadSlotVars: (slotId: string) => Promise<SlotVars>;
  loadProjectVars: (projectName: string) => Promise<ProjectVars>;
  resolveSlotStreamAsync: (slotId: string, resourceId?: string) => Promise<SlotStreamInfo>;
  getSlotLocality: (slotId: string) => Promise<{ machine: string; isLocal: boolean; ssh?: string }>;
  getNode: (machine: string) => ConnectedNode | undefined;
  sendNodeRequest: (
    node: ConnectedNode,
    method: string,
    params: Record<string, unknown>,
    options?: { timeout?: number },
  ) => Promise<unknown>;
  now: () => Date;
}

const DEFAULT_DEPS: SlotCaptureScreenshotDeps = {
  loadSlotVars,
  loadProjectVars,
  resolveSlotStreamAsync,
  getSlotLocality,
  getNode,
  sendNodeRequest,
  now: () => new Date(),
};

function trimNonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parsePositivePort(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535) {
    return value;
  }
  const raw = trimNonEmpty(value);
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return parsed >= 1 && parsed <= 65535 ? parsed : undefined;
}

function resolveAndroidSerial(
  rv: Record<string, string>,
  streamInfo: SlotStreamInfo,
  strictResource: boolean,
): string {
  const fromStream = trimNonEmpty(streamInfo.androidSerial);
  if (fromStream) return fromStream;
  if (strictResource) return '';
  const direct =
    trimNonEmpty(rv.adb_serial) || trimNonEmpty(rv.adb_device) || trimNonEmpty(rv.device_serial);
  if (direct) return direct;
  const adbPort = parsePositivePort(rv.adb_port);
  return adbPort !== undefined ? `emulator-${adbPort}` : '';
}

function resolveIosSimulator(rv: Record<string, string>, streamInfo: SlotStreamInfo): string {
  return (
    trimNonEmpty(rv.simulator_udid) ||
    trimNonEmpty(rv.simulator) ||
    trimNonEmpty(rv.ios_simulator) ||
    trimNonEmpty(streamInfo.iosWindowName)
  );
}

function resolveCdpConfig(rv: Record<string, string>): {
  cdpPort?: number;
  browserDebugUrl?: string;
} {
  const cdpPort = parsePositivePort(rv.cdp_port) ?? parsePositivePort(rv.debug_port);
  const browserDebugUrl = trimNonEmpty(rv.browser_debug_url) || undefined;
  return {
    ...(cdpPort !== undefined ? { cdpPort } : {}),
    ...(browserDebugUrl ? { browserDebugUrl } : {}),
  };
}

/**
 * Pure target resolver mapping slot metadata + live pool stream info into a concrete
 * node screenshot target (Android ADB, iOS Simulator, or Browser CDP) or an actionable
 * `unavailableReason`.
 */
export function resolveSlotScreenshotTarget(input: {
  slotVars: Pick<SlotVars, 'slotId' | 'platform' | 'remoteRepo' | 'resourceVars'>;
  streamInfo: SlotStreamInfo;
  runtimeDir?: string;
  resourceId?: string;
}): ResolvedSlotScreenshotTarget {
  const { slotVars, streamInfo, runtimeDir } = input;
  const rv = slotVars.resourceVars ?? {};
  const platform = trimNonEmpty(slotVars.platform).toLowerCase();
  const resourceId = trimNonEmpty(input.resourceId);

  const buildAndroid = (strictResource: boolean): ResolvedSlotScreenshotTarget => {
    const serial = resolveAndroidSerial(rv, streamInfo, strictResource);
    if (!serial) {
      return {
        ok: false,
        source: 'android',
        unavailableReason: resourceId
          ? `Slot ${slotVars.slotId} has no Android serial configured for resource ${resourceId}.`
          : `Slot ${slotVars.slotId} has no configured Android device or emulator serial.`,
      };
    }
    return {
      ok: true,
      source: 'android',
      nodePlatform: 'android',
      androidSerial: serial,
      targetLabel: `Android · ${serial}`,
    };
  };

  const buildIos = (): ResolvedSlotScreenshotTarget => {
    const sim = resolveIosSimulator(rv, streamInfo);
    if (!sim) {
      return {
        ok: false,
        source: 'ios',
        unavailableReason: `Slot ${slotVars.slotId} has no configured iOS simulator.`,
      };
    }
    return {
      ok: true,
      source: 'ios',
      nodePlatform: 'ios',
      iosSimulator: sim,
      targetLabel: `iOS · ${sim}`,
    };
  };

  const buildCdp = (): ResolvedSlotScreenshotTarget => {
    const { cdpPort, browserDebugUrl } = resolveCdpConfig(rv);
    if (!cdpPort && !browserDebugUrl) {
      return {
        ok: false,
        source: 'cdp',
        unavailableReason: `Slot ${slotVars.slotId} has no configured browser CDP port or debug URL.`,
      };
    }
    return {
      ok: true,
      source: 'cdp',
      nodePlatform: platform === 'chrome-extension' ? 'chrome-extension' : 'web',
      ...(cdpPort !== undefined ? { cdpPort } : {}),
      ...(browserDebugUrl ? { browserDebugUrl } : {}),
      ...(slotVars.remoteRepo ? { repo: slotVars.remoteRepo } : {}),
      ...(runtimeDir ? { runtimeDir } : {}),
      targetLabel: cdpPort ? `Browser · CDP :${cdpPort}` : 'Browser · CDP',
    };
  };

  // 1. Honor explicit resourceId strictly when supplied.
  if (resourceId) {
    if (resourceId === 'android-device' || resourceId === 'android-emu') {
      return buildAndroid(true);
    }
    if (resourceId === 'ios-sim') {
      return buildIos();
    }
    if (resourceId === 'browser' || resourceId === 'browser-cdp') {
      return buildCdp();
    }
    return {
      ok: false,
      unavailableReason: `Resource "${resourceId}" on slot ${slotVars.slotId} does not support live screenshot capture.`,
    };
  }

  // 2. Platform-primary resolution.
  if (platform === 'android') return buildAndroid(false);
  if (platform === 'ios') return buildIos();
  if (platform === 'chrome-extension' || platform === 'web') return buildCdp();

  // 3. Multi-target or custom-platform slots that still declare explicit device/CDP resources.
  if (
    trimNonEmpty(rv.simulator_udid) ||
    trimNonEmpty(rv.simulator) ||
    trimNonEmpty(rv.ios_simulator)
  ) {
    return buildIos();
  }
  if (
    trimNonEmpty(rv.adb_serial) ||
    trimNonEmpty(rv.adb_device) ||
    trimNonEmpty(rv.device_serial) ||
    parsePositivePort(rv.adb_port) !== undefined
  ) {
    return buildAndroid(false);
  }
  const cdp = resolveCdpConfig(rv);
  if (cdp.cdpPort !== undefined || cdp.browserDebugUrl) {
    return buildCdp();
  }

  return {
    ok: false,
    unavailableReason: `Slot ${slotVars.slotId}${platform ? ` (${platform})` : ''} has no active device, simulator, or browser CDP target to capture.`,
  };
}

function parseDimensionsFromBase64(
  base64: string,
): { mimeType: 'image/png' | 'image/jpeg'; width: number; height: number } | null {
  try {
    // Only need the first few KiB to read PNG IHDR or JPEG SOF headers.
    const prefix = Buffer.from(base64.slice(0, 8192), 'base64');
    if (
      prefix.length >= 24 &&
      prefix.subarray(0, 8).equals(PNG_MAGIC) &&
      prefix.toString('ascii', 12, 16) === 'IHDR'
    ) {
      const width = prefix.readUInt32BE(16);
      const height = prefix.readUInt32BE(20);
      if (width > 0 && height > 0) return { mimeType: 'image/png', width, height };
    }
    if (prefix.length >= 4 && prefix[0] === 0xff && prefix[1] === 0xd8) {
      let offset = 2;
      while (offset + 4 <= prefix.length) {
        if (prefix[offset] !== 0xff) break;
        while (offset < prefix.length && prefix[offset] === 0xff) offset += 1;
        if (offset >= prefix.length) break;
        const marker = prefix[offset]!;
        offset += 1;
        if (
          marker === 0xd8 ||
          marker === 0xd9 ||
          marker === 0x01 ||
          (marker >= 0xd0 && marker <= 0xd7)
        ) {
          continue;
        }
        if (offset + 2 > prefix.length) break;
        const segLen = prefix.readUInt16BE(offset);
        if (segLen < 2 || offset + segLen > prefix.length) break;
        const isSof =
          marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof && segLen >= 7) {
          const height = prefix.readUInt16BE(offset + 3);
          const width = prefix.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { mimeType: 'image/jpeg', width, height };
        }
        offset += segLen;
      }
    }
  } catch {
    // ignore malformed prefix
  }
  return null;
}

function formatCaptureFailureReason(
  target: Extract<ResolvedSlotScreenshotTarget, { ok: true }>,
  error: unknown,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (/not booted/i.test(cleaned)) {
    return `${target.targetLabel} is not booted. Boot the simulator or pick a photo instead.`;
  }
  if (/device offline|device '.*' not found|no devices\/emulators found/i.test(cleaned)) {
    return `${target.targetLabel} is offline or disconnected. Unlock/reconnect it or pick a photo instead.`;
  }
  if (/ECONNREFUSED|fetch failed|No active loopback CDP|No valid CDP/i.test(cleaned)) {
    return `${target.targetLabel} is not reachable. Launch the slot browser or pick a photo instead.`;
  }
  if (/timed?\s*out/i.test(cleaned)) {
    return `Capturing ${target.targetLabel} timed out. Check that the target is responsive or pick a photo instead.`;
  }
  return cleaned
    ? `Could not capture ${target.targetLabel}: ${cleaned.slice(0, 220)}`
    : `Could not capture ${target.targetLabel}.`;
}

export async function slotCaptureScreenshot(
  params: SlotCaptureScreenshotParams,
  depsOverride?: Partial<SlotCaptureScreenshotDeps>,
): Promise<SlotCaptureScreenshotResult> {
  const deps: SlotCaptureScreenshotDeps = { ...DEFAULT_DEPS, ...depsOverride };

  if (!params || typeof params !== 'object') {
    throw new GatewayMethodError('INVALID_PARAMS', 'slotId is required');
  }
  const slotId = trimNonEmpty(params.slotId);
  if (!slotId) {
    throw new GatewayMethodError('INVALID_PARAMS', 'slotId is required');
  }
  if (params.resourceId !== undefined && typeof params.resourceId !== 'string') {
    throw new GatewayMethodError('INVALID_PARAMS', 'resourceId must be a string');
  }
  if (params.maxWidth !== undefined) {
    if (
      typeof params.maxWidth !== 'number' ||
      !Number.isInteger(params.maxWidth) ||
      params.maxWidth < 0 ||
      params.maxWidth > MAX_ALLOWED_WIDTH
    ) {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `maxWidth must be an integer between 0 and ${MAX_ALLOWED_WIDTH}`,
      );
    }
  }
  const resourceId = trimNonEmpty(params.resourceId) || undefined;
  const maxWidth = params.maxWidth ?? DEFAULT_MAX_WIDTH;

  let slotVars: SlotVars;
  try {
    slotVars = await deps.loadSlotVars(slotId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new GatewayMethodError('SLOT_NOT_FOUND', `Slot ${slotId} not found: ${msg}`);
  }

  let runtimeDir: string | undefined;
  if (slotVars.projectName) {
    try {
      const pv = await deps.loadProjectVars(slotVars.projectName);
      runtimeDir = pv.runtimeDir;
    } catch {
      // Optional for browser pid fallback; not fatal.
    }
  }

  const streamInfo = await deps.resolveSlotStreamAsync(slotId, resourceId);
  const target = resolveSlotScreenshotTarget({
    slotVars,
    streamInfo,
    runtimeDir,
    resourceId,
  });

  if (!target.ok) {
    return target;
  }

  let machine = slotVars.machine;
  try {
    const locality = await deps.getSlotLocality(slotId);
    if (locality.machine) machine = locality.machine;
  } catch {
    // Fall back to slotVars.machine when locality lookup fails.
  }

  const node = machine ? deps.getNode(machine) : undefined;
  if (!node) {
    return {
      ok: false,
      source: target.source,
      targetLabel: target.targetLabel,
      unavailableReason: `Node agent for ${machine || slotId} is offline. Start the node agent or pick a photo instead.`,
    };
  }

  try {
    const raw = await deps.sendNodeRequest(
      node,
      'screen.thumbnail',
      {
        slotId,
        platform: target.nodePlatform,
        maxWidth,
        maxBytes: MAX_INLINE_IMAGE_BYTES,
        ...(target.iosSimulator ? { iosSimulator: target.iosSimulator } : {}),
        ...(target.androidSerial ? { androidSerial: target.androidSerial } : {}),
        ...(target.cdpPort !== undefined ? { cdpPort: target.cdpPort } : {}),
        ...(target.browserDebugUrl ? { browserDebugUrl: target.browserDebugUrl } : {}),
        ...(target.repo ? { repo: target.repo } : {}),
        ...(target.runtimeDir ? { runtimeDir: target.runtimeDir } : {}),
      },
      { timeout: CAPTURE_TIMEOUT_MS },
    );

    if (!raw || typeof raw !== 'object' || typeof (raw as { data?: unknown }).data !== 'string') {
      return {
        ok: false,
        source: target.source,
        targetLabel: target.targetLabel,
        unavailableReason: `Capture from ${target.targetLabel} returned an unexpected response.`,
      };
    }

    const payload = raw as {
      data: string;
      mimeType?: unknown;
      width?: unknown;
      height?: unknown;
    };
    const dataBase64 = payload.data.trim();
    if (!dataBase64) {
      return {
        ok: false,
        source: target.source,
        targetLabel: target.targetLabel,
        unavailableReason: `Capture from ${target.targetLabel} returned empty image data.`,
      };
    }

    const parsed = parseDimensionsFromBase64(dataBase64);
    const mimeType: 'image/png' | 'image/jpeg' =
      payload.mimeType === 'image/jpeg' || payload.mimeType === 'image/png'
        ? payload.mimeType
        : (parsed?.mimeType ?? 'image/png');
    const width =
      typeof payload.width === 'number' && payload.width > 0
        ? Math.round(payload.width)
        : parsed?.width;
    const height =
      typeof payload.height === 'number' && payload.height > 0
        ? Math.round(payload.height)
        : parsed?.height;

    return {
      ok: true,
      mimeType,
      dataBase64,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      targetLabel: target.targetLabel,
      source: target.source,
      capturedAt: deps.now().toISOString(),
    };
  } catch (error) {
    return {
      ok: false,
      source: target.source,
      targetLabel: target.targetLabel,
      unavailableReason: formatCaptureFailureReason(target, error),
    };
  }
}
