// screen-session.ts — One node-owned capture session per (slot, resource), multicast to viewers.
// The node captures (ADR-046); the gateway arbitrates tiers (ADR-081 §3.1), relays 0xAE/0xAF
// node frames, and hands each viewer its own keyframe-gated, backpressured feed (§3.4).

import {
  directDeviceMachine,
  maxScreenStreamTier,
  Methods,
  type NodeFrameV2,
  type ResourceRelaunchedPayload,
  SCREEN_STREAM_FOCUS_CAP_PER_VIEWER,
  type ScreenRequestIdrParams,
  type ScreenStreamTier,
  type ScreenSubscribeResult,
  type StreamTierChangedPayload,
} from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { onResourceRelaunched } from '../fleet/resource-manager.js';
import { slotMachine } from '../fleet/slot-storage.js';
import { getCachedFleet } from '../fleet/state.js';

import {
  admitDirectCapture,
  guardDirectCapture,
  releaseDirectCapture,
} from './direct-capture-guard.js';
import { GopCache } from './screen-gop-cache.js';
import {
  BROWSER_RESOURCE_ID,
  buildNodeScreenParams,
  isBrowserPlatform,
  nodeScreenSubscribeParams,
  type NodeScreenSubscribeRequest,
  resolveBrowserContext,
  resolveScreenCaptureTarget,
  screenSessionKey,
} from './screen-node-target.js';
import {
  admitScreenSubscriber,
  BROWSER_IDR_MIN_INTERVAL_MS,
  createScreenSubscriber,
  disposeScreenSubscriber,
  KeyframeRequestCoalescer,
  type ScreenFrame,
  type ScreenFrameHandler,
  type ScreenSocket,
  type ScreenSubscriber,
  WS_OPEN,
} from './screen-subscribers.js';

export { resolveCapturePlatform } from './screen-node-target.js';
export type { ScreenFrame, ScreenFrameHandler, ScreenSocket } from './screen-subscribers.js';

interface ScreenSession {
  ownerRunId?: string | null;
  sessionKey: string;
  slotId: string;
  platform: string;
  resourceId?: string;
  machine: string;
  id: number;
  width: number;
  height: number;
  subscribers: Map<ScreenFrameHandler, ScreenSubscriber>;
  nodeParams: NodeScreenSubscribeRequest;
  /** 2 when the node emits 0xAE for this session, 1 for a legacy 0xAF node. */
  nodeProtocolVersion: 1 | 2;
  /** Tier last acknowledged by the node, and the tier its single encoder actually runs. */
  nodeTier: ScreenStreamTier;
  streamTier: ScreenStreamTier;
  /** Set once a v2 frame confirmed the tier; until then the node's subscribe reply seeds it. */
  tierConfirmedInBand: boolean;
  captureGen: number;
  tierSync: Promise<void> | null;
  keyframes: KeyframeRequestCoalescer;
  /** null until the node answers a keyframe request; false → late joiners replay `gop`. */
  idrSupported: boolean | null;
  gop: GopCache;
  /** Gateway-assigned header fields for frames lifted from v1 (0xAF) nodes. */
  legacySeq: number;
  legacyGeomGen: number;
}

const sessions = new Map<string, ScreenSession>();
const startingSessions = new Map<string, Promise<ScreenSession>>();
const handlerSessions = new Map<ScreenFrameHandler, string>();
const identityWarnedAt = new Map<string, number>();
let nextId = 0;
let reaperTimer: ReturnType<typeof setInterval> | null = null;

const NODE_SCREEN_SUBSCRIBE_TIMEOUT_MS = 60_000;
const NODE_SCREEN_SUBSCRIBE_RETRY_DELAY_MS = 1_000;
const IDENTITY_WARN_INTERVAL_MS = 10_000;

function log(action: string, sessionKey: string, detail?: string) {
  const parts = [`[screen] ${action} slot=${sessionKey}`];
  if (detail) parts.push(detail);
  const ss = sessions.get(sessionKey);
  if (ss) parts.push(`id=${ss.id} viewers=${ss.subscribers.size} machine=${ss.machine}`);
  console.log(parts.join(' '));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function monotonicUs(): number {
  return Number(process.hrtime.bigint() / 1000n);
}

function isScreenSubscribeResult(value: unknown): value is ScreenSubscribeResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'protocolVersion' in value &&
    'effectiveTier' in value
  );
}

function applyNodeResult(ss: ScreenSession, tier: ScreenStreamTier, result: unknown): void {
  ss.nodeTier = tier;
  if (isScreenSubscribeResult(result) && result.protocolVersion === 2) {
    ss.nodeProtocolVersion = 2;
    // Later replies name the tier the node is switching to; once frames flow, the applied tier
    // arrives in-band (focusTier bit), the single point that updates every viewer.
    if (!ss.tierConfirmedInBand) ss.streamTier = result.effectiveTier;
    ss.captureGen = result.captureGen;
    if (result.width > 0) ss.width = result.width;
    if (result.height > 0) ss.height = result.height;
    return;
  }
  // A v1 node captures at the maxFps/maxSize of the requested tier and emits 0xAF.
  ss.nodeProtocolVersion = 1;
  ss.streamTier = tier;
}

async function sendNodeSubscribe(ss: ScreenSession, tier: ScreenStreamTier): Promise<void> {
  const node = getNode(ss.machine);
  if (!node) throw new Error(`capture node ${ss.machine} is not connected`);
  const result = await sendNodeRequest(
    node,
    Methods.SCREEN_SUBSCRIBE,
    nodeScreenSubscribeParams(node, ss.nodeParams, tier),
    { timeout: NODE_SCREEN_SUBSCRIBE_TIMEOUT_MS },
  );
  applyNodeResult(ss, tier, result);
}

function desiredTier(ss: ScreenSession): ScreenStreamTier {
  return maxScreenStreamTier([...ss.subscribers.values()].map((sub) => sub.effectiveTier));
}

/** Re-send the idempotent node upsert until the node runs the viewers' aggregate tier. */
function syncSessionTier(ss: ScreenSession): Promise<void> {
  ss.tierSync ??= (async () => {
    try {
      while (
        sessions.get(ss.sessionKey) === ss &&
        ss.subscribers.size > 0 &&
        desiredTier(ss) !== ss.nodeTier
      ) {
        const tier = desiredTier(ss);
        try {
          await sendNodeSubscribe(ss, tier);
          log('tier', ss.sessionKey, `tier=${tier} effective=${ss.streamTier}`);
        } catch (err) {
          // The capture keeps running at its previous tier; the next viewer change retries.
          log('tier-fail', ss.sessionKey, `tier=${tier} ${errorText(err)}`);
          return;
        }
      }
    } finally {
      ss.tierSync = null;
    }
  })();
  return ss.tierSync;
}

function requestNodeKeyframe(ss: ScreenSession): void {
  // A v1 node has no screen.requestIdr: its viewers replay the cached GOP instead.
  if (ss.nodeProtocolVersion < 2) ss.idrSupported = false;
  if (ss.nodeProtocolVersion < 2 || sessions.get(ss.sessionKey) !== ss) return;
  const node = getNode(ss.machine);
  if (!node) return;
  const params: ScreenRequestIdrParams = {
    slotId: ss.slotId,
    platform: ss.platform,
    ...(ss.resourceId ? { resourceId: ss.resourceId } : {}),
    frameKey: ss.sessionKey,
    captureGen: ss.captureGen,
  };
  sendNodeRequest(node, Methods.SCREEN_REQUEST_IDR, params).then(
    (result) => {
      const reply = result as { supported?: boolean; reason?: string } | undefined;
      ss.idrSupported = reply?.supported !== false;
      if (ss.idrSupported) ss.gop.clear();
      else log('idr-unsupported', ss.sessionKey, reply?.reason);
    },
    // A keyframe request is advisory: the next periodic keyframe still unblocks the viewers.
    (err: unknown) => log('idr-request-failed', ss.sessionKey, errorText(err)),
  );
}

async function startSession(
  slotId: string,
  resourceId: string | undefined,
  platformOverride: string | undefined,
  tier: ScreenStreamTier,
): Promise<ScreenSession> {
  const target = await resolveScreenCaptureTarget(slotId, resourceId, platformOverride);
  const nodeParams = await buildNodeScreenParams(
    target.node,
    slotId,
    resourceId,
    target.platform,
    target.key,
  );
  const ss: ScreenSession = {
    ownerRunId: getCachedFleet()?.slots.find((slot) => slot.slot === slotId)?.currentRunId,
    sessionKey: target.key,
    slotId,
    platform: target.platform,
    resourceId,
    machine: target.machine,
    id: ++nextId,
    width: 0,
    height: 0,
    subscribers: new Map(),
    nodeParams,
    nodeProtocolVersion: 1,
    nodeTier: tier,
    streamTier: tier,
    tierConfirmedInBand: false,
    captureGen: 0,
    tierSync: null,
    keyframes: new KeyframeRequestCoalescer(() => requestNodeKeyframe(ss)),
    idrSupported: null,
    gop: new GopCache(),
    legacySeq: 0,
    legacyGeomGen: 0,
  };
  log('node-mediated', target.key, `machine=${target.machine} browserPid=${nodeParams.browserPid}`);
  try {
    await sendNodeSubscribe(ss, tier);
  } catch (err) {
    // An uncertain pilot admission is reconciled, never repeated automatically.
    if (usesNodeLink(target.machine) || !errorText(err).includes('timeout')) throw err;
    log('node-mediated-retry', target.key, errorText(err));
    await new Promise((resolve) => setTimeout(resolve, NODE_SCREEN_SUBSCRIBE_RETRY_DELAY_MS));
    await sendNodeSubscribe(ss, tier);
  }
  sessions.set(target.key, ss);
  return ss;
}

/** A device no slot owns stays on its own machine; a slot is where the pools place it. */
const captureMachine = (slotId: string) => directDeviceMachine(slotId) ?? slotMachine(slotId);

async function sessionFor(
  slotId: string,
  resourceId: string | undefined,
  platformOverride: string | undefined,
  tier: ScreenStreamTier,
  retried = false,
): Promise<ScreenSession> {
  const key = screenSessionKey(slotId, resourceId, platformOverride);
  let pending = sessions.get(key) ?? startingSessions.get(key);
  if (!pending) {
    pending = startSession(slotId, resourceId, platformOverride, tier);
    startingSessions.set(key, pending);
  }
  let ss: ScreenSession;
  try {
    ss = await pending;
  } finally {
    if (startingSessions.get(key) === pending) startingSessions.delete(key);
  }
  if (retried || captureMachine(slotId) === ss.machine) return ss;
  // The pools moved the slot, perhaps while the session started: its new machine needs its own.
  if (sessions.get(key) === ss) killSession(key);
  return sessionFor(slotId, resourceId, platformOverride, tier, true);
}

function tierPayload(ss: ScreenSession, sub: ScreenSubscriber): StreamTierChangedPayload {
  return {
    slotId: ss.slotId,
    ...(ss.resourceId ? { resourceId: ss.resourceId } : {}),
    platform: ss.platform,
    requestedTier: sub.requestedTier,
    effectiveTier: ss.streamTier,
  };
}

/** Per-viewer focus cap (ADR-081 §3.1): a newer focus pane on the same socket demotes the older
 *  ones to grid, re-arbitrates their sessions, and tells the viewer. */
function enforceViewerFocusCap(ws: ScreenSocket, keep: ScreenSubscriber): void {
  const others: Array<{ ss: ScreenSession; sub: ScreenSubscriber }> = [];
  for (const ss of sessions.values()) {
    for (const sub of ss.subscribers.values()) {
      if (sub !== keep && sub.ws === ws && sub.effectiveTier === 'focus') others.push({ ss, sub });
    }
  }
  const demote = others.slice(
    0,
    Math.max(0, others.length - (SCREEN_STREAM_FOCUS_CAP_PER_VIEWER - 1)),
  );
  for (const { ss, sub } of demote) {
    sub.effectiveTier = 'grid';
    void syncSessionTier(ss).then(() => sub.notifyTierChanged?.(tierPayload(ss, sub)));
  }
}

export interface ScreenSubscribeRequest {
  slotId: string;
  resourceId?: string;
  platform?: string;
  ws: ScreenSocket;
  resourceIndex: number;
  protocolVersion?: number;
  tier?: ScreenStreamTier;
  notifyTierChanged?: (payload: StreamTierChangedPayload) => void;
}

export interface ScreenSubscription {
  handler: ScreenFrameHandler;
  sessionKey: string;
  protocolVersion: 1 | 2;
  requestedTier: ScreenStreamTier;
  effectiveTier: ScreenStreamTier;
}

/** Attach a viewer. Frames stay gated until `admitScreenSubscription` (after the response). */
export async function subscribeScreen(req: ScreenSubscribeRequest): Promise<ScreenSubscription> {
  const requestedTier = req.tier ?? 'grid';
  const direct = await admitDirectCapture(req.slotId, req.resourceId);
  const ss = await sessionFor(req.slotId, req.resourceId, req.platform, requestedTier);
  const sub = createScreenSubscriber(
    {
      ws: req.ws,
      resourceIndex: req.resourceIndex,
      protocolVersion: req.protocolVersion === 2 ? 2 : 1,
      requestedTier,
      notifyTierChanged: req.notifyTierChanged,
    },
    {
      streamTier: () => ss.streamTier,
      requestKeyframe: () => recoverViewer(ss, sub),
    },
  );
  ss.subscribers.set(sub.handler, sub);
  handlerSessions.set(sub.handler, ss.sessionKey);
  if (direct) guardDirectCapture(ss.sessionKey, direct, () => killSession(ss.sessionKey));
  log('subscribe', ss.sessionKey, `v${sub.protocolVersion} tier=${requestedTier}`);
  return applyViewerTier(ss, sub, requestedTier);
}

/** Admit `tier` for the viewer (per-socket focus cap first), then bring the node to the session's
 *  aggregate tier with one idempotent upsert. */
async function applyViewerTier(
  ss: ScreenSession,
  sub: ScreenSubscriber,
  tier: ScreenStreamTier,
): Promise<ScreenSubscription> {
  sub.requestedTier = tier;
  sub.effectiveTier = tier;
  if (tier === 'focus') enforceViewerFocusCap(sub.ws, sub);
  if (desiredTier(ss) !== ss.nodeTier) await syncSessionTier(ss);
  return {
    handler: sub.handler,
    sessionKey: ss.sessionKey,
    protocolVersion: sub.protocolVersion,
    requestedTier: tier,
    effectiveTier: ss.streamTier,
  };
}

/** Re-subscribe of a live viewer (same socket + feed): change its tier in place — same handler,
 *  same resourceIndex, capture untouched. Undefined when the viewer is no longer attached. */
export async function retierScreenSubscription(
  handler: ScreenFrameHandler,
  tier: ScreenStreamTier,
  notifyTierChanged?: (payload: StreamTierChangedPayload) => void,
): Promise<ScreenSubscription | undefined> {
  const found = subscriberFor(handler);
  if (!found) return undefined;
  if (notifyTierChanged) found.sub.notifyTierChanged = notifyTierChanged;
  log('retier', found.ss.sessionKey, `tier=${tier}`);
  return applyViewerTier(found.ss, found.sub, tier);
}

/** Replay the cached chain to a viewer waiting for a keyframe. Deferred so a frame being emitted
 *  right now (already in the cache) is not delivered twice; skipped if a keyframe arrived since. */
function replayGop(ss: ScreenSession, sub: ScreenSubscriber): void {
  queueMicrotask(() => {
    if (!sub.awaitingKeyframe || ss.subscribers.get(sub.handler) !== sub) return;
    for (const frame of ss.gop.replay()) sub.handler(frame);
  });
}

/** A viewer needs a fresh decodable start (Hop 3 drain, browser request). */
function recoverViewer(ss: ScreenSession, sub: ScreenSubscriber): void {
  sub.awaitingKeyframe = true;
  if (ss.idrSupported === false) replayGop(ss, sub);
  else ss.keyframes.request();
}

function subscriberFor(
  handler: ScreenFrameHandler,
): { ss: ScreenSession; sub: ScreenSubscriber } | undefined {
  const key = handlerSessions.get(handler);
  const ss = key ? sessions.get(key) : undefined;
  const sub = ss?.subscribers.get(handler);
  return ss && sub ? { ss, sub } : undefined;
}

/** The `stream.subscribe` response left the socket: let frames flow and fetch a fresh keyframe.
 *  A repeat subscribe on an admitted viewer re-bootstraps unless it is a tier-only change, since
 *  the browser may have replaced its decoder (pause/resume while the first subscribe was pending). */
export function admitScreenSubscription(handler: ScreenFrameHandler, bootstrap = true): void {
  const found = subscriberFor(handler);
  if (!found) return;
  if (found.sub.admitted) {
    if (bootstrap) recoverViewer(found.ss, found.sub);
    return;
  }
  admitScreenSubscriber(found.sub);
  // Sources without on-demand IDR (passive Android, v1 nodes) bootstrap from the cached chain.
  if (found.ss.idrSupported === false) {
    for (const frame of found.ss.gop.replay()) found.sub.handler(frame);
  }
  found.ss.keyframes.request();
}

/** Browser `stream.requestIdr`: at most one per second per (socket, session). */
export function requestViewerKeyframe(handler: ScreenFrameHandler): boolean {
  const found = subscriberFor(handler);
  if (!found) throw new Error('No active screen stream for this viewer');
  const now = performance.now();
  if (now - found.sub.lastBrowserIdrAt < BROWSER_IDR_MIN_INTERVAL_MS) return false;
  found.sub.lastBrowserIdrAt = now;
  recoverViewer(found.ss, found.sub);
  return true;
}

function removeSubscriber(ss: ScreenSession, handler: ScreenFrameHandler): void {
  const sub = ss.subscribers.get(handler);
  if (sub) disposeScreenSubscriber(sub);
  ss.subscribers.delete(handler);
  handlerSessions.delete(handler);
}

export function unsubscribeScreen(handler: ScreenFrameHandler): void {
  const key = handlerSessions.get(handler);
  const ss = key ? sessions.get(key) : undefined;
  handlerSessions.delete(handler);
  if (!ss) return;
  removeSubscriber(ss, handler);
  log('unsubscribe', ss.sessionKey);
  if (ss.subscribers.size === 0) killSession(ss.sessionKey);
  else void syncSessionTier(ss);
}

function emitFrame(ss: ScreenSession, frame: ScreenFrame): void {
  // IDR-capable sources answer late joiners on demand; only the others keep a GOP.
  if (ss.idrSupported !== true) ss.gop.push(frame);
  for (const [handler, sub] of [...ss.subscribers]) {
    try {
      sub.handler(frame);
    } catch (error) {
      // A throwing subscriber is already unusable for future frames. Drop only
      // that handler so one dead WebSocket/client cannot break the stream for
      // other subscribers.
      removeSubscriber(ss, handler);
      console.warn(`[screen] dropping failing subscriber slot=${ss.sessionKey}: ${String(error)}`);
    }
  }
  if (ss.subscribers.size === 0) killSession(ss.sessionKey);
}

function killSession(key: string): void {
  const ss = sessions.get(key);
  if (!ss) return;
  log('kill', key);
  sessions.delete(key);
  releaseDirectCapture(key);
  ss.keyframes.dispose();
  for (const handler of [...ss.subscribers.keys()]) removeSubscriber(ss, handler);
  const node = getNode(ss.machine);
  if (!node) return;
  // Best-effort remote cleanup: the local session is already removed, and a
  // failed unsubscribe only leaves the node stream to expire via node/socket
  // lifecycle cleanup rather than blocking gateway teardown.
  void sendNodeRequest(node, Methods.SCREEN_UNSUBSCRIBE, {
    slotId: ss.slotId,
    ...(ss.resourceId ? { resourceId: ss.resourceId } : {}),
    platform: ss.platform,
    frameKey: ss.sessionKey,
    consumerId: ss.sessionKey,
  }).catch((error: unknown) => {
    console.warn(
      `[screen] remote unsubscribe failed slot=${ss.slotId} machine=${ss.machine}: ${String(error)}`,
    );
  });
}

export function killSlotScreenSessions(slotId: string, ownerRunId?: string): void {
  for (const [key, ss] of sessions) {
    if (key.startsWith(slotId + ':') && (ownerRunId === undefined || ss.ownerRunId === ownerRunId))
      killSession(key);
  }
}

export function hasScreenSession(key: string): boolean {
  const ss = sessions.get(key);
  return !!ss && ss.subscribers.size > 0;
}

/** True when `source` is the socket of the node registered for the session's machine, and the pools
 *  still place the slot there. */
function fromOwningNode(ss: ScreenSession, source: unknown, envelope: string): boolean {
  if (getNode(ss.machine)?.ws === source && captureMachine(ss.slotId) === ss.machine) return true;
  const now = Date.now();
  if (now - (identityWarnedAt.get(ss.sessionKey) ?? 0) > IDENTITY_WARN_INTERVAL_MS) {
    identityWarnedAt.set(ss.sessionKey, now);
    console.warn(
      `[screen] dropped ${envelope} frame for ${ss.sessionKey}: sender is not the node for its slot (${ss.machine})`,
    );
  }
  return false;
}

/** Ingest a v1 (0xAF) node frame from `source`. Only the owning node of a session that negotiated
 *  v1 may feed it. Resource-qualified keys (`slotId:resourceId`) match only that session; legacy
 *  bare `slotId` frames fan out across the slot's v1 sessions only. */
export function ingestNodeFrame(
  frameKey: string,
  payload: Uint8Array,
  keyFrame: boolean,
  width: number,
  height: number,
  source: unknown,
): void {
  const exact = sessions.get(frameKey);
  const targets = exact
    ? [exact]
    : frameKey.includes(':')
      ? []
      : [...sessions].filter(([key]) => key.startsWith(frameKey + ':')).map(([, ss]) => ss);
  for (const ss of targets) {
    if (ss.nodeProtocolVersion !== 1 || !fromOwningNode(ss, source, '0xAF')) continue;
    emitFrame(ss, liftLegacyFrame(ss, payload, keyFrame, width, height));
  }
}

/** Gateway-assigned seq, geometry generation and monotonic µs pts for a v1 node frame. */
function liftLegacyFrame(
  ss: ScreenSession,
  payload: Uint8Array,
  keyFrame: boolean,
  width: number,
  height: number,
): ScreenFrame {
  if ((width > 0 && width !== ss.width) || (height > 0 && height !== ss.height)) {
    ss.legacyGeomGen = (ss.legacyGeomGen + 1) & 0xffff;
  }
  if (width > 0) ss.width = width;
  if (height > 0) ss.height = height;
  ss.legacySeq = (ss.legacySeq + 1) & 0xffff;
  return {
    payload,
    keyFrame,
    discontinuity: false,
    geometryTrusted: false,
    captureGen: 0,
    geomGen: ss.legacyGeomGen,
    seq: ss.legacySeq,
    width: ss.width,
    height: ss.height,
    capturePtsUs: monotonicUs(),
  };
}

/** Ingest a v2 (0xAE) node frame from `source`, the sending node's socket. Only the node registered
 *  for the session's machine may feed it; v2 frames never fan out by bare slot id. */
export function ingestNodeFrameV2(frame: NodeFrameV2, source: unknown): void {
  const ss = sessions.get(frame.frameKey);
  if (!ss || !fromOwningNode(ss, source, '0xAE')) return;
  ss.captureGen = frame.captureGen;
  noteInBandTier(ss, frame.focusTier ? 'focus' : 'grid');
  if (frame.width > 0) ss.width = frame.width;
  if (frame.height > 0) ss.height = frame.height;
  emitFrame(ss, frame);
}

/** The node re-tiered the source on its own (recording release, host-cap re-promotion): the
 *  frames say so. Resize the Hop 3 ceilings and tell every viewer. */
function noteInBandTier(ss: ScreenSession, tier: ScreenStreamTier): void {
  ss.tierConfirmedInBand = true;
  if (tier === ss.streamTier) return;
  log('tier-in-band', ss.sessionKey, `${ss.streamTier}->${tier}`);
  ss.streamTier = tier;
  for (const sub of ss.subscribers.values()) sub.notifyTierChanged?.(tierPayload(ss, sub));
}

/** Reap viewers whose WebSocket is no longer open */
function reapDeadHandlers(): void {
  let reaped = 0;
  for (const [key, ss] of sessions) {
    for (const [handler, sub] of [...ss.subscribers]) {
      if (sub.ws.readyState !== WS_OPEN) {
        removeSubscriber(ss, handler);
        reaped++;
      }
    }
    if (ss.subscribers.size === 0) killSession(key);
  }
  if (reaped > 0) {
    console.log(`[screen] reaper: cleaned ${reaped} dead handler(s)`);
  }
}

export function startScreenReaper(): void {
  if (reaperTimer) return;
  reaperTimer = setInterval(reapDeadHandlers, 30_000);
  reaperTimer.unref();
}

export function stopScreenReaper(): void {
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

/** Clean up all node-mediated sessions for a disconnected machine.
 *  Sessions with active viewers are kept alive — they'll be re-subscribed on reconnect. */
export function cleanupAgentScreenSessions(machine: string): void {
  for (const [key, ss] of sessions) {
    if (ss.machine !== machine) continue;
    if (ss.subscribers.size === 0) {
      sessions.delete(key);
      ss.keyframes.dispose();
      log('node-cleanup', key, `machine=${machine}`);
    } else {
      log('node-paused', key, `(kept for reconnect)`);
    }
  }
}

/** Re-issue `screen.subscribe` for active browser-class sessions whose pid
 *  just changed. Without this, the node keeps capturing the old (now-dead)
 *  Chromium process until the viewer reconnects. The node upserts the same
 *  consumer and restarts the capture for the new pid. */
async function rebindBrowserSessions(payload: ResourceRelaunchedPayload): Promise<void> {
  const { slotId, resourceId, newPid } = payload;
  if (resourceId !== BROWSER_RESOURCE_ID) return;
  if (newPid <= 0) return;

  for (const [key, ss] of sessions) {
    if (ss.slotId !== slotId || ss.resourceId !== resourceId) continue;
    if (!isBrowserPlatform(ss.platform)) continue;
    const node = getNode(ss.machine);
    if (!node) continue;

    try {
      const ctx = await resolveBrowserContext(node, slotId);
      log('node-rebind', key, `oldPid=${payload.oldPid} newPid=${newPid}`);
      ss.nodeParams = { ...ss.nodeParams, ...ctx, browserPid: newPid };
      for (const sub of ss.subscribers.values()) sub.awaitingKeyframe = true;
      await sendNodeSubscribe(ss, desiredTier(ss));
    } catch (err) {
      log('node-rebind-fail', key, errorText(err));
    }
  }
}

let relaunchUnsubscribe: (() => void) | null = null;

/** Register a listener so capture sessions rebind to a fresh pid the instant
 *  resource-manager sees a relaunch. Call once during server startup. */
export function startScreenRelaunchWatcher(): void {
  if (relaunchUnsubscribe) return;
  relaunchUnsubscribe = onResourceRelaunched((payload) => {
    rebindBrowserSessions(payload).catch((err) => {
      console.warn(`[screen] relaunch rebind error: ${(err as Error).message}`);
    });
  });
}

export function stopScreenRelaunchWatcher(): void {
  if (relaunchUnsubscribe) {
    relaunchUnsubscribe();
    relaunchUnsubscribe = null;
  }
}

/** Re-subscribe node-mediated screen sessions after a node reconnects.
 *  The new capture starts on a keyframe; viewers wait for it rather than decode across the gap. */
export async function resubscribeAgentScreenSessions(machine: string): Promise<void> {
  const node = getNode(machine);
  if (!node) return;

  for (const [key, ss] of sessions) {
    if (ss.machine !== machine) continue;
    for (const [handler, sub] of [...ss.subscribers]) {
      if (sub.ws.readyState !== WS_OPEN) removeSubscriber(ss, handler);
      else sub.awaitingKeyframe = true;
    }
    if (ss.subscribers.size === 0) {
      sessions.delete(key);
      ss.keyframes.dispose();
      continue;
    }
    try {
      ss.nodeParams = await buildNodeScreenParams(node, ss.slotId, ss.resourceId, ss.platform, key);
      log('node-resub', key, `browserPid=${ss.nodeParams.browserPid}`);
      await sendNodeSubscribe(ss, desiredTier(ss));
    } catch (err) {
      log('node-resub-fail', key, errorText(err));
    }
  }
}
