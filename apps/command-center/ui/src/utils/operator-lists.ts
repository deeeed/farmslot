/**
 * Keeps this browser's pins and Quick Asks equal to the signed-in identity's lists on the gateway.
 * Loaded after first paint; the lists themselves are read from the browser's own copy.
 */
import {
  Events,
  Methods,
  OPERATOR_PINS,
  OPERATOR_QUICK_ASKS,
  OperatorListClient,
  type OperatorListConnection,
  type OperatorListSpec,
  type OperatorPin,
  type OperatorQuickAsk,
  parseOperatorListEntries,
  quickAskConfigFromEntries,
  quickAskEntries,
  rendersConnection,
} from '@farmslot/protocol';

import { gateway } from '../gateway-client.js';
import {
  getResourceStoreMetadata,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../resource-cache.js';

import { notificationTray } from './notification-tray.js';
import { pinEntry, storedPin } from './operator-pin-entries.js';
import { personalStorageKey } from './personal-storage.js';
import { PINNED_SLOTS_CHANGED, PINNED_SLOTS_STORAGE_KEY, readPinsCopy } from './pinned-slots.js';
import { writeRaw } from './pinned-slots-edit.js';
import {
  getQuickAsksStorageError,
  QUICK_ASKS_CHANGED,
  readQuickAsksCopy,
  setQuickAskConfig,
} from './quick-asks.js';

type Calls<E> = Pick<OperatorListConnection<E>, 'get' | 'set'>;

function connection<E>(calls: Calls<E>): OperatorListConnection<E> | undefined {
  const principal = gateway.authenticatedPrincipal;
  const scope = getResourceStoreMetadata()?.scope;
  if (!principal || !rendersConnection(scope, gateway.gatewayUrl, principal)) return undefined;
  if (gateway.authenticatedConnection?.capabilities.operatorLists !== 1) return undefined;
  const key = `${gateway.resourceConnectionId}:${personalStorageKey('')}`;
  return { key, principal, ...calls };
}

function base<E>(spec: OperatorListSpec<E>, saved: unknown): { base?: E[] } {
  return Array.isArray(saved) ? { base: parseOperatorListEntries(spec, saved) } : {};
}

function refused(): never {
  throw new Error('This browser could not store the synced copy.');
}

function report(list: string, route: string, retry: () => void): (error: string) => void {
  return (error) =>
    notificationTray.set(
      `sync:${list}`,
      getResourceWorkspaceKey(),
      error
        ? [
            {
              id: `sync:${list}`,
              title: `${list} are not syncing`,
              body: `${error} This browser uses its own copy until syncing works again.`,
              route,
              needsYou: false,
              current: false,
              retry,
            },
          ]
        : [],
    );
}

const pins: OperatorListClient<OperatorPin> = new OperatorListClient(OPERATOR_PINS, {
  connection: () =>
    connection({
      get: () => gateway.request(Methods.OPERATOR_PINS_GET, {}),
      set: (change) => gateway.request(Methods.OPERATOR_PINS_SET, change),
    }),
  copy() {
    const copy = readPinsCopy();
    return {
      entries: parseOperatorListEntries(OPERATOR_PINS, copy.pins.map(pinEntry)),
      ...base(OPERATOR_PINS, copy.base),
    };
  },
  store: (copy) => {
    if (!writeRaw(copy.entries.map(storedPin), copy.base)) refused();
  },
  report: report('Pins', '#fleet', () => void pins.push()),
});

const quickAsks: OperatorListClient<OperatorQuickAsk> = new OperatorListClient(
  OPERATOR_QUICK_ASKS,
  {
    connection: () =>
      connection({
        get: () => gateway.request(Methods.OPERATOR_QUICK_ASKS_GET, {}),
        set: (change) => gateway.request(Methods.OPERATOR_QUICK_ASKS_SET, change),
      }),
    copy() {
      const copy = readQuickAsksCopy();
      return { entries: quickAskEntries(copy.config), ...base(OPERATOR_QUICK_ASKS, copy.base) };
    },
    store: (copy) => {
      setQuickAskConfig(quickAskConfigFromEntries(copy.entries), copy.base);
      if (getQuickAsksStorageError()) refused();
    },
    report: report(
      'Quick Asks',
      '#config/settings?section=quick-asks',
      () => void quickAsks.push(),
    ),
  },
);

let shownKey = '';

function sync(): void {
  // Another identity signed in: show its lists.
  const key = personalStorageKey('');
  if (shownKey !== key) {
    shownKey = key;
    window.dispatchEvent(new CustomEvent(PINNED_SLOTS_CHANGED));
    window.dispatchEvent(new CustomEvent(QUICK_ASKS_CHANGED));
  }
  void pins.sync();
  void quickAsks.sync();
}

let started = false;

export function startOperatorLists(): void {
  if (started) return;
  started = true;
  shownKey = personalStorageKey('');
  gateway.subscribe(Events.OPERATOR_PINS_UPDATED, (payload) => pins.receive(payload));
  gateway.subscribe(Events.OPERATOR_QUICK_ASKS_UPDATED, (payload) => quickAsks.receive(payload));
  window.addEventListener(PINNED_SLOTS_CHANGED, () => void pins.push());
  window.addEventListener(QUICK_ASKS_CHANGED, () => void quickAsks.push());
  // Another tab of this browser changed the shared copy, perhaps while offline.
  window.addEventListener('storage', ({ key }) => {
    if (key?.startsWith(PINNED_SLOTS_STORAGE_KEY))
      window.dispatchEvent(new CustomEvent(PINNED_SLOTS_CHANGED));
  });
  subscribeResourceCache(sync);
  gateway.onConnectionChange(sync);
  sync();
}
