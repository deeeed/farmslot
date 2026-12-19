import type {
  IsolationCheckResult,
  IsolationIncomingCheck,
  IsolationLeg,
  IsolationOutgoingStep,
  IsolationPostcondition,
  RuntimeCapabilityHandoff,
  RuntimeCapabilityIsolationPolicy,
  RuntimeCapabilityWindow,
  SlotSharedDevice,
} from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import {
  acceptIsolationReceipt,
  expectedReceiptKeys,
  incomingItems,
  type IsolationItem,
  isolationPolicyDigest,
  outgoingItems,
  parseReceiptOutput,
} from './isolation.js';
import { closeWindow, quarantineHandoff, windowById } from './windows.js';

/** What a host adapter needs to act on one device for one window. */
export interface SharedDeviceHostContext {
  slotId: string;
  device: SlotSharedDevice;
  policy: RuntimeCapabilityIsolationPolicy;
  windowId: string;
  /** Lease-owned port mapping, recorded at admission. */
  metroPort?: number;
}

/**
 * The trusted host adapter. Everything here runs on the device's host with
 * host tools (`simctl`, `adb`), never inside a borrower build, and reports a
 * typed result. An unreadable store is `inconclusive`, never `pass`.
 */
export interface SharedDeviceHostAdapter {
  runStep(
    step: IsolationOutgoingStep,
    context: SharedDeviceHostContext,
  ): Promise<IsolationCheckResult>;
  check(
    check: IsolationPostcondition | IsolationIncomingCheck,
    context: SharedDeviceHostContext,
  ): Promise<IsolationCheckResult>;
  /** Remove this window's storage marker on exit. */
  clearMarker(context: SharedDeviceHostContext): Promise<IsolationCheckResult>;
  /** Run a policy slot-action and return its stdout (must be an isolation-receipt-v1). */
  slotActionReceipt?(actionId: string, context: SharedDeviceHostContext): Promise<string>;
}

export interface LegRuntime {
  adapter: SharedDeviceHostAdapter;
  persist: () => Promise<void>;
  now: () => string;
}

export type LegOutcome = { ok: true } | { ok: false; reason: string };

async function runItem(
  runtime: LegRuntime,
  item: IsolationItem,
  context: SharedDeviceHostContext,
  binding: IsolationLeg['binding'],
): Promise<IsolationCheckResult> {
  try {
    if (item.kind === 'step') return await runtime.adapter.runStep(item.step, context);
    if (item.check.check === 'slot-action' && 'actionId' in item.check) {
      if (!runtime.adapter.slotActionReceipt) return 'inconclusive';
      const output = await runtime.adapter.slotActionReceipt(item.check.actionId, context);
      // The action proves only its own key, under this exact binding.
      const verdict = acceptIsolationReceipt(parseReceiptOutput(output), binding, [item.key]);
      return verdict.accepted ? 'pass' : 'fail';
    }
    return await runtime.adapter.check(item.check, context);
  } catch {
    // A host tool that throws proved nothing about the device: inconclusive,
    // which quarantines exactly like a failure.
    return 'inconclusive';
  }
}

/**
 * Run the listed items of one leg, persisting before and after each effect so
 * a restart can tell a finished step from one that may have half-happened.
 */
async function runItems(
  runtime: LegRuntime,
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  leg: IsolationLeg,
  items: readonly IsolationItem[],
  context: SharedDeviceHostContext,
): Promise<LegOutcome> {
  for (const item of items) {
    if (leg.completedSteps.includes(item.key)) continue;
    leg.inFlightStep = item.key;
    await runtime.persist();
    const result = await runItem(runtime, item, context, leg.binding);
    if (result !== 'pass') {
      const reason = `${leg.binding.leg} ${item.key}: ${result}`;
      quarantineHandoff(snapshot, handoff, reason, runtime.now());
      await runtime.persist();
      return { ok: false, reason };
    }
    leg.completedSteps.push(item.key);
    leg.inFlightStep = undefined;
  }
  await runtime.persist();
  return { ok: true };
}

/** Seal a finished leg: the receipt is computed from durable step results only. */
function sealLeg(
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  leg: IsolationLeg,
  policy: RuntimeCapabilityIsolationPolicy,
  now: string,
): LegOutcome {
  // Steps ran under the leg's bound policy; a different policy cannot seal them.
  if (
    leg.binding.policyId !== policy.id ||
    leg.binding.policyDigest !== isolationPolicyDigest(policy)
  ) {
    const reason = `${leg.binding.leg} leg was bound to another isolation policy`;
    quarantineHandoff(snapshot, handoff, reason, now);
    return { ok: false, reason };
  }
  const keys = expectedReceiptKeys(policy, leg.binding.leg);
  const verdict = acceptIsolationReceipt(
    {
      version: 1,
      ...leg.binding,
      checks: Object.fromEntries(
        keys.map((key) => [key, leg.completedSteps.includes(key) ? 'pass' : 'inconclusive']),
      ),
    },
    leg.binding,
    keys,
  );
  if (!verdict.accepted) {
    quarantineHandoff(snapshot, handoff, verdict.reason, now);
    return { ok: false, reason: verdict.reason };
  }
  leg.receipt = { ...verdict.receipt, at: now };
  return { ok: true };
}

/** Incoming checks that must pass before the borrower's provider installs anything. */
export async function runIncomingPreInstall(
  runtime: LegRuntime,
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  window: RuntimeCapabilityWindow,
  context: SharedDeviceHostContext,
): Promise<LegOutcome> {
  window.state = 'installing';
  window.updatedAt = runtime.now();
  return runItems(
    runtime,
    snapshot,
    handoff,
    handoff.incoming!,
    incomingItems(context.policy, 'pre-install'),
    context,
  );
}

/** Marker round-trip and endpoint binding, then the durable receipt, then `ready`. */
export async function runIncomingPostInstall(
  runtime: LegRuntime,
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  window: RuntimeCapabilityWindow,
  context: SharedDeviceHostContext,
): Promise<LegOutcome> {
  const leg = handoff.incoming!;
  const ran = await runItems(
    runtime,
    snapshot,
    handoff,
    leg,
    incomingItems(context.policy, 'post-install'),
    context,
  );
  if (!ran.ok) return ran;
  const sealed = sealLeg(snapshot, handoff, leg, context.policy, runtime.now());
  if (!sealed.ok) {
    await runtime.persist();
    return sealed;
  }
  // The receipt is durable BEFORE the window reads ready.
  handoff.state = 'ready';
  handoff.updatedAt = runtime.now();
  await runtime.persist();
  window.state = 'ready';
  window.updatedAt = runtime.now();
  await runtime.persist();
  return { ok: true };
}

/** Outgoing cleanup, postconditions, marker removal; `clean` only with a durable receipt. */
export async function runOutgoing(
  runtime: LegRuntime,
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  context: SharedDeviceHostContext,
  /** The window is admitted again right after, so it stays open under its leases. */
  keepWindow = false,
): Promise<LegOutcome> {
  const leg = handoff.outgoing!;
  const ran = await runItems(
    runtime,
    snapshot,
    handoff,
    leg,
    outgoingItems(context.policy),
    context,
  );
  if (!ran.ok) return ran;
  let marker: IsolationCheckResult;
  try {
    marker = await runtime.adapter.clearMarker(context);
  } catch {
    // Same rule as every other host step: an unproven marker removal leaves
    // the device dirty for the next borrower's marker-absent check.
    marker = 'inconclusive';
  }
  if (marker !== 'pass') {
    const reason = `outgoing clear-marker: ${marker}`;
    quarantineHandoff(snapshot, handoff, reason, runtime.now());
    await runtime.persist();
    return { ok: false, reason };
  }
  const sealed = sealLeg(snapshot, handoff, leg, context.policy, runtime.now());
  if (!sealed.ok) {
    await runtime.persist();
    return sealed;
  }
  handoff.state = 'clean';
  handoff.updatedAt = runtime.now();
  const window = handoff.fromWindowId ? windowById(snapshot, handoff.fromWindowId) : undefined;
  if (window && window.state !== 'closed' && !keepWindow) {
    closeWindow(window, 'released clean', runtime.now());
  }
  await runtime.persist();
  return { ok: true };
}
