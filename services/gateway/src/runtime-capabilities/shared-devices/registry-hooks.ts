import {
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityHandoff,
  type RuntimeCapabilityIsolationPolicy,
  type RuntimeCapabilityLease,
  type RuntimeCapabilityLeaseAuthority,
  type RuntimeCapabilityWindow,
  SharedDeviceRefusal,
  type SlotSharedDevice,
} from '@farmslot/protocol';

import { foreignDeviceTarget } from '../device-target.js';
import { holdsClaim } from '../registry/lease-predicates.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import {
  type LegOutcome,
  type LegRuntime,
  runIncomingPostInstall,
  runIncomingPreInstall,
  runOutgoing,
  type SharedDeviceHostAdapter,
  type SharedDeviceHostContext,
} from './handoff.js';
import { isolationPolicyDigest } from './isolation.js';
import {
  beginOutgoing,
  beginReadmission,
  latestHandoff,
  openSharedDeviceWindow,
  openWindows,
  quarantineHandoff,
  windowForLease,
} from './windows.js';

/** The shared device a slot's catalog resolved, with its validated policy. */
export interface SharedDeviceCatalogBinding {
  device: SlotSharedDevice;
  policy: RuntimeCapabilityIsolationPolicy;
  metroPort?: number;
}

/** Gateway services the window engine needs; absent means sharing fails closed. */
export interface SharedDeviceRegistryOptions {
  adapter: SharedDeviceHostAdapter;
  slotEpochFor: (slotId: string) => number | Promise<number>;
  authorityForRun: (runId: string, now: string) => RuntimeCapabilityLeaseAuthority;
  isRunParking?: (runId: string) => boolean;
  /** A window just sealed its incoming receipt (ADR-081: clears older human taint for its run). */
  onWindowAdmitted?: (window: RuntimeCapabilityWindow, at: string) => void;
}

/** The minimal registry surface the hooks use, so they stay testable and acyclic. */
export interface SharedDeviceHookContext {
  sharedDevices?: SharedDeviceRegistryOptions;
  timestamp(): string;
  persist(snapshot: RuntimeCapabilityStoreSnapshot): Promise<void>;
  windowId(): string;
  /**
   * A controlled install is working on this device, outside the registry lock. False while it only
   * waits its turn: whoever holds the registry lock then still finishes what it began there.
   */
  isDeviceTaken(physicalId: string): boolean;
}

export function sharedDeviceOfLease(
  binding: SharedDeviceCatalogBinding | undefined,
  lease: Pick<RuntimeCapabilityLease, 'claims'>,
): SharedDeviceCatalogBinding | undefined {
  if (!binding) return undefined;
  return lease.claims?.some((claim) => claim.id === binding.device.physicalId)
    ? binding
    : undefined;
}

/**
 * Lean V1: a `$shared` lease never re-targets. The refusal for parameters that
 * name another device; callers check it BEFORE a lease or queue place exists,
 * so no provider hook can ever run against the foreign device.
 */
export function sharedTargetRefusal(
  binding: SharedDeviceCatalogBinding | undefined,
  entry: Pick<RuntimeCapabilityCatalogEntry, 'cost'>,
  parameters: Record<string, unknown>,
): string | undefined {
  if (!binding || !entry.cost.resources.some((c) => c.id === binding.device.physicalId)) return;
  const foreign = foreignDeviceTarget(parameters, binding.device.identity);
  return foreign && `Shared device ${binding.device.sharedId} cannot be re-targeted to ${foreign}`;
}

function legRuntime(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  adapter: SharedDeviceHostAdapter,
): LegRuntime {
  return { adapter, persist: () => ctx.persist(snapshot), now: () => ctx.timestamp() };
}

function hostContext(
  binding: SharedDeviceCatalogBinding,
  slotId: string,
  windowId: string,
  metroPort: number | undefined,
): SharedDeviceHostContext {
  return {
    slotId,
    device: binding.device,
    policy: binding.policy,
    windowId,
    ...(metroPort ? { metroPort } : {}),
  };
}

/**
 * Admit a lease to its shared device BEFORE the provider boots or installs:
 * open (or rejoin) the owner's single window and run the trusted preflight.
 */
export async function admitSharedDevice(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  binding: SharedDeviceCatalogBinding,
  lease: RuntimeCapabilityLease,
): Promise<LegOutcome> {
  const options = ctx.sharedDevices;
  if (!options) {
    return { ok: false, reason: 'shared device has no trusted host adapter on this gateway' };
  }
  const now = ctx.timestamp();
  let opened: ReturnType<typeof openSharedDeviceWindow>;
  try {
    opened = openSharedDeviceWindow(snapshot, {
      id: ctx.windowId(),
      owner: lease.owner,
      slotId: lease.slotId,
      slotEpoch: await options.slotEpochFor(lease.slotId),
      device: binding.device,
      authority: options.authorityForRun(lease.owner.runId, now),
      leaseId: lease.id,
      ...(binding.metroPort ? { metroPort: binding.metroPort } : {}),
      policyId: binding.policy.id,
      policyDigest: isolationPolicyDigest(binding.policy),
      parking: options.isRunParking?.(lease.owner.runId) ?? false,
      now,
    });
  } catch (error) {
    if (error instanceof SharedDeviceRefusal) return { ok: false, reason: error.message };
    throw error;
  }
  if (opened.rejoined) return { ok: true };
  lease.authority = structuredClone(opened.window.authority);
  await ctx.persist(snapshot);
  return runIncomingPreInstall(
    legRuntime(ctx, snapshot, options.adapter),
    snapshot,
    opened.handoff,
    opened.window,
    hostContext(binding, lease.slotId, opened.window.id, opened.window.metroPort),
  );
}

/** After the provider is healthy: marker round-trip, endpoint, receipt, then `ready`. */
export async function completeSharedDeviceAdmission(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  binding: SharedDeviceCatalogBinding,
  lease: RuntimeCapabilityLease,
): Promise<LegOutcome> {
  const options = ctx.sharedDevices;
  const window = windowForLease(snapshot, lease.id);
  if (!options || !window) return { ok: false, reason: 'shared device window is not open' };
  if (window.state === 'ready') return { ok: true };
  const handoff = latestHandoff(snapshot, window.physicalId);
  if (!handoff || handoff.toWindowId !== window.id || handoff.state !== 'incoming') {
    return { ok: false, reason: `window ${window.id} has no incoming handoff` };
  }
  const admitted = await runIncomingPostInstall(
    legRuntime(ctx, snapshot, options.adapter),
    snapshot,
    handoff,
    window,
    hostContext(binding, window.slotId, window.id, window.metroPort),
  );
  if (admitted.ok) options.onWindowAdmitted?.(window, window.updatedAt);
  return admitted;
}

/** The window leaves `ready`; the first step of {@link prepareReinstall} makes that durable. */
export function reserveReinstall(
  ctx: Pick<SharedDeviceHookContext, 'timestamp'>,
  snapshot: RuntimeCapabilityStoreSnapshot,
  binding: SharedDeviceCatalogBinding,
  window: RuntimeCapabilityWindow,
): RuntimeCapabilityHandoff {
  const policy = { id: binding.policy.id, digest: isolationPolicyDigest(binding.policy) };
  return beginOutgoing(snapshot, window, policy, ctx.timestamp());
}

/**
 * ADR-081 §4.2, before a sealed build goes onto a shared device in its holder's own window: the
 * full outgoing leg, then the incoming checks up to the install. The window is left `installing`
 * with its handoff `incoming`, which no waiter, release or second install can pass. The caller has
 * already reserved the device with {@link reserveReinstall}.
 */
export async function prepareReinstall(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  binding: SharedDeviceCatalogBinding,
  window: RuntimeCapabilityWindow,
  outgoing: RuntimeCapabilityHandoff,
): Promise<LegOutcome> {
  const options = ctx.sharedDevices;
  if (!options) {
    return { ok: false, reason: 'shared device has no trusted host adapter on this gateway' };
  }
  const runtime = legRuntime(ctx, snapshot, options.adapter);
  const host = hostContext(binding, window.slotId, window.id, window.metroPort);
  const policy = { id: binding.policy.id, digest: isolationPolicyDigest(binding.policy) };
  const cleaned = await runOutgoing(runtime, snapshot, outgoing, host, true);
  if (!cleaned.ok) return cleaned;
  const incoming = beginReadmission(snapshot, window, policy, ctx.timestamp());
  return runIncomingPreInstall(runtime, snapshot, incoming, window, host);
}

/**
 * The other side of {@link prepareReinstall}: the window reads `ready` again only with the new
 * receipt, and an install that failed or cannot be confirmed quarantines the device.
 */
export async function finishReinstall(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  binding: SharedDeviceCatalogBinding,
  window: RuntimeCapabilityWindow,
  installed: LegOutcome,
): Promise<LegOutcome> {
  const options = ctx.sharedDevices;
  const handoff = latestHandoff(snapshot, window.physicalId);
  if (!options || !handoff) return { ok: false, reason: `window ${window.id} has no handoff` };
  const mine = handoff.state === 'incoming' && handoff.toWindowId === window.id;
  if (!installed.ok || !mine) {
    const reason = installed.ok ? 'the window changed during the install' : installed.reason;
    quarantineHandoff(snapshot, handoff, `install-build: ${reason}`, ctx.timestamp());
    await ctx.persist(snapshot);
    return { ok: false, reason };
  }
  return runIncomingPostInstall(
    legRuntime(ctx, snapshot, options.adapter),
    snapshot,
    handoff,
    window,
    hostContext(binding, window.slotId, window.id, window.metroPort),
  );
}

// The registry's own ownership rule: a lease whose provider stop failed still
// holds the device, so no cleanup runs under a borrower that may be alive.
function stillHolds(snapshot: RuntimeCapabilityStoreSnapshot, leaseId: string): boolean {
  const lease = snapshot.leases.find((candidate) => candidate.id === leaseId);
  return lease !== undefined && holdsClaim(lease);
}

/**
 * After a release pass: every open window whose leases are all gone runs its
 * outgoing leg now, inside the same mutation and BEFORE the drain, so the next
 * waiter is only ever granted a device with a clean receipt.
 */
export async function closeReleasedSharedWindows(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  binding: SharedDeviceCatalogBinding | undefined,
): Promise<void> {
  if (!binding) return;
  const options = ctx.sharedDevices;
  const policy = { id: binding.policy.id, digest: isolationPolicyDigest(binding.policy) };
  for (const window of openWindows(snapshot)) {
    if (window.physicalId !== binding.device.physicalId) continue;
    if (window.leaseIds.some((leaseId) => stillHolds(snapshot, leaseId))) continue;
    const resumable =
      window.state === 'closing' ? latestHandoff(snapshot, window.physicalId) : undefined;
    // A leg resumes only under the policy it was bound to; after a policy edit
    // a fresh leg proves the whole current floor under its own binding.
    const handoff =
      resumable?.state === 'outgoing' &&
      resumable.fromWindowId === window.id &&
      resumable.outgoing?.binding.policyDigest === policy.digest &&
      resumable.outgoing.binding.policyId === policy.id
        ? resumable
        : beginOutgoing(snapshot, window, policy, ctx.timestamp());
    if (!options) continue;
    await runOutgoing(
      legRuntime(ctx, snapshot, options.adapter),
      snapshot,
      handoff,
      hostContext(binding, window.slotId, window.id, window.metroPort),
    );
  }
}

/**
 * A provider stop outside a release pass (a retried cleanup after a reconnect,
 * a warm sweep) frees its windows the same way: outgoing leg first, drain after.
 */
export async function closeFreedSharedWindows(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  freed: readonly RuntimeCapabilityLease[],
  bindingForSlot: (slotId: string) => Promise<SharedDeviceCatalogBinding | undefined>,
): Promise<void> {
  const slots = new Set(
    freed.filter((lease) => windowForLease(snapshot, lease.id)).map((lease) => lease.slotId),
  );
  for (const slotId of slots) {
    await closeReleasedSharedWindows(ctx, snapshot, await bindingForSlot(slotId));
  }
}
