import assert from 'node:assert/strict';
import test from 'node:test';

import type { PendingDecision } from '@farmslot/protocol';

import {
  MAX_RECENT_ACTIVITY,
  NotificationTrayModel,
  type TrayItem,
} from './notification-tray-model.js';

type DecisionNotice = Pick<
  PendingDecision,
  'id' | 'type' | 'title' | 'description' | 'slotId' | 'runMeta'
>;
const decision = (id: string): DecisionNotice => ({
  id,
  type: 'engine_human_gate',
  title: 'Review requested',
  description: 'Inspect the recorded result',
  slotId: 'slot-1',
  runMeta: { runId: 'run-1', flowType: 'dev', ticketOrPr: 'TASK-1' },
});

test('one subject alerts once while open, clears from current facts and alerts when it returns', () => {
  const alerts: string[] = [];
  const model = new NotificationTrayModel((item) => alerts.push(item.id));
  model.setOwner('owner-a');
  model.decisions('owner-a', [], true);
  model.decisions('owner-a', [decision('first'), decision('second')], true);
  assert.equal(model.items.length, 1);
  assert.equal(model.items[0]?.route, '#run/run-1');
  assert.deepEqual(alerts, ['run:run-1:decision']);
  model.decisions('owner-a', [decision('second')], true);
  model.decisions('owner-a', [decision('second')], false);
  model.decisions('owner-a', [decision('second')], true);
  assert.equal(
    alerts.length,
    1,
    'a reconnect or another decision for the same open subject is not a recurrence',
  );
  model.decisions('owner-a', [], true);
  assert.deepEqual(model.items, []);
  model.decisions('owner-a', [decision('third')], true);
  assert.equal(
    alerts.length,
    2,
    'a genuinely returned condition alerts without a time-window guess',
  );
});

test('first hydration is visible without ringing, and old authority callbacks cannot restore it', () => {
  const alerts: string[] = [];
  const model = new NotificationTrayModel((item) => alerts.push(item.id));
  model.setOwner('owner-a');
  model.decisions('owner-a', [decision('first')], true);
  assert.equal(model.items.length, 1);
  assert.deepEqual(alerts, []);
  model.setOwner('owner-b');
  model.decisions('owner-a', [decision('late')], true);
  assert.deepEqual(model.items, []);
});

test('several mounted readers share one quiet item and retain it until the last source clears', () => {
  const alerts: string[] = [];
  const model = new NotificationTrayModel((item) => alerts.push(item.id));
  model.setOwner('owner-a');
  const sourceA = {},
    sourceB = {};
  const item: TrayItem = {
    id: 'run:run-1:read',
    title: 'Could not refresh task progress',
    body: 'Unavailable',
    route: '#run/run-1',
    needsYou: false,
    current: true,
  };
  model.set(sourceA, 'owner-a', [item]);
  model.set(sourceB, 'owner-a', [item]);
  assert.equal(model.items.length, 1);
  model.clear(sourceA);
  assert.equal(model.items.length, 1);
  model.clear(sourceB);
  assert.deepEqual(model.items, []);
  assert.deepEqual(alerts, []);
});

test('slot conditions deduplicate without run metadata and distinct conditions stay separate', () => {
  const model = new NotificationTrayModel(() => assert.fail('Initial hydration must stay quiet'));
  model.setOwner('owner');
  model.decisions(
    'owner',
    [
      { ...decision('one'), runMeta: undefined },
      { ...decision('two'), runMeta: undefined },
      { ...decision('blocked'), type: 'blocked_alert', runMeta: undefined },
    ],
    true,
  );
  assert.equal(model.items.length, 2);
  assert.equal(model.items[0]?.route, '#slot/slot-1');
});

test('recent activity ring buffer deduplicates by id, enforces max 25, tracks unread, and resets on owner change', () => {
  const model = new NotificationTrayModel(() => {});
  model.setOwner('owner-a');

  // Wrong owner is ignored.
  assert.equal(
    model.pushActivity('owner-b', {
      id: 'wrong-owner',
      category: 'copilot',
      title: 'Ignored',
      body: 'Wrong owner',
      route: '#copilot',
    }),
    false,
  );
  assert.equal(model.activity.length, 0);

  // Deduplicates by id.
  assert.equal(
    model.pushActivity('owner-a', {
      id: 'evt-1',
      category: 'copilot',
      title: 'Co-Pilot replied',
      body: 'Summary ready',
      route: '#copilot',
      createdAt: 1000,
    }),
    true,
  );
  assert.equal(
    model.pushActivity('owner-a', {
      id: 'evt-1',
      category: 'copilot',
      title: 'Duplicate',
      body: 'Should be ignored',
      route: '#copilot',
      createdAt: 2000,
    }),
    false,
  );
  assert.equal(model.activity.length, 1);
  assert.equal(model.unreadCount, 1);

  // Ring buffer caps at MAX_RECENT_ACTIVITY (25) keeping newest first.
  for (let i = 2; i <= MAX_RECENT_ACTIVITY + 5; i += 1) {
    model.pushActivity('owner-a', {
      id: `evt-${i}`,
      category: 'runCompleted',
      title: `Run ${i} completed`,
      body: `Details ${i}`,
      route: `#run/run-${i}`,
      createdAt: i * 1000,
    });
  }
  assert.equal(model.activity.length, MAX_RECENT_ACTIVITY);
  assert.equal(model.activity[0]?.id, `evt-${MAX_RECENT_ACTIVITY + 5}`);
  assert.equal(model.unreadCount, MAX_RECENT_ACTIVITY);

  model.markActivityRead(`evt-${MAX_RECENT_ACTIVITY + 5}`);
  assert.equal(model.unreadCount, MAX_RECENT_ACTIVITY - 1);

  model.markAllRead();
  assert.equal(model.unreadCount, 0);

  model.clearActivity();
  assert.equal(model.activity.length, 0);

  // Owner switch clears activity buffer.
  model.pushActivity('owner-a', {
    id: 'evt-before-switch',
    category: 'runFailed',
    title: 'Run failed',
    body: 'Boom',
    route: '#run/boom',
  });
  assert.equal(model.activity.length, 1);
  model.setOwner('owner-b');
  assert.equal(model.activity.length, 0);
  assert.equal(model.unreadCount, 0);
});
