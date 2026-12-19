/** Keeps Companion's pins and Quick Asks equal to the signed-in identity's lists on the gateway. */
import {
  Events,
  Methods,
  OPERATOR_PINS,
  OPERATOR_QUICK_ASKS,
  OperatorListClient,
  type OperatorListConnection,
  quickAskEntries,
  rendersConnection,
} from '@farmslot/protocol';
import { normalizeResourceStoreScope, resourceStoreScopeId } from '@farmslot/protocol/client-cache';

import { useConnectionStore } from '../store/connection';
import { useQuickAsksStore } from '../store/quick-asks';
import { useWatchlistStore } from '../store/watchlist';

import type { GatewayClient } from './gateway-client';
import { getResourceStoreMetadata, subscribeResourceCache } from './resource-cache';

/** `loaded` must hold this identity's own copy before it may be compared with the gateway's. */
function connection<E>(
  loaded: { hydrated: boolean; scopeId: string },
  calls: (client: GatewayClient) => Pick<OperatorListConnection<E>, 'get' | 'set'>,
): OperatorListConnection<E> | undefined {
  const client = useConnectionStore.getState().client;
  const principal = client?.authenticatedPrincipal;
  const scope = getResourceStoreMetadata()?.scope;
  if (client?.connectionState !== 'connected' || !principal || !scope) return undefined;
  if (!rendersConnection(scope, client.gatewayUrl, principal)) return undefined;
  if (client.authenticatedConnection?.capabilities.operatorLists !== 1) return undefined;
  const scopeId = resourceStoreScopeId(scope);
  if (!loaded.hydrated || loaded.scopeId !== scopeId) return undefined;
  return { key: `${client.connectionGeneration}:${scopeId}`, principal, ...calls(client) };
}

const pins = new OperatorListClient(OPERATOR_PINS, {
  connection: () =>
    connection(useWatchlistStore.getState(), (client) => ({
      get: () => client.request(Methods.OPERATOR_PINS_GET, {}),
      set: (change) => client.request(Methods.OPERATOR_PINS_SET, change),
    })),
  copy() {
    const { pins: entries, base } = useWatchlistStore.getState();
    return { entries, base };
  },
  store: (copy) => useWatchlistStore.getState().adopt(copy),
  report: (error) =>
    useWatchlistStore.setState({ syncError: error ? `Pins are not syncing: ${error}` : null }),
});

const quickAsks = new OperatorListClient(OPERATOR_QUICK_ASKS, {
  connection: () =>
    connection(useQuickAsksStore.getState(), (client) => ({
      get: () => client.request(Methods.OPERATOR_QUICK_ASKS_GET, {}),
      set: (change) => client.request(Methods.OPERATOR_QUICK_ASKS_SET, change),
    })),
  copy() {
    const { config, base } = useQuickAsksStore.getState();
    return { entries: quickAskEntries(config), base };
  },
  store: (copy) => useQuickAsksStore.getState().adopt(copy),
  report: (error) =>
    useQuickAsksStore.setState({
      syncError: error ? `Quick Asks are not syncing: ${error}` : null,
    }),
});

let subscribed: { client: GatewayClient; stop: () => void } | undefined;

/** A profile switch replaces the client, so its events are followed on the new one. */
function followClient(): void {
  const client = useConnectionStore.getState().client;
  if (client && client !== subscribed?.client) {
    subscribed?.stop();
    const stops = [
      client.subscribe(Events.OPERATOR_PINS_UPDATED, (payload: unknown) => pins.receive(payload)),
      client.subscribe(Events.OPERATOR_QUICK_ASKS_UPDATED, (payload: unknown) =>
        quickAsks.receive(payload),
      ),
    ];
    subscribed = { client, stop: () => stops.forEach((stop) => stop()) };
  }
  void pins.sync();
  void quickAsks.sync();
}

function refresh(): void {
  const scope = getResourceStoreMetadata()?.scope;
  if (scope) {
    const own = {
      id: resourceStoreScopeId(scope),
      gatewayUrl: normalizeResourceStoreScope(scope).gatewayUrl,
      // The device-wide copy names no generation, so a reissued principal id must not inherit it.
      inherit: !scope.principalGeneration,
    };
    void useWatchlistStore.getState().hydrate(own);
    void useQuickAsksStore.getState().hydrate(own);
  } else {
    // Signed out, or a profile whose identity is not known yet: the previous lists are not its own.
    useWatchlistStore.getState().close();
    useQuickAsksStore.getState().close();
  }
  followClient();
}

export function startOperatorLists(): () => void {
  const stops = [
    subscribeResourceCache(refresh),
    useConnectionStore.subscribe(followClient),
    useWatchlistStore.subscribe((state, previous) => {
      if (state.hydrated !== previous.hydrated) void pins.sync();
      else if (state.pins !== previous.pins) void pins.push();
    }),
    useQuickAsksStore.subscribe((state, previous) => {
      if (state.hydrated !== previous.hydrated) void quickAsks.sync();
      else if (state.config !== previous.config) void quickAsks.push();
    }),
  ];
  refresh();
  return () => {
    for (const stop of stops) stop();
    subscribed?.stop();
    subscribed = undefined;
  };
}
