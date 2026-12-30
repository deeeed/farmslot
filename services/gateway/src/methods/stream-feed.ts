// methods/stream-feed.ts — stream.subscribe / unsubscribe handlers

import {
  directDeviceMachine,
  type StreamSubscribeParams,
  type StreamTierChangedPayload,
} from '@farmslot/protocol';

import {
  clearResourceStreamState,
  executeResourceHealth,
  resolveSlotResources,
  setResourceStreamState,
} from '../fleet/resource-manager.js';
import {
  hasScreenSession,
  retierScreenSubscription,
  type ScreenFrameHandler,
  type ScreenSocket,
  type ScreenSubscription,
  subscribeScreen,
  unsubscribeScreen,
} from '../runtime/screen-session.js';

const MAX_CLIENT_RESOURCE_INDICES = 8;
const clientResourceIndices = new WeakMap<ScreenSocket, Map<string, number>>();

function nextResourceIndex(ws: ScreenSocket, key: string): number {
  let assigned = clientResourceIndices.get(ws);
  if (!assigned) {
    assigned = new Map();
    clientResourceIndices.set(ws, assigned);
  }

  const existing = assigned.get(key);
  if (existing != null) return existing;

  const used = new Set(assigned.values());
  for (let idx = 0; idx < MAX_CLIENT_RESOURCE_INDICES; idx += 1) {
    if (!used.has(idx)) {
      assigned.set(key, idx);
      return idx;
    }
  }

  throw new Error(
    `No free resource indices remain for client (max ${MAX_CLIENT_RESOURCE_INDICES})`,
  );
}

function releaseResourceIndex(ws: ScreenSocket, key: string): void {
  const assigned = clientResourceIndices.get(ws);
  if (!assigned) return;
  assigned.delete(key);
  if (assigned.size === 0) {
    clientResourceIndices.delete(ws);
  }
}

export function resetClientResourceIndex(ws: ScreenSocket): void {
  clientResourceIndices.delete(ws);
}

export interface StreamFeedSubscription extends ScreenSubscription {
  key: string;
  resourceIndex: number;
  resourceId?: string;
}

/** Returns the feed key used for unsubscribe plus the negotiated wire version and tiers. */
export async function streamSubscribe(
  params: StreamSubscribeParams,
  ws: ScreenSocket,
  slotId: string,
  notifyTierChanged?: (payload: StreamTierChangedPayload) => void,
): Promise<StreamFeedSubscription> {
  const platform = params.platform; // undefined = auto-detect
  const requestedResourceId = params.resourceId;
  let resolvedResourceId: string | undefined;

  // Run resource health hook before streaming (fail fast if device unavailable)
  if (directDeviceMachine(slotId) === undefined && (platform || requestedResourceId)) {
    const resources = await resolveSlotResources(slotId);
    const resource = requestedResourceId
      ? resources.find((r) => r.id === requestedResourceId)
      : resources.find((r) => r.definition.platform === platform);
    resolvedResourceId = resource?.id;
    if (resource?.definition.hooks?.health) {
      const check = await executeResourceHealth(slotId, resource.id);
      if (!check.ok) {
        const detail = `${resource.definition.label ?? resource.id} is not running`;
        setResourceStreamState(slotId, resource.id, {
          state: 'error',
          detail,
          updatedAt: new Date().toISOString(),
        });
        throw new Error(detail);
      }
    }
  }

  if (resolvedResourceId) {
    setResourceStreamState(slotId, resolvedResourceId, {
      state: 'starting',
      updatedAt: new Date().toISOString(),
    });
  }

  const key = streamFeedKey(params);
  const resourceIndex = nextResourceIndex(ws, key);

  let subscription: ScreenSubscription;
  try {
    subscription = await subscribeScreen({
      slotId,
      resourceId: requestedResourceId,
      platform,
      ws,
      resourceIndex,
      protocolVersion: params.protocolVersion,
      tier: params.tier,
      notifyTierChanged,
    });
  } catch (err) {
    releaseResourceIndex(ws, key);
    if (resolvedResourceId) {
      setResourceStreamState(slotId, resolvedResourceId, {
        state: 'error',
        detail: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      });
    }
    throw err;
  }

  if (resolvedResourceId) {
    setResourceStreamState(slotId, resolvedResourceId, {
      state: 'ready',
      updatedAt: new Date().toISOString(),
    });
  }

  return { ...subscription, key, resourceIndex, resourceId: resolvedResourceId };
}

/** Re-subscribe of a live feed on the same socket: tier update in place, keeping the handler and
 *  the resourceIndex the browser already filters on. Undefined when the viewer is gone. */
export async function streamRetier(
  params: StreamSubscribeParams,
  ws: ScreenSocket,
  handler: ScreenFrameHandler,
  notifyTierChanged?: (payload: StreamTierChangedPayload) => void,
): Promise<StreamFeedSubscription | undefined> {
  const key = streamFeedKey(params);
  const resourceIndex = clientResourceIndices.get(ws)?.get(key);
  if (resourceIndex === undefined) return undefined;
  const subscription = await retierScreenSubscription(
    handler,
    params.tier ?? 'grid',
    notifyTierChanged,
  );
  return subscription && { ...subscription, key, resourceIndex, resourceId: params.resourceId };
}

/** Per-socket feed key: one subscription per (slot, resource or platform) per browser socket. */
export function streamFeedKey(params: {
  slotId: string;
  resourceId?: string;
  platform?: string;
}): string {
  return `${params.slotId}:${params.resourceId ?? params.platform ?? 'auto'}`;
}

export function streamUnsubscribe(
  ws: ScreenSocket,
  key: string,
  handler: ScreenFrameHandler,
  resourceId?: string,
): void {
  unsubscribeScreen(handler);
  releaseResourceIndex(ws, key);
  if (resourceId && !hasScreenSession(key)) {
    const slotId = key.split(':', 1)[0] ?? '';
    if (slotId) clearResourceStreamState(slotId, resourceId);
  }
}
