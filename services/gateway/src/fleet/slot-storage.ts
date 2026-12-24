// slot-storage.ts — which slots cannot be used because the volume holding their checkout is not
// mounted. This host's volumes are read directly; every other host's node watches its own and
// reports them. A slot leaves and returns on its own: nothing is written to the pool.
import type { WebSocket } from 'ws';

import type { NodeStorageLoss, NodeStorageReport, PoolConfig } from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { storageVolumeError, storageVolumeRoot } from '../core/storage-volume.js';

import { getAllNodes, getNode } from './machine-registry.js';
import { sendNodeRequest } from './node-rpc.js';

interface SlotCheckout {
  machine: string;
  repo: string;
  local: boolean;
}

export interface SlotStorageChange {
  lost: string[];
  restored: string[];
  /**
   * Slots whose loss was dropped because their node can no longer report volumes. They are used
   * again, but nothing confirmed the volume is back, so this is not a remount.
   */
  unreported?: string[];
}

const LOST = 'is not mounted; unavailable until it is back';

const checkouts = new Map<string, SlotCheckout>();
/** Machine → repo → loss, as that machine's node last reported it. Kept while the node is away. */
const nodeLosses = new Map<string, ReadonlyMap<string, NodeStorageLoss>>();
/** What each unavailable slot was last announced as. */
const announced = new Map<string, NodeStorageLoss>();
const changeHandlers = new Set<(change: SlotStorageChange) => void>();
const bindingHandlers = new Set<() => void>();
const mountHandlers = new Set<(slotIds: string[]) => void>();

function slotStorageLoss(slotId: string): NodeStorageLoss | undefined {
  const checkout = checkouts.get(slotId);
  if (!checkout) return undefined;
  const { local, machine, repo } = checkout;
  if (!local) return nodeLosses.get(machine)?.get(repo);
  const error = storageVolumeError(repo);
  return error ? { path: repo, volume: localVolume(repo), error } : undefined;
}

function localVolume(repo: string): string {
  try {
    return storageVolumeRoot(repo) ?? repo;
  } catch {
    // The loss already says why the path could not be resolved; this only groups the log line.
    return repo;
  }
}

/**
 * Whether `slotId`'s volume is known to be mounted: this host's is read directly, another host's
 * only from its node's last report. A node that does not report volumes confirms nothing.
 */
export function slotMountConfirmed(slotId: string): boolean {
  const checkout = checkouts.get(slotId);
  if (!checkout) return false;
  if (checkout.local) return !storageVolumeError(checkout.repo);
  const losses = nodeLosses.get(checkout.machine);
  return losses !== undefined && !losses.has(checkout.repo);
}

/** The machine the pools place `slotId` on. */
export function slotMachine(slotId: string): string | undefined {
  return checkouts.get(slotId)?.machine;
}

/** Why `slotId`'s checkout is unavailable, while its volume is not mounted. */
export function slotStorageError(slotId: string): string | undefined {
  return slotStorageLoss(slotId)?.error;
}

/** Refuse work on a slot whose checkout is unavailable, with the reason. */
export function assertSlotMounted(vars: {
  slotId: string;
  host: string;
  machine: string;
  remoteRepo: string;
}): void {
  const error = isLocal(vars.host, vars.machine)
    ? storageVolumeError(vars.remoteRepo)
    : slotStorageError(vars.slotId);
  if (error) throw new Error(error);
}

/** The checkouts of this host's slots. */
export function localSlotRepos(): string[] {
  return [...checkouts.values()].flatMap(({ local, repo }) => (local ? [repo] : []));
}

/** Follow the pools: which checkout each slot has, and on which machine. */
export function bindSlotCheckouts(pools: readonly PoolConfig[]): void {
  const previous = new Map(checkouts);
  checkouts.clear();
  for (const pool of pools) {
    const local = isLocal(pool.host, pool.machine);
    for (const slot of pool.slots)
      checkouts.set(slot.id, { machine: pool.machine, repo: slot.repo, local });
  }
  const changed = (id: string) => {
    const [before, after] = [previous.get(id), checkouts.get(id)];
    return (
      before?.repo !== after?.repo ||
      before?.machine !== after?.machine ||
      before?.local !== after?.local
    );
  };
  const rebound = [...new Set([...previous.keys(), ...checkouts.keys()])].filter(changed);
  if (!rebound.length) return;
  // A moved or added slot starts from its own checkout's state. The first pools read leaves that
  // to the watcher's start, which announces every slot.
  const missing = new Map<string, NodeStorageLoss>();
  for (const id of rebound) {
    announced.delete(id);
    const loss = previous.size ? slotStorageLoss(id) : undefined;
    if (loss) missing.set(id, loss);
  }
  for (const [id, loss] of missing) announced.set(id, loss);
  logByVolume(missing, LOST);
  for (const handler of bindingHandlers) handler();
  const remote = rebound
    .flatMap((id) => [previous.get(id), checkouts.get(id)])
    .flatMap((checkout) => (checkout && !checkout.local ? [checkout.machine] : []));
  for (const machine of new Set(remote)) void watchNodeStorage(machine);
}

export function onSlotCheckoutsBound(handler: () => void): () => void {
  bindingHandlers.add(handler);
  return () => bindingHandlers.delete(handler);
}

/**
 * Announce every slot whose volume went away or came back since the last call, once each. A loss
 * dropped because `unreportedMachine`'s node cannot report volumes is announced as unreported.
 */
export function publishSlotStorage(unreportedMachine?: string): void {
  const lost = new Map<string, NodeStorageLoss>();
  const restored = new Map<string, NodeStorageLoss>();
  const unreported: string[] = [];
  for (const id of new Set([...checkouts.keys(), ...announced.keys()])) {
    const loss = slotStorageLoss(id);
    const before = announced.get(id);
    if (loss?.error === before?.error) continue;
    if (loss) {
      announced.set(id, loss);
      lost.set(id, loss);
    } else if (before) {
      announced.delete(id);
      const checkout = checkouts.get(id);
      if (checkout && !checkout.local && checkout.machine === unreportedMachine)
        unreported.push(id);
      else if (checkout) restored.set(id, before);
    }
  }
  if (!lost.size && !restored.size && !unreported.length) return;
  logByVolume(lost, LOST);
  logByVolume(restored, 'is mounted again; available');
  const change: SlotStorageChange = {
    lost: [...lost.keys()],
    restored: [...restored.keys()],
    ...(unreported.length ? { unreported } : {}),
  };
  for (const handler of changeHandlers) handler(change);
}

/** One line per volume, however many slots it holds. */
function logByVolume(slots: ReadonlyMap<string, NodeStorageLoss>, state: string): void {
  const volumes = new Map<string, string[]>();
  for (const [id, { volume }] of slots) {
    const key = `${checkouts.get(id)?.machine ?? 'unknown'}: ${volume}`;
    volumes.set(key, [...(volumes.get(key) ?? []), id]);
  }
  for (const [volume, ids] of volumes)
    console.warn(`[storage] ${volume} ${state}: ${ids.sort().join(', ')}`);
}

/** Hear every later change. Slots unavailable already are reported to the handler at once. */
export function onSlotStorageChange(handler: (change: SlotStorageChange) => void): () => void {
  changeHandlers.add(handler);
  if (announced.size) handler({ lost: [...announced.keys()], restored: [] });
  return () => changeHandlers.delete(handler);
}

/**
 * Hear each report that confirms slots mounted: the remote slots its node reports present. A
 * restarted gateway announced no loss, so a cleanup waiting for the mount learns it here.
 */
export function onSlotMountReported(handler: (slotIds: string[]) => void): () => void {
  mountHandlers.add(handler);
  return () => mountHandlers.delete(handler);
}

/** A node's full list of unavailable checkouts replaces its last one. */
export function acceptNodeStorage(machine: string, report: NodeStorageReport): void {
  const losses = new Map(report.unavailable.map((loss) => [loss.path, loss]));
  nodeLosses.set(machine, losses);
  publishSlotStorage();
  const mounted = [...checkouts].flatMap(([id, checkout]) =>
    !checkout.local && checkout.machine === machine && !losses.has(checkout.repo) ? [id] : [],
  );
  if (mounted.length) for (const handler of mountHandlers) handler(mounted);
}

/** A report a node pushed on its own connection; one from a replaced connection is dropped. */
export function acceptNodeStorageEvent(ws: WebSocket, payload: unknown): void {
  const report = payload as Partial<NodeStorageReport> | undefined;
  if (!Array.isArray(report?.unavailable)) return;
  const node = getAllNodes().find(({ machine }) => getNode(machine)?.ws === ws);
  if (node) acceptNodeStorage(node.machine, { unavailable: report.unavailable });
}

/**
 * Ask a node to watch the volumes of its slots' checkouts, and take its answer as their state now.
 * Also the fresh read after a failure: the node answers from its disk, not from memory.
 */
export async function watchNodeStorage(machine: string): Promise<void> {
  const node = getNode(machine);
  // The last report stands while the node is away.
  if (!node) return;
  if (node.observationCapabilities?.storage !== 1) {
    // An older node took its place and will never report the volume back: its slots are used as
    // they were before nodes reported volumes.
    if (nodeLosses.delete(machine)) {
      console.warn(`[storage] ${machine}: its node does not report volumes; last report dropped`);
      publishSlotStorage(machine);
    }
    return;
  }
  const paths = [...checkouts.values()].flatMap((checkout) =>
    !checkout.local && checkout.machine === machine ? [checkout.repo] : [],
  );
  try {
    const report = await sendNodeRequest(
      node,
      'storage.watch.start',
      { paths: [...new Set(paths)] },
      { timeout: 5_000, requireSameConnection: true },
    );
    if (getNode(machine) === node) acceptNodeStorage(machine, report as NodeStorageReport);
  } catch (error) {
    // The last report stands. A node that dropped is asked again when it reconnects.
    console.warn(`[storage] ${machine}: volumes could not be read: ${(error as Error).message}`);
  }
}

/** Read the slot's volume now, for a caller deciding what a failure on that slot means. */
export async function readSlotStorageError(slotId: string): Promise<string | undefined> {
  const checkout = checkouts.get(slotId);
  if (checkout && !checkout.local) await watchNodeStorage(checkout.machine);
  return slotStorageError(slotId);
}
