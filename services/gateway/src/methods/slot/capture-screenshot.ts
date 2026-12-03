import {
  NODE_LINK_LIMITS,
  type SlotCaptureScreenshotParams,
  type SlotCaptureScreenshotResult,
  type SlotScreenshotSource,
} from '@farmslot/protocol';

import { GatewayMethodError, loadProjectVars, type ProjectVars } from '../../core/index.js';
import {
  type MachinePoolSnapshot,
  readMachinePoolSnapshot,
} from '../../fleet/machine-pool-snapshot.js';
import { type ConnectedNode, getNode } from '../../fleet/machine-registry.js';
import { sendNodeRequest } from '../../fleet/node-rpc.js';

const DEFAULT_MAX_WIDTH = 1280;
const MAX_ALLOWED_WIDTH = 2400;
const MAX_INLINE_IMAGE_BYTES = 650 * 1024;
const MAX_GATEWAY_BASE64_BYTES = NODE_LINK_LIMITS.frameBytes - 64 * 1024;
const NODE_CAPTURE_BUDGET_MS = 14_000;
const GATEWAY_RPC_TIMEOUT_MS = 18_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface IndexedSlotScreenshotSource {
  slotId: string;
  machine: string;
  platform: string;
  projectName: string;
  repo: string;
  resources: Record<string, Record<string, unknown>>;
}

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
  readMachinePoolSnapshot: () => Pick<MachinePoolSnapshot, 'poolBySlot'>;
  loadProjectVars: (projectName: string) => Promise<ProjectVars>;
  getNode: (machine: string) => ConnectedNode | undefined;
  sendNodeRequest: (
    node: ConnectedNode,
    method: string,
    params: Record<string, unknown>,
    options?: { timeout?: number; requireSameConnection?: boolean },
  ) => Promise<unknown>;
  now: () => Date;
}

const DEFAULT_DEPS: SlotCaptureScreenshotDeps = {
  readMachinePoolSnapshot,
  loadProjectVars,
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

function extractAndroidSerial(cfg: Record<string, unknown> | undefined): string {
  if (!cfg) return '';
  const direct =
    trimNonEmpty(cfg.adb_serial) || trimNonEmpty(cfg.adb_device) || trimNonEmpty(cfg.device_serial);
  if (direct) return direct;
  const adbPort = parsePositivePort(cfg.adb_port);
  return adbPort !== undefined ? `emulator-${adbPort}` : '';
}

function extractIosSimulator(cfg: Record<string, unknown> | undefined): string {
  if (!cfg) return '';
  return (
    trimNonEmpty(cfg.simulator_udid) ||
    trimNonEmpty(cfg.simulator) ||
    trimNonEmpty(cfg.ios_simulator)
  );
}

function extractCdpConfig(cfg: Record<string, unknown> | undefined): {
  cdpPort?: number;
  browserDebugUrl?: string;
} {
  if (!cfg) return {};
  const cdpPort = parsePositivePort(cfg.cdp_port) ?? parsePositivePort(cfg.debug_port);
  const browserDebugUrl = trimNonEmpty(cfg.browser_debug_url) || undefined;
  return {
    ...(cdpPort !== undefined ? { cdpPort } : {}),
    ...(browserDebugUrl ? { browserDebugUrl } : {}),
  };
}

function lookupIndexedSlot(
  snapshot: Pick<MachinePoolSnapshot, 'poolBySlot'>,
  slotId: string,
): IndexedSlotScreenshotSource | null {
  const entries = snapshot.poolBySlot.get(slotId);
  const pool = entries?.[0]?.pool;
  if (!pool) return null;
  const poolSlot = pool.slots?.find((slot) => slot.id === slotId);
  if (!poolSlot) return null;
  const resources =
    poolSlot.resources && typeof poolSlot.resources === 'object'
      ? (poolSlot.resources as Record<string, Record<string, unknown>>)
      : {};
  return {
    slotId,
    machine: trimNonEmpty(pool.machine),
    platform: trimNonEmpty(poolSlot.platform ?? pool.platform),
    projectName: trimNonEmpty(poolSlot.project ?? pool.project),
    repo: trimNonEmpty(poolSlot.repo),
    resources,
  };
}

function findFirstAndroidSerial(resources: Record<string, Record<string, unknown>>): string {
  const ordered = [
    resources['android-emu'],
    resources['android-device'],
    ...Object.entries(resources)
      .filter(([id]) => id !== 'android-emu' && id !== 'android-device')
      .map(([, cfg]) => cfg),
  ];
  for (const cfg of ordered) {
    const serial = extractAndroidSerial(cfg);
    if (serial) return serial;
  }
  return '';
}

function findFirstIosSimulator(resources: Record<string, Record<string, unknown>>): string {
  const ordered = [
    resources['ios-sim'],
    ...Object.entries(resources)
      .filter(([id]) => id !== 'ios-sim')
      .map(([, cfg]) => cfg),
  ];
  for (const cfg of ordered) {
    const sim = extractIosSimulator(cfg);
    if (sim) return sim;
  }
  return '';
}

function findFirstCdpConfig(resources: Record<string, Record<string, unknown>>): {
  cdpPort?: number;
  browserDebugUrl?: string;
} {
  const ordered = [
    resources.browser,
    resources['browser-cdp'],
    ...Object.entries(resources)
      .filter(([id]) => id !== 'browser' && id !== 'browser-cdp')
      .map(([, cfg]) => cfg),
  ];
  for (const cfg of ordered) {
    const cdp = extractCdpConfig(cfg);
    if (cdp.cdpPort !== undefined || cdp.browserDebugUrl) return cdp;
  }
  return {};
}

function deriveDefaultIosSimulatorName(slotId: string): string {
  const parts = slotId.split('-');
  return parts.length >= 3 ? parts.slice(1).join('-') : slotId;
}

/**
 * Pure target resolver mapping a single indexed pool slot snapshot into a concrete
 * node screenshot target (Android ADB, iOS Simulator, or Browser CDP) or an actionable
 * `unavailableReason`.
 *
 * When `resourceId` is explicitly supplied, fields are read strictly from that configured
 * resource entry — never borrowed from another resource or guessed from the slot id.
 */
export function resolveSlotScreenshotTarget(input: {
  slot: IndexedSlotScreenshotSource;
  runtimeDir?: string;
  resourceId?: string;
}): ResolvedSlotScreenshotTarget {
  const { slot, runtimeDir } = input;
  const resources = slot.resources ?? {};
  const platform = trimNonEmpty(slot.platform).toLowerCase();
  const resourceId = trimNonEmpty(input.resourceId);

  const buildAndroid = (
    serial: string,
    explicitResource?: string,
  ): ResolvedSlotScreenshotTarget => {
    if (!serial) {
      return {
        ok: false,
        source: 'android',
        unavailableReason: explicitResource
          ? `Slot ${slot.slotId} has no Android serial configured for resource "${explicitResource}".`
          : `Slot ${slot.slotId} has no configured Android device or emulator serial.`,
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

  const buildIos = (sim: string, explicitResource?: string): ResolvedSlotScreenshotTarget => {
    if (!sim) {
      return {
        ok: false,
        source: 'ios',
        unavailableReason: explicitResource
          ? `Slot ${slot.slotId} has no iOS simulator configured for resource "${explicitResource}".`
          : `Slot ${slot.slotId} has no configured iOS simulator.`,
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

  const buildCdp = (
    cdp: { cdpPort?: number; browserDebugUrl?: string },
    explicitResource?: string,
  ): ResolvedSlotScreenshotTarget => {
    if (!cdp.cdpPort && !cdp.browserDebugUrl) {
      return {
        ok: false,
        source: 'cdp',
        unavailableReason: explicitResource
          ? `Slot ${slot.slotId} has no browser CDP port or debug URL configured for resource "${explicitResource}".`
          : `Slot ${slot.slotId} has no configured browser CDP port or debug URL.`,
      };
    }
    return {
      ok: true,
      source: 'cdp',
      nodePlatform: platform === 'chrome-extension' ? 'chrome-extension' : 'web',
      ...(cdp.cdpPort !== undefined ? { cdpPort: cdp.cdpPort } : {}),
      ...(cdp.browserDebugUrl ? { browserDebugUrl: cdp.browserDebugUrl } : {}),
      ...(slot.repo ? { repo: slot.repo } : {}),
      ...(runtimeDir ? { runtimeDir } : {}),
      targetLabel: cdp.cdpPort ? `Browser · CDP :${cdp.cdpPort}` : 'Browser · CDP',
    };
  };

  // 1. Honor explicit resourceId strictly from that resource's own pool config.
  if (resourceId) {
    const resourceCfg = resources[resourceId];
    if (resourceId === 'android-device' || resourceId === 'android-emu') {
      return buildAndroid(extractAndroidSerial(resourceCfg), resourceId);
    }
    if (resourceId === 'ios-sim') {
      return buildIos(extractIosSimulator(resourceCfg), resourceId);
    }
    if (resourceId === 'browser' || resourceId === 'browser-cdp') {
      return buildCdp(extractCdpConfig(resourceCfg), resourceId);
    }
    if (resourceCfg) {
      const explicitCdp = extractCdpConfig(resourceCfg);
      if (explicitCdp.cdpPort !== undefined || explicitCdp.browserDebugUrl) {
        return buildCdp(explicitCdp, resourceId);
      }
      const explicitAndroid = extractAndroidSerial(resourceCfg);
      if (explicitAndroid) {
        return buildAndroid(explicitAndroid, resourceId);
      }
      const explicitIos = extractIosSimulator(resourceCfg);
      if (explicitIos) {
        return buildIos(explicitIos, resourceId);
      }
    }
    return {
      ok: false,
      unavailableReason: `Resource "${resourceId}" on slot ${slot.slotId} does not support live screenshot capture.`,
    };
  }

  // 2. Platform-primary resolution.
  if (platform === 'android') {
    return buildAndroid(findFirstAndroidSerial(resources));
  }
  if (platform === 'ios') {
    const configuredSim = findFirstIosSimulator(resources);
    return buildIos(configuredSim || deriveDefaultIosSimulatorName(slot.slotId));
  }
  if (platform === 'chrome-extension' || platform === 'web') {
    return buildCdp(findFirstCdpConfig(resources));
  }

  // 3. Multi-target or custom-platform slots that declare explicit device/CDP resources.
  const iosSim = findFirstIosSimulator(resources);
  if (iosSim) return buildIos(iosSim);

  const androidSerial = findFirstAndroidSerial(resources);
  if (androidSerial) return buildAndroid(androidSerial);

  const cdp = findFirstCdpConfig(resources);
  if (cdp.cdpPort !== undefined || cdp.browserDebugUrl) return buildCdp(cdp);

  return {
    ok: false,
    unavailableReason: `Slot ${slot.slotId}${platform ? ` (${platform})` : ''} has no active device, simulator, or browser CDP target to capture.`,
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

  // Read slot metadata and owning machine atomically from one indexed pool snapshot.
  const snapshot = deps.readMachinePoolSnapshot();
  const slot = lookupIndexedSlot(snapshot, slotId);
  if (!slot) {
    throw new GatewayMethodError('SLOT_NOT_FOUND', `Slot ${slotId} not found in machine pools`);
  }

  let runtimeDir: string | undefined;
  if (slot.projectName) {
    try {
      const pv = await deps.loadProjectVars(slot.projectName);
      runtimeDir = pv.runtimeDir;
    } catch {
      // Optional for browser pid fallback; not fatal.
    }
  }

  const target = resolveSlotScreenshotTarget({
    slot,
    runtimeDir,
    resourceId,
  });

  if (!target.ok) {
    return target;
  }

  const node = slot.machine ? deps.getNode(slot.machine) : undefined;
  if (!node) {
    return {
      ok: false,
      source: target.source,
      targetLabel: target.targetLabel,
      unavailableReason: `Node agent for ${slot.machine || slotId} is offline. Start the node agent or pick a photo instead.`,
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
        timeoutMs: NODE_CAPTURE_BUDGET_MS,
        ...(target.iosSimulator ? { iosSimulator: target.iosSimulator } : {}),
        ...(target.androidSerial ? { androidSerial: target.androidSerial } : {}),
        ...(target.cdpPort !== undefined ? { cdpPort: target.cdpPort } : {}),
        ...(target.browserDebugUrl ? { browserDebugUrl: target.browserDebugUrl } : {}),
        ...(target.repo ? { repo: target.repo } : {}),
        ...(target.runtimeDir ? { runtimeDir: target.runtimeDir } : {}),
      },
      { timeout: GATEWAY_RPC_TIMEOUT_MS, requireSameConnection: true },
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
    if (Buffer.byteLength(dataBase64) > MAX_GATEWAY_BASE64_BYTES) {
      const approxKiB = Math.round((Buffer.byteLength(dataBase64) * 3) / 4 / 1024);
      return {
        ok: false,
        source: target.source,
        targetLabel: target.targetLabel,
        unavailableReason: `Captured screenshot from ${target.targetLabel} (${approxKiB} KiB) exceeds the inline transfer limit. Update the node agent or request a smaller maxWidth.`,
      };
    }

    // Prefer intrinsic dimensions from the actual returned image bytes as a matched pair so
    // legacy nodes reporting `{ width: maxWidth, height: 0 }` never distort the aspect ratio.
    const parsed = parseDimensionsFromBase64(dataBase64);
    const mimeType: 'image/png' | 'image/jpeg' =
      parsed?.mimeType ??
      (payload.mimeType === 'image/jpeg' || payload.mimeType === 'image/png'
        ? payload.mimeType
        : 'image/png');
    const payloadHasPair =
      typeof payload.width === 'number' &&
      payload.width > 0 &&
      typeof payload.height === 'number' &&
      payload.height > 0;
    const width =
      parsed?.width ?? (payloadHasPair ? Math.round(payload.width as number) : undefined);
    const height =
      parsed?.height ?? (payloadHasPair ? Math.round(payload.height as number) : undefined);

    return {
      ok: true,
      mimeType,
      dataBase64,
      ...(width && height ? { width, height } : {}),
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
