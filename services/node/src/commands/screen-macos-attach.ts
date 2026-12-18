// screen-macos-attach.ts — attaches a consumer sink to the shared capture-helper owner:
// existing session, in-flight add (dedupe waiter) or a new serialized add at the arbitrated tier.

import { arbitrateTier, hostFocusLedger } from './screen-arbiter.js';
import { hasRetiringCaptures, waitForRetiringCaptures } from './screen-helper-process.js';
import { screenTiming } from './screen-hooks.js';
import {
  attachSinkToSession,
  currentMachineCapture,
  drainAddQueue,
  ensureMachineCapture,
  findInFlightAdd,
} from './screen-macos.js';
import type {
  CaptureSink,
  MachineCapture,
  MacWindowSession,
  PendingAddWaiter,
  TargetSelector,
} from './screen-types.js';

export interface PendingStartToken {
  cancelled: boolean;
  onCancel?: () => void;
}

function log(action: string, slotId: string, detail?: string) {
  console.log(`[screen] ${action} slot=${slotId}${detail ? ` ${detail}` : ''}`);
}

function waitForInFlightAdd(
  mc: MachineCapture,
  inFlight: { waiters: PendingAddWaiter[] },
  selector: TargetSelector,
  sink: CaptureSink,
  guard: () => void,
  token: PendingStartToken,
): Promise<MacWindowSession> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      token.onCancel = undefined;
      const index = inFlight.waiters.indexOf(waiter);
      if (index >= 0) inFlight.waiters.splice(index, 1);
    };
    const waiter: PendingAddWaiter = {
      resolve: (session) => {
        if (settled) return;
        finish();
        try {
          guard();
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        attachSinkToSession(mc, session, sink);
        resolve(session);
      },
      reject: (err) => {
        if (settled) return;
        finish();
        reject(err);
      },
    };
    token.onCancel = () => {
      if (settled) return;
      finish();
      reject(new Error(`capture cancelled for ${sink.key}`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      finish();
      reject(new Error(`timed out waiting for capture ${selector.targetId}`));
    }, screenTiming.waitTimeoutMs());
    inFlight.waiters.push(waiter);
  });
}

function registerSink(
  mc: MachineCapture,
  selector: TargetSelector,
  sink: CaptureSink,
  guard: () => void,
  token: PendingStartToken,
): Promise<MacWindowSession> {
  guard();
  const existing = mc.sessions.get(selector.targetId);
  if (existing) {
    attachSinkToSession(mc, existing, sink);
    return Promise.resolve(existing);
  }
  const inFlight = findInFlightAdd(mc, selector.targetId);
  if (inFlight) {
    log('dedupe-add', sink.key, `waiting for target=${selector.targetId}`);
    return waitForInFlightAdd(mc, inFlight, selector, sink, guard, token);
  }
  const tier = arbitrateTier({
    consumers: [{ id: sink.key, kind: sink.sinkType, requestedTier: sink.requestedTier }],
    currentTier: null,
    otherFocusTargets: hostFocusLedger.othersAt(selector.targetId),
    maxSupportedTier: mc.protocol === 1 ? 'grid' : 'focus',
  });
  hostFocusLedger.set(selector.targetId, tier);
  return new Promise<MacWindowSession>((resolve, reject) => {
    mc.addQueue.push({
      targetKey: selector.targetId,
      selector,
      tier,
      generation: 0,
      firstSink: sink,
      key: sink.key,
      slotId: sink.slotId,
      resolve: (session) => {
        try {
          guard();
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        attachSinkToSession(mc, session, sink);
        resolve(session);
      },
      reject,
      waiters: [],
    });
    drainAddQueue(mc);
  });
}

/** Owner selection/spawn and sink registration happen synchronously in the same turn. */
export async function attachToOwner(
  selector: TargetSelector,
  sink: CaptureSink,
  guard: () => void,
  token: PendingStartToken,
  owner: { mc: MachineCapture | null },
): Promise<MacWindowSession> {
  for (;;) {
    guard();
    if (!currentMachineCapture() && hasRetiringCaptures()) {
      await waitForRetiringCaptures();
      continue;
    }
    owner.mc = ensureMachineCapture();
    return registerSink(owner.mc, selector, sink, guard, token);
  }
}
