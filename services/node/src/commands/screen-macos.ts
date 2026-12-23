// screen-macos.ts — the shared capture-helper owner: one helper process per machine,
// one session per canonical target (keyed by targetId), a consumer table per session.
// Adds are serialized; v2 slot commands are generation-checked.

import type { ScreenStreamTier } from '@farmslot/protocol';

import { arbitrateTier, hostFocusLedger } from './screen-arbiter.js';
import {
  clearHelloTimer,
  type HelperProcessHandlers,
  killMachineCaptureProc,
  spawnMachineCapture,
  trackRetiringCapture,
} from './screen-helper-process.js';
import {
  type HelperEvent,
  type HelperFrame,
  type HelperGeometry,
  parseHelperEvent,
  parseHelperFrames,
  v1AddCommand,
  v1RemoveCommand,
  v2AddCommand,
  v2ReconfigureCommand,
  v2SlotCommand,
} from './screen-helper-v2.js';
import { screenHooks } from './screen-hooks.js';
import {
  cleanupSink,
  clearIdrThrottle,
  createIdrThrottle,
  emitSourceFrame,
  requestCoalescedIdr,
} from './screen-sinks.js';
import { notifySourceGeneration } from './screen-source-events.js';
import type {
  CaptureSink,
  IdrRequestKind,
  MachineCapture,
  MacWindowSession,
  PendingAdd,
} from './screen-types.js';
import { UntrustedReasons } from './untrusted-reason.js';

let machineCapture: MachineCapture | null = null;

export function currentMachineCapture(): MachineCapture | null {
  if (machineCapture && (machineCapture.disposed || machineCapture.exited)) machineCapture = null;
  return machineCapture;
}

function log(action: string, slotId: string, detail?: string): void {
  console.log(`[screen] ${action} slot=${slotId}${detail ? ` ${detail}` : ''}`);
}

function monotonicUs(): number {
  return Number(process.hrtime.bigint() / 1000n);
}

function writeHelper(mc: MachineCapture, line: string): boolean {
  try {
    mc.proc.stdin?.write(line);
    return true;
  } catch (err) {
    // A closed stdin also raises the stdin 'error' event, which retires the owner.
    log('stdin-write-failed', 'machine', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export function maxTierFor(mc: MachineCapture): ScreenStreamTier {
  return mc.protocol === 2 ? 'focus' : 'grid';
}

// --- stdout ---

function routeFrame(mc: MachineCapture, frame: HelperFrame): void {
  const targetKey = mc.windowIndexToTarget.get(frame.windowIndex);
  const session = targetKey ? mc.sessions.get(targetKey) : undefined;
  if (!session) return;
  if (mc.protocol === 2) {
    // A frame from a superseded slot that reused this index is never delivered.
    if (frame.captureGen !== session.generation) return;
    const moved = frame.geomGen !== session.geomGen;
    session.geomGen = frame.geomGen;
    session.geometryTrusted = frame.geometryTrusted;
    if (moved) notifySourceGeneration(session.targetKey);
  }
  emitSourceFrame(session, session.sinks.values(), {
    payload: frame.payload,
    keyFrame: frame.keyFrame,
    discontinuity: frame.discontinuity,
    ptsUs: mc.protocol === 2 ? frame.ptsUs : monotonicUs(),
  });
}

function onStdout(mc: MachineCapture, chunk: Buffer): void {
  const version = mc.protocol === 2 ? 2 : 1;
  const parsed = parseHelperFrames(
    mc.buffer.length ? Buffer.concat([mc.buffer, chunk]) : chunk,
    version,
  );
  mc.buffer = parsed.rest;
  for (const frame of parsed.frames) {
    if (mc.disposed) return;
    routeFrame(mc, frame);
  }
}

// --- stderr events ---

/** Input is refused on this picture, so the node's log says why. */
function logUntrusted(targetKey: string, { untrustedReason }: HelperGeometry): void {
  if (untrustedReason) console.warn(`[screen] geometry-untrusted ${targetKey} ${untrustedReason}`);
}

function createSession(
  mc: MachineCapture,
  pending: PendingAdd,
  event: HelperEvent & { type: 'added' },
) {
  const untrusted = new UntrustedReasons();
  untrusted.report(event.geomGen ?? 0, event.untrustedReason);
  const session: MacWindowSession = {
    targetKey: pending.targetKey,
    sessionId: `mac-capture-${++mc.nextSessionOrdinal}`,
    selector: pending.selector,
    windowIndex: event.index,
    generation: pending.generation,
    captureGen: pending.generation,
    width: event.width,
    height: event.height,
    geomGen: event.geomGen ?? 0,
    geometryTrusted: event.geometryTrusted ?? pending.selector.pid != null,
    untrusted,
    whyUntrusted: (geomGen) => untrusted.of(geomGen),
    effectiveTier: pending.tier,
    appliedTier: pending.tier,
    sinks: new Map(),
    idr: createIdrThrottle(screenHooks().idrClock),
    disposed: false,
    requestIdr: (kind: IdrRequestKind) => requestSessionIdr(mc, session, kind),
  };
  return session;
}

function onAdded(mc: MachineCapture, event: HelperEvent & { type: 'added' }): void {
  const pending = mc.pendingAdd;
  if (!pending) return;
  if (mc.protocol === 2 && event.generation !== pending.generation) {
    log('added-stale', pending.slotId, `generation=${event.generation} want=${pending.generation}`);
    return;
  }
  mc.pendingAdd = null;
  const session = createSession(mc, pending, event);
  mc.sessions.set(pending.targetKey, session);
  mc.windowIndexToTarget.set(event.index, pending.targetKey);
  log(
    'added',
    pending.key,
    `index=${event.index} gen=${session.generation} ${event.width}x${event.height} tier=${session.effectiveTier} session=${session.sessionId}`,
  );
  logUntrusted(pending.targetKey, event);
  const waiters = pending.waiters.splice(0);
  pending.resolve(session);
  for (const waiter of waiters) waiter.resolve(session);
  if (session.sinks.size === 0) removeSessionWindow(mc, session);
  drainAddQueue(mc);
  stopMachineCaptureIfIdle(mc, 'pending sinks cancelled, no sessions left');
}

function onAddFailed(mc: MachineCapture, event: HelperEvent & { type: 'add_failed' }): void {
  const pending = mc.pendingAdd;
  if (!pending) return;
  if (mc.protocol === 2 && event.generation !== pending.generation) return;
  mc.pendingAdd = null;
  hostFocusLedger.set(pending.targetKey, null);
  log('add-failed', pending.slotId, event.error);
  rejectPendingAdd(pending, new Error(event.error));
  drainAddQueue(mc);
  stopMachineCaptureIfIdle(mc, 'add failed, no sessions left');
}

/** Resolves an index event to its session, rejecting stale generations in v2. */
function sessionForSlot(
  mc: MachineCapture,
  index: number,
  generation: number | null,
): MacWindowSession | undefined {
  const targetKey = mc.windowIndexToTarget.get(index);
  const session = targetKey ? mc.sessions.get(targetKey) : undefined;
  if (!session) return undefined;
  if (mc.protocol === 2 && generation !== session.generation) return undefined;
  return session;
}

function onRemoved(mc: MachineCapture, index: number, generation: number | null): void {
  const session = sessionForSlot(mc, index, generation);
  if (!session) return;
  for (const sink of session.sinks.values()) {
    cleanupSink(sink);
    mc.sinkToTarget.delete(sink.key);
  }
  forgetSession(mc, session);
  log('removed-by-helper', session.targetKey, `index=${index}`);
  stopMachineCaptureIfIdle(mc, 'window removed, no sessions left');
}

function onGeometry(
  mc: MachineCapture,
  event: HelperEvent & { type: 'reconfigured' | 'geometry' },
) {
  const session = sessionForSlot(mc, event.index, event.generation);
  if (!session) return;
  session.width = event.width;
  session.height = event.height;
  if (event.geomGen !== null) session.geomGen = event.geomGen;
  if (event.geometryTrusted !== null) session.geometryTrusted = event.geometryTrusted;
  if (session.untrusted.report(session.geomGen, event.untrustedReason))
    logUntrusted(session.targetKey, event);
  notifySourceGeneration(session.targetKey);
  // Reconfigure commands are serialized per slot, so the ack confirms the requested tier.
  if (event.type === 'reconfigured') session.appliedTier = session.effectiveTier;
  log(event.type, session.targetKey, `${event.width}x${event.height} geomGen=${session.geomGen}`);
}

function onStderrLine(mc: MachineCapture, line: string): void {
  const event = parseHelperEvent(line);
  switch (event.type) {
    case 'added':
      return onAdded(mc, event);
    case 'add_failed':
      return onAddFailed(mc, event);
    case 'removed':
      return onRemoved(mc, event.index, event.generation);
    case 'reconfigured':
    case 'geometry':
      return onGeometry(mc, event);
    case 'reconfigure_failed': {
      const session = sessionForSlot(mc, event.index, event.generation);
      if (!session) return;
      // Two tiers only: a failed switch leaves the encoder on the other one.
      session.effectiveTier = session.effectiveTier === 'focus' ? 'grid' : 'focus';
      hostFocusLedger.set(session.targetKey, session.effectiveTier);
      log('reconfigure-failed', session.targetKey, event.error);
      return;
    }
    case 'hello':
      return;
    case 'error':
      console.log(`[screen] capture-helper: [error ${event.code}] ${event.message}`);
      return;
    case 'log':
      console.log(`[screen] capture-helper: ${event.text}`);
  }
}

// --- owner lifecycle ---

const handlers: HelperProcessHandlers = {
  onStdout,
  onStderrLine,
  onReady: (mc) => drainAddQueue(mc),
  onDead: (mc, detail, error) => terminateMachineCapture(mc, detail, error),
};

export function ensureMachineCapture(): MachineCapture {
  const existing = currentMachineCapture();
  if (existing) return existing;
  machineCapture = spawnMachineCapture(handlers);
  return machineCapture;
}

function rejectPendingAdd(pending: PendingAdd, error: Error): void {
  const waiters = pending.waiters.splice(0);
  pending.reject(error);
  for (const waiter of waiters) waiter.reject(error);
}

export function isMachineCaptureIdle(mc: MachineCapture): boolean {
  return mc.sessions.size === 0 && !mc.pendingAdd && mc.addQueue.length === 0;
}

function disposeMachineCapture(mc: MachineCapture, error = new Error('capture owner disposed')) {
  if (mc.disposed) return;
  mc.disposed = true;
  clearHelloTimer(mc);
  const pending = mc.pendingAdd ? [mc.pendingAdd] : [];
  mc.pendingAdd = null;
  pending.push(...mc.addQueue.splice(0));
  const sessions = Array.from(mc.sessions.values());
  mc.sinkToTarget.clear();
  for (const entry of pending) {
    hostFocusLedger.set(entry.targetKey, null);
    rejectPendingAdd(entry, error);
  }
  for (const session of sessions) {
    forgetSession(mc, session);
    for (const sink of session.sinks.values()) cleanupSink(sink);
    session.sinks.clear();
  }
}

export function terminateMachineCapture(mc: MachineCapture, reason: string, error?: Error): void {
  if (machineCapture === mc) machineCapture = null;
  trackRetiringCapture(mc);
  if (!mc.disposed) log('stop', 'machine', reason);
  disposeMachineCapture(mc, error);
  killMachineCaptureProc(mc);
}

export function stopMachineCaptureIfIdle(mc: MachineCapture, reason: string): boolean {
  if (mc.disposed || !isMachineCaptureIdle(mc)) return false;
  terminateMachineCapture(mc, reason);
  return true;
}

// --- sessions ---

function forgetSession(mc: MachineCapture, session: MacWindowSession): void {
  session.disposed = true;
  clearIdrThrottle(session.idr);
  hostFocusLedger.set(session.targetKey, null);
  if (mc.sessions.get(session.targetKey) === session) mc.sessions.delete(session.targetKey);
  if (mc.windowIndexToTarget.get(session.windowIndex) === session.targetKey) {
    mc.windowIndexToTarget.delete(session.windowIndex);
  }
  notifySourceGeneration(session.targetKey);
}

function removeSessionWindow(mc: MachineCapture, session: MacWindowSession): void {
  forgetSession(mc, session);
  writeHelper(
    mc,
    mc.protocol === 2
      ? v2SlotCommand('remove', session.windowIndex, session.generation)
      : v1RemoveCommand(session.windowIndex),
  );
  log('remove-window', session.targetKey, `index=${session.windowIndex} gen=${session.generation}`);
}

export function requestSessionIdr(
  mc: MachineCapture,
  session: MacWindowSession,
  kind: IdrRequestKind,
): boolean {
  if (mc.protocol !== 2 || session.disposed) return false;
  requestCoalescedIdr(session.idr, kind, () => {
    if (session.disposed || mc.disposed) return;
    writeHelper(mc, v2SlotCommand('idr', session.windowIndex, session.generation));
  });
  return true;
}

/** Re-runs the arbiter and reconfigures the helper slot when the effective tier changes. */
export function applySessionTier(mc: MachineCapture, session: MacWindowSession): void {
  const next = arbitrateTier({
    consumers: Array.from(session.sinks.values(), (sink) => ({
      id: sink.key,
      kind: sink.sinkType,
      requestedTier: sink.requestedTier,
    })),
    currentTier: session.effectiveTier,
    otherFocusTargets: hostFocusLedger.othersAt(session.targetKey),
    maxSupportedTier: maxTierFor(mc),
  });
  hostFocusLedger.set(session.targetKey, next);
  if (next === session.effectiveTier) return;
  log(
    'reconfigure',
    session.targetKey,
    `${session.effectiveTier}->${next} index=${session.windowIndex}`,
  );
  session.effectiveTier = next;
  writeHelper(mc, v2ReconfigureCommand(session.windowIndex, session.generation, next));
}

// A released focus slot may admit a target that was capped to grid.
hostFocusLedger.onRelease(() => {
  const mc = currentMachineCapture();
  if (!mc) return;
  for (const session of Array.from(mc.sessions.values())) applySessionTier(mc, session);
});

export function attachSinkToSession(
  mc: MachineCapture,
  session: MacWindowSession,
  sink: CaptureSink,
): void {
  session.sinks.set(sink.key, sink);
  mc.sinkToTarget.set(sink.key, session.targetKey);
  log('sink-attach', sink.key, `session=${session.sessionId} type=${sink.sinkType}`);
  applySessionTier(mc, session);
  // Late join: never replay a cached frame; ask for a fresh keyframe instead.
  if (sink.sinkType !== 'probe') requestSessionIdr(mc, session, 'explicit');
}

export function detachSinkByKey(mc: MachineCapture, sinkKey: string): void {
  const targetKey = mc.sinkToTarget.get(sinkKey);
  if (!targetKey) return;
  mc.sinkToTarget.delete(sinkKey);
  const session = mc.sessions.get(targetKey);
  if (!session) return;
  const sink = session.sinks.get(sinkKey);
  if (sink) cleanupSink(sink);
  session.sinks.delete(sinkKey);
  log('sink-detach', sinkKey, `session=${session.sessionId}`);
  if (session.sinks.size > 0) {
    applySessionTier(mc, session);
    return;
  }
  removeSessionWindow(mc, session);
  stopMachineCaptureIfIdle(mc, 'no sessions left');
}

/** Serialize adds: only send the next one when the current pending add settles. */
export function drainAddQueue(mc: MachineCapture): void {
  if (mc.disposed || mc.protocol === 'negotiating' || mc.pendingAdd) return;
  const next = mc.addQueue.shift();
  if (!next) return;
  next.tier = maxTierFor(mc) === 'grid' ? 'grid' : next.tier;
  hostFocusLedger.set(next.targetKey, next.tier);
  mc.pendingAdd = next;
  mc.nextGeneration = (mc.nextGeneration + 1) & 0xffff;
  next.generation = mc.nextGeneration;
  const line =
    mc.protocol === 2
      ? v2AddCommand(next.selector, next.generation, next.tier)
      : v1AddCommand(next.selector);
  log('add-window', next.slotId, `${next.targetKey} tier=${next.tier} gen=${next.generation}`);
  if (writeHelper(mc, line)) return;
  mc.pendingAdd = null;
  hostFocusLedger.set(next.targetKey, null);
  rejectPendingAdd(next, new Error('capture-helper stdin write failed'));
  drainAddQueue(mc);
  stopMachineCaptureIfIdle(mc, 'stdin write failed, no sessions left');
}

export function findInFlightAdd(mc: MachineCapture, targetKey: string): PendingAdd | undefined {
  if (mc.pendingAdd?.targetKey === targetKey) return mc.pendingAdd;
  return mc.addQueue.find((entry) => entry.targetKey === targetKey);
}
