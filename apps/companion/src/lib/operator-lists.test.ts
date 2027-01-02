import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { AppStateStatus } from 'react-native';

import { Events, Methods } from '@farmslot/protocol';
import type { ResourceStoreScope } from '@farmslot/protocol/client-cache';

import type { GatewayClient as Client } from './gateway-client';

const appState = new Set<(state: AppStateStatus) => void>();
mock.module('react-native', {
  namedExports: {
    AppState: {
      currentState: 'active',
      addEventListener: (_event: string, listener: (state: AppStateStatus) => void) => {
        appState.add(listener);
        return { remove: () => appState.delete(listener) };
      },
    },
  },
});
const disk = new Map<string, string>();
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => disk.get(key) ?? null,
    setItem: async (key: string, value: string) => void disk.set(key, value),
    removeItem: async (key: string) => void disk.delete(key),
  },
});
let client: Client | null = null;
let scope: ResourceStoreScope | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
mock.module('../store/connection', {
  namedExports: { useConnectionStore: { getState: () => ({ client }), subscribe } },
});
mock.module('./resource-cache', {
  namedExports: {
    getResourceStoreMetadata: () => scope && { scope },
    subscribeResourceCache: subscribe,
  },
});

const pin = (slotId: string) => ({ kind: 'slot', slotId, createdAt: '2026-12-19T08:00:00.000Z' });
let saved: unknown[] = [];
let workspaceAccess = 'farm';
const record = (entries: unknown[]) => ({
  principalId: 'ada',
  principalGeneration: 0,
  entries,
});

/** The gateway's end of the socket. */
class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    Socket.last = this;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  send(data: string) {
    const { id, method } = JSON.parse(data) as { id: string; method: string };
    const payload =
      method === Methods.AUTH_CONNECT
        ? {
            ok: true,
            clientKind: 'companion',
            authMode: 'token',
            authenticatedAt: 1,
            principal: { id: 'ada', displayName: 'Ada', subjectKind: 'service', roles: [] },
            capabilities: { httpBearerAuth: true, operatorLists: 1, workspaceAccess },
          }
        : record(method === Methods.OPERATOR_PINS_GET ? saved : []);
    queueMicrotask(() => this.receive({ type: 'res', id, ok: true, payload }));
  }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

for (const access of ['farm', 'native'])
  test(`pins follow the gateway across a pause in the background (${access} access)`, async (t) => {
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
    disk.clear();
    saved = [pin('a')];
    workspaceAccess = access;
    const { COMPANION_BACKGROUND_GRACE_MS, GatewayClient } = await import('./gateway-client');
    const { startOperatorLists } = await import('./operator-lists');
    const { useWatchlistStore } = await import('../store/watchlist');
    const { useQuickAsksStore } = await import('../store/quick-asks');
    const shown = () => useWatchlistStore.getState().items.map((item) => item.id);
    const announce = () =>
      Socket.last.receive({
        type: 'event',
        event: Events.OPERATOR_PINS_UPDATED,
        payload: record(saved),
      });

    const connected = new GatewayClient('ws://farm/', { token: 't' });
    client = connected;
    scope = { gatewayUrl: 'ws://farm/', profileId: access, principalId: 'ada' };
    connected.onConnectionChange(() => listeners.forEach((listener) => listener()));
    const stop = startOperatorLists();
    t.after(() => {
      stop();
      connected.disconnect();
      listeners.clear();
    });
    connected.connect();
    Socket.last.open();
    await settled();
    assert.deepEqual(shown(), ['slot:a']);
    saved = [pin('a'), pin('b')];
    announce();
    assert.deepEqual(shown(), ['slot:a', 'slot:b'], 'live');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const listener of appState) listener('background');
    t.mock.timers.tick(COMPANION_BACKGROUND_GRACE_MS);
    t.mock.timers.reset();
    assert.equal(connected.backgroundPaused, true);
    await settled();
    saved = [pin('a'), pin('b'), pin('c')];
    for (const listener of appState) listener('active');
    Socket.last.open();
    await settled();
    assert.deepEqual(shown(), ['slot:a', 'slot:b', 'slot:c'], 'changed while in the background');
    saved = [pin('d')];
    announce();
    assert.deepEqual(shown(), ['slot:d'], 'live again');
    assert.equal(useWatchlistStore.getState().syncError, null);

    // Signed out, or on a profile that never connected.
    const ask = { label: 'Mine', prompt: 'p', contexts: ['run' as const] };
    useQuickAsksStore.getState().addCustom(ask);
    await settled();
    const before = new Map(disk);
    scope = undefined;
    listeners.forEach((listener) => listener());
    assert.deepEqual(shown(), []);
    useQuickAsksStore.getState().reset();
    useWatchlistStore.getState().toggleRunWatch({ runId: 'r', title: 'R' });
    await settled();
    assert.deepEqual(disk, before, "ada's copies are not edited by whoever is next");
    assert.match(useQuickAsksStore.getState().storageError ?? '', /Sign in/);
  });
