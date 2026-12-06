import assert from 'node:assert/strict';
import test from 'node:test';

import { litBinding, litText } from '../../testing/lit-text.js';
import type { ActivityItem, TrayItem } from '../../utils/notification-tray-model.js';

import { NotificationTray, notificationTrayPopoverLazy } from './notification-tray.js';
import { NotificationTrayPopover } from './notification-tray-popover.js';

interface NotificationTrayInternals {
  open: boolean;
  now: number;
  refresh: () => void;
  render: () => unknown;
}

test('NotificationTrayPopover updates observation and activity ages when now advances with unchanged item references', () => {
  const baseMs = 1_700_000_000_000;
  const items: TrayItem[] = [
    {
      id: 'read:fleet',
      title: 'Fleet read stale',
      body: 'Showing saved fleet snapshot',
      route: '#fleet',
      needsYou: false,
      current: false,
      observedAt: baseMs - 15_000,
    },
  ];
  const activity: readonly ActivityItem[] = [
    {
      id: 'act-1',
      category: 'runCompleted',
      title: 'Run finished',
      body: 'All checks passed',
      route: '#runs',
      createdAt: baseMs - 10_000,
      read: false,
    },
  ];

  const popover = new NotificationTrayPopover();
  popover.items = items;
  popover.activity = activity;
  popover.unreadCount = 1;
  popover.snoozed = false;
  popover.snoozedUntilMs = null;
  popover.updateOpen = false;
  popover.now = baseMs;

  const firstText = litText(popover.render());
  assert.match(firstText, /15s old/);
  assert.match(firstText, /10s ago/);

  // Advance clock without replacing items/activity references.
  popover.now = baseMs + 65_000;
  const laterText = litText(popover.render());
  assert.match(laterText, /1m old/);
  assert.match(laterText, /1m ago/);
  assert.doesNotMatch(laterText, /15s old/);
  assert.doesNotMatch(laterText, /10s ago/);
});

test('NotificationTray refresh updates the .now prop passed to lazy popover so live ages keep ticking', async () => {
  const loaded = await notificationTrayPopoverLazy.load('popover');
  assert.equal(loaded, true);

  const originalNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const tray = new NotificationTray() as unknown as NotificationTrayInternals;
    tray.open = true;
    tray.now = fakeNow;

    assert.equal(litBinding(tray.render(), '.now='), 1_700_000_000_000);

    fakeNow += 5_000;
    tray.refresh();
    assert.equal(litBinding(tray.render(), '.now='), 1_700_000_005_000);
  } finally {
    Date.now = originalNow;
  }
});
