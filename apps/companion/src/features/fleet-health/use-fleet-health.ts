import { useCallback, useSyncExternalStore } from 'react';

import {
  FleetHealthFeed,
  type FleetHealthFeedState,
  type FleetHealthGetResult,
  type FleetHealthRefreshParams,
  type FleetHealthRefreshResult,
  Methods,
} from '@farmslot/protocol';

import type { GatewayClient } from '../../lib/gateway-client';
import { useConnectionStore } from '../../store/connection';

const feeds = new WeakMap<GatewayClient, FleetHealthFeed>();
const DETACHED: FleetHealthFeedState = { connected: false, refreshing: false, error: '' };

/** One feed per gateway client, shared by the Fleet pill and the health screen. */
function feedFor(client: GatewayClient): FleetHealthFeed {
  let feed = feeds.get(client);
  if (!feed) {
    feed = new FleetHealthFeed({
      get: () => client.request<FleetHealthGetResult>(Methods.FLEET_HEALTH_GET),
      refresh: (params, timeoutMs) =>
        client.request<FleetHealthRefreshResult>(Methods.FLEET_HEALTH_REFRESH, params, timeoutMs),
      onUpdated: (event, listener) =>
        client.subscribe(event, (payload) => listener(payload as Parameters<typeof listener>[0])),
      isConnected: () => client.connectionState === 'connected',
      identity: () =>
        JSON.stringify([client.gatewayUrl, client.authenticatedPrincipal?.id ?? null]),
      onConnectionChange: (listener) => client.onConnectionChange(listener),
    });
    feeds.set(client, feed);
  }
  return feed;
}

/** Live fleet health; `times` also keeps uptimes and check times current. */
export function useFleetHealth(times = false) {
  const client = useConnectionStore((state) => state.client);
  const feed = client ? feedFor(client) : undefined;
  const subscribe = useCallback(
    (listener: () => void) =>
      (times ? feed?.follow(listener) : feed?.subscribe(listener)) ?? (() => undefined),
    [feed, times],
  );
  const getState = useCallback(() => feed?.state() ?? DETACHED, [feed]);
  const state = useSyncExternalStore(subscribe, getState, getState);
  const refresh = useCallback(
    (params?: FleetHealthRefreshParams) => void feed?.refresh(params),
    [feed],
  );
  return { ...state, refresh };
}
