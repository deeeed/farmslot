import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ATTENTION_PREFERENCES_CHANGED,
  clearNotificationSnooze,
  getAttentionAlertPreferences,
  getNotificationPermissionState,
  getNotificationPreferences,
  normalizeAttentionAlertPreferences,
  NOTIFICATION_PREFERENCES_CHANGED,
  NOTIFICATION_PREFS_KEY,
  notify,
  sendTestNotification,
  setAttentionAlertPreferences,
  setNotificationPreferences,
  snoozeNotifications,
} from './notifications.js';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function withNotificationEnv(
  run: (ctx: {
    storage: Storage;
    events: string[];
    created: Array<{ title: string; options?: NotificationOptions }>;
    setFocus: (focused: boolean) => void;
    setPermission: (permission: NotificationPermission) => void;
    setDocumentLinks: (links: Array<{ rel: string; href: string }>) => void;
  }) => Promise<void> | void,
) {
  return async () => {
    const prevLocalStorage = globalThis.localStorage;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNotification = globalThis.Notification;

    const storage = createMemoryStorage();
    const events: string[] = [];
    const created: Array<{ title: string; options?: NotificationOptions }> = [];
    let focused = false;
    let currentPermission: NotificationPermission = 'granted';
    let documentLinks: Array<{ rel: string; href: string }> = [];

    const matchesLinkSelector = (link: { rel: string; href: string }, selector: string) =>
      selector
        .split(',')
        .map((part) => part.trim())
        .some((part) => {
          if (part === 'link[rel="apple-touch-icon"]') return link.rel === 'apple-touch-icon';
          if (part === 'link[rel="icon"][href$=".ico"]') {
            return link.rel === 'icon' && link.href.endsWith('.ico');
          }
          if (part === 'link[rel="icon"]') return link.rel === 'icon';
          return false;
        });

    class FakeNotification {
      static get permission(): NotificationPermission {
        return currentPermission;
      }
      static async requestPermission(): Promise<NotificationPermission> {
        return currentPermission;
      }
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        created.push({ title, options });
      }
      close(): void {}
    }

    const fakeWindow = {
      Notification: FakeNotification,
      dispatchEvent(event: Event) {
        events.push(event.type);
        return true;
      },
      focus() {},
      setTimeout,
    };

    const fakeDocument = {
      hasFocus: () => focused,
      querySelector: (selector: string) =>
        documentLinks.find((link) => matchesLinkSelector(link, selector)) ?? null,
    };

    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });
    Object.defineProperty(globalThis, 'Notification', {
      value: FakeNotification,
      configurable: true,
    });

    try {
      await run({
        storage,
        events,
        created,
        setFocus: (next) => {
          focused = next;
        },
        setPermission: (next) => {
          currentPermission = next;
        },
        setDocumentLinks: (links) => {
          documentLinks = links;
        },
      });
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevLocalStorage,
        configurable: true,
      });
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
      Object.defineProperty(globalThis, 'Notification', {
        value: prevNotification,
        configurable: true,
      });
    }
  };
}

test('attention preferences default on and preserve explicit opt-outs', () => {
  assert.deepEqual(normalizeAttentionAlertPreferences(null), {
    attentionEnabled: true,
    sound: true,
    backgroundNotifications: true,
  });
  assert.deepEqual(normalizeAttentionAlertPreferences({ attentionEnabled: false, sound: false }), {
    attentionEnabled: false,
    sound: false,
    backgroundNotifications: true,
  });
});

test(
  'migrates legacy farmslot-attention-alerts and keeps legacy getter/setter backwards compatible',
  withNotificationEnv(({ storage, events }) => {
    storage.setItem(
      'farmslot-attention-alerts',
      JSON.stringify({ attentionEnabled: false, sound: false, backgroundNotifications: true }),
    );
    const migrated = getNotificationPreferences();
    assert.equal(migrated.enabled, false);
    assert.equal(migrated.sound, false);
    assert.equal(migrated.backgroundNotifications, true);
    assert.equal(migrated.categories.decisions, true);

    setNotificationPreferences({
      ...migrated,
      enabled: true,
      watchlistOnly: true,
      categories: { ...migrated.categories, runCompleted: false },
    });
    assert.ok(storage.getItem(NOTIFICATION_PREFS_KEY));
    assert.ok(events.includes(NOTIFICATION_PREFERENCES_CHANGED));
    assert.ok(events.includes(ATTENTION_PREFERENCES_CHANGED));

    // Legacy setter preserves new fields like watchlistOnly and categories.
    setAttentionAlertPreferences({
      attentionEnabled: true,
      sound: true,
      backgroundNotifications: false,
    });
    assert.deepEqual(getAttentionAlertPreferences(), {
      attentionEnabled: true,
      sound: true,
      backgroundNotifications: false,
    });
    const afterLegacyWrite = getNotificationPreferences();
    assert.equal(afterLegacyWrite.watchlistOnly, true);
    assert.equal(afterLegacyWrite.categories.runCompleted, false);
  }),
);

test(
  'snoozeNotifications and clearNotificationSnooze gate notify() cleanly',
  withNotificationEnv(({ created }) => {
    const now = Date.now();
    const snoozed = snoozeNotifications(60_000, now);
    assert.equal(snoozed.snoozedUntilMs, now + 60_000);

    notify('Suppressed while snoozed', {
      body: 'Should not fire',
      tag: 'snooze-test-1',
      category: 'decisions',
      dedupe: false,
    });
    assert.equal(created.length, 0);

    clearNotificationSnooze();
    assert.equal(getNotificationPreferences().snoozedUntilMs, null);

    notify('Delivered after resume', {
      body: 'Should fire',
      tag: 'snooze-test-2',
      category: 'decisions',
      dedupe: false,
    });
    assert.equal(created.length, 1);
    assert.equal(created[0]?.title, 'Delivered after resume');
  }),
);

test(
  'notify() honors category toggles and watchlistOnly focus mode',
  withNotificationEnv(({ created }) => {
    const base = getNotificationPreferences();
    setNotificationPreferences({
      ...base,
      watchlistOnly: true,
      categories: { ...base.categories, copilot: false },
    });

    // Unwatched run completion is suppressed by watchlistOnly.
    notify('Unwatched run', {
      category: 'runCompleted',
      isWatched: false,
      dedupe: false,
    });
    assert.equal(created.length, 0);

    // Watched run failure delivers.
    notify('Watched failure', {
      category: 'runFailed',
      isWatched: true,
      dedupe: false,
    });
    assert.equal(created.length, 1);

    // Disabled category suppresses Co-Pilot even though Co-Pilot bypasses watchlistOnly.
    notify('Muted copilot', {
      category: 'copilot',
      dedupe: false,
    });
    assert.equal(created.length, 1);

    // Decisions still deliver under watchlistOnly when decisions category is enabled.
    notify('Approval gate', {
      category: 'decisions',
      isWatched: false,
      dedupe: false,
    });
    assert.equal(created.length, 2);
  }),
);

test(
  'sendTestNotification delivers OS notification when granted even while tab is focused',
  withNotificationEnv(async ({ created, setFocus, setPermission }) => {
    setFocus(true);
    setPermission('granted');
    assert.equal(getNotificationPermissionState(), 'granted');

    const result = await sendTestNotification();
    assert.equal(result.delivered, 'os');
    assert.equal(result.permission, 'granted');
    assert.equal(created.length, 1);
    assert.equal(created[0]?.title, 'Farmslot test alert');

    setPermission('default');
    const fallback = await sendTestNotification();
    assert.equal(fallback.delivered, 'sound-only');
    assert.equal(fallback.permission, 'default');
  }),
);

test(
  'notify prefers the Vite-fingerprinted PNG over earlier SVG/ICO favicons in document order',
  withNotificationEnv(({ created, setFocus, setPermission, setDocumentLinks }) => {
    setFocus(false);
    setPermission('granted');
    setDocumentLinks([
      { rel: 'icon', href: 'https://farmslot.local/cc/assets/favicon-C3LVfJXz.svg' },
      { rel: 'icon', href: 'https://farmslot.local/cc/assets/favicon-CBs2IKhv.ico' },
      {
        rel: 'apple-touch-icon',
        href: 'https://farmslot.local/cc/assets/apple-touch-icon-CXI0Bjgg.png',
      },
    ]);

    notify('Slot ready', { body: 'Build finished', dedupe: false });
    assert.equal(created.length, 1);
    assert.equal(
      created[0]?.options?.icon,
      'https://farmslot.local/cc/assets/apple-touch-icon-CXI0Bjgg.png',
    );
  }),
);
