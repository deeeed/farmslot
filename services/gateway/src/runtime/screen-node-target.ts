// screen-node-target.ts — Resolve which node owns a screen capture and build its
// `screen.subscribe` parameters (ADR-046: capture is node-owned; the gateway never spawns it).

import {
  type BrowserContextParams,
  parseDirectDevice,
  SCREEN_STREAM_PROTOCOL_VERSION,
  SCREEN_STREAM_TIER_PROFILES,
  type ScreenStreamTier,
  type ScreenSubscribeV2Fields,
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../core/config.js';
import { directSlotDevice } from '../device-control/slot-devices.js';
import { assertDirectDevice } from '../fleet/device-fleet-inventory.js';
import { type ConnectedNode, getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import {
  getSlotLocality,
  NodeTransportUnavailableError,
  sendNodeRequest,
} from '../fleet/node-rpc.js';
import { getActiveResource } from '../fleet/resource-manager.js';
import { getCachedFleet } from '../fleet/state.js';
import { resolveBrowserPid, resolveSlotStreamAsync } from '../methods/stream-resolve.js';

// Resource id used by chromium/browser resources across projects. Matches the
// key in project.json `resources.browser` — the sticky pointer is keyed by the
// same id the node uses for pid-file watching.
export const BROWSER_RESOURCE_ID = 'browser';

// Prefer the sticky pointer maintained by resource-manager so relaunches swap
// the pid without dropping the stream session. Falls back to the subscribe-time
// capture when no pointer is active yet.
function stickyBrowserPid(slotId: string, fallback: number | null): number | null {
  const ptr = getActiveResource(slotId, BROWSER_RESOURCE_ID);
  if (ptr && ptr.pid > 0) return ptr.pid;
  return fallback;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function resolveCapturePlatform(
  slotPlatform: string,
  platformOverride?: string,
  resourceId?: string,
): string {
  if (platformOverride) return platformOverride;
  if (resourceId === 'browser' || resourceId === 'browser-cdp') {
    return slotPlatform === 'chrome-extension' ? 'chrome-extension' : 'web';
  }
  if (resourceId === 'ios-sim') return 'ios';
  if (resourceId === 'android-device' || resourceId === 'android-emu') return 'android';
  return slotPlatform;
}

function slotPlatform(slotId: string): string {
  return getCachedFleet()?.slots.find((s) => s.slot === slotId)?.platform ?? 'ios';
}

export function isBrowserPlatform(platform: string): boolean {
  return platform === 'chrome-extension' || platform === 'web';
}

/** Resolve repo/runtimeDir/cdpPort for a chrome-extension/web slot, plus read the remote browser PID.
 *  Returns empty context when the slot isn't found or isn't browser-based. */
export async function resolveBrowserContext(
  node: ConnectedNode,
  slotId: string,
): Promise<BrowserContextParams> {
  let repo: string | undefined;
  let runtimeDir: string | undefined;
  let cdpPort: number | undefined;
  try {
    const sv = await loadSlotVars(slotId);
    repo = sv.remoteRepo;
    const pv = await loadProjectVars(sv.projectName);
    runtimeDir = pv.runtimeDir;
    const rawPort = sv.resourceVars.cdp_port;
    if (rawPort) {
      const parsed = parseInt(rawPort, 10);
      if (!isNaN(parsed)) cdpPort = parsed;
    }
  } catch (err) {
    // A slot without resolvable vars still streams; the node then matches the browser by pid only.
    console.warn(`[screen] browser context partial for ${slotId}: ${errorText(err)}`);
  }

  let browserPid: number | null = null;
  if (repo && runtimeDir) {
    try {
      const dir = `${repo}/${runtimeDir}`;
      const cmd = `cat "${dir}/chromium.pid" 2>/dev/null || { BPID=$(cat "${dir}/browser.pid" 2>/dev/null) && [ -n "$BPID" ] && CPID=$(pgrep -P "$BPID" 2>/dev/null | while read p; do ps -p "$p" -o comm= 2>/dev/null | grep -qi chrom && echo "$p" && break; done) && [ -n "$CPID" ] && echo "$CPID" || echo "$BPID"; }`;
      const result = (await sendNodeRequest(node, 'exec', { cmd, timeout: 3000 })) as {
        stdout: string;
        exitCode: number;
      };
      if (result.exitCode === 0 && result.stdout?.trim()) {
        const pid = parseInt(result.stdout.trim(), 10);
        if (!isNaN(pid)) browserPid = pid;
      }
    } catch (err) {
      // The sticky resource pointer or the node's own pid lookup can still supply the pid.
      console.warn(`[screen] browser pid probe failed for ${slotId}: ${errorText(err)}`);
    }
  }
  return { browserPid, cdpPort, repo, runtimeDir };
}

/** What the gateway sends a node's `screen.subscribe` (v1 fields + browser context + v2 fields). */
export interface NodeScreenSubscribeRequest extends ScreenSubscribeV2Fields, BrowserContextParams {
  slotId: string;
  platform: string;
  resourceId?: string;
  frameKey: string;
  maxFps?: number;
  maxSize?: number;
  windowAppName?: string;
  iosWindowName?: string;
  androidSerial?: string;
}

/** Session key shared by the gateway session map and the node's frameKey. */
export function screenSessionKey(
  slotId: string,
  resourceId: string | undefined,
  platformOverride: string | undefined,
): string {
  return `${slotId}:${resourceId ?? resolveCapturePlatform(slotPlatform(slotId), platformOverride, resourceId)}`;
}

export interface ScreenCaptureTarget {
  key: string;
  platform: string;
  machine: string;
  node: ConnectedNode;
}

/** The connected node that owns capture for this slot, or a clear error: the gateway has no
 *  direct capture path (ADR-046 removed the adb screenrecord / SSH spawn fallback). */
export async function resolveScreenCaptureTarget(
  slotId: string,
  resourceId: string | undefined,
  platformOverride: string | undefined,
): Promise<ScreenCaptureTarget> {
  const platform =
    parseDirectDevice(slotId, resourceId)?.platform ??
    resolveCapturePlatform(slotPlatform(slotId), platformOverride, resourceId);
  const key = screenSessionKey(slotId, resourceId, platformOverride);
  const direct = directSlotDevice({ slotId, resourceId });
  if (direct) await assertDirectDevice(direct);
  let machine: string | undefined = direct?.machine;
  let localityError = '';
  try {
    machine ??= (await getSlotLocality(slotId)).machine;
  } catch (err) {
    localityError = `: ${errorText(err)}`;
  }
  const node = machine ? getNode(machine) : undefined;
  if (machine && node) return { key, platform, machine, node };
  if (machine && usesNodeLink(machine)) {
    throw new NodeTransportUnavailableError(
      machine,
      'not-connected',
      'Configured capture node is offline; SSH fallback is not automatic.',
    );
  }
  throw new Error(
    machine
      ? `Screen capture for ${slotId} needs the node agent on ${machine}, which is not connected; start it so capture routes through the node (the gateway no longer spawns adb or SSH capture)`
      : `Screen capture for ${slotId} has no owning node${localityError}`,
  );
}

/** v1 `screen.subscribe` fields for a target (pid lookups go to the owning node). */
export async function buildNodeScreenParams(
  node: ConnectedNode,
  slotId: string,
  resourceId: string | undefined,
  platform: string,
  frameKey: string,
): Promise<NodeScreenSubscribeRequest> {
  const direct = parseDirectDevice(slotId, resourceId);
  if (direct) {
    const { value } = direct.identity;
    const named = platform === 'ios' ? { iosWindowName: value } : { androidSerial: value };
    return { slotId, resourceId, frameKey, platform, ...named, browserPid: null };
  }
  const devInfo = await resolveSlotStreamAsync(slotId, resourceId);
  let ctx: BrowserContextParams = { browserPid: null };
  let browserPid: number | null;
  if (isBrowserPlatform(platform)) {
    ctx = await resolveBrowserContext(node, slotId);
    browserPid = stickyBrowserPid(slotId, ctx.browserPid ?? null);
  } else {
    browserPid = stickyBrowserPid(slotId, await resolveBrowserPid(slotId));
  }
  return {
    slotId,
    resourceId,
    frameKey,
    platform,
    iosWindowName: platform === 'ios' ? devInfo.iosWindowName : undefined,
    androidSerial: platform === 'android' ? devInfo.androidSerial : undefined,
    browserPid,
    cdpPort: ctx.cdpPort,
    repo: ctx.repo,
    runtimeDir: ctx.runtimeDir,
  };
}

/** Full v2 `screen.subscribe` request: one consumer per gateway session (consumerId = frameKey),
 *  tier profile as maxFps/maxSize so a v1 node still captures at the right rate. */
export function nodeScreenSubscribeParams(
  node: ConnectedNode,
  base: NodeScreenSubscribeRequest,
  tier: ScreenStreamTier,
): NodeScreenSubscribeRequest {
  const profile = SCREEN_STREAM_TIER_PROFILES[tier];
  return {
    ...base,
    // The node picks its Xcode's viewer. One that cannot needs the app name to open a missing
    // window and to ignore other apps' windows. Decided per send: the node may be replaced.
    windowAppName:
      base.platform === 'ios' && !node.resolvesSimulatorViewer ? 'Simulator' : undefined,
    maxFps: profile.maxFps,
    maxSize: profile.maxSize,
    protocolVersion: SCREEN_STREAM_PROTOCOL_VERSION,
    consumerId: base.frameKey,
    tier,
  };
}
