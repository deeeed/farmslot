import assert from 'node:assert/strict';
import test from 'node:test';

import { type NativeSessionEvent, NativeSessionEventTypes } from '@farmslot/protocol';

import { CopilotConversationAlertTracker } from './copilot-notification-monitor.js';

function makeEvent(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'copilot-1',
    sequence,
    generation: 'gen-1',
    at: '2026-12-06T00:00:00Z',
    type,
    ...extra,
  };
}

test('CopilotConversationAlertTracker stays quiet on initial hydration and fires on live reply completion', () => {
  const tracker = new CopilotConversationAlertTracker();

  const initialEvents = [
    makeEvent(1, NativeSessionEventTypes.TURN_STARTED, { turnId: 't0' }),
    makeEvent(2, NativeSessionEventTypes.TEXT_DELTA, { turnId: 't0', text: 'Old reply' }),
    makeEvent(3, NativeSessionEventTypes.TURN_COMPLETED, { turnId: 't0', status: 'completed' }),
  ];

  assert.deepEqual(
    tracker.observe({ session: { id: 'copilot-1', state: 'idle' }, events: initialEvents }, true),
    [],
  );

  // Streaming turn starts.
  const streamingEvents = [
    ...initialEvents,
    makeEvent(4, NativeSessionEventTypes.TURN_STARTED, { turnId: 't1' }),
    makeEvent(5, NativeSessionEventTypes.TEXT_DELTA, { turnId: 't1', text: 'Working on it... ' }),
  ];
  assert.deepEqual(
    tracker.observe(
      { session: { id: 'copilot-1', state: 'running' }, events: streamingEvents },
      true,
    ),
    [],
  );

  // Turn completes and session returns to idle.
  const doneEvents = [
    ...streamingEvents,
    makeEvent(6, NativeSessionEventTypes.TEXT_DELTA, {
      turnId: 't1',
      text: 'All checks passed cleanly.',
    }),
    makeEvent(7, NativeSessionEventTypes.TURN_COMPLETED, { turnId: 't1', status: 'completed' }),
  ];
  const alerts = tracker.observe(
    { session: { id: 'copilot-1', state: 'idle' }, events: doneEvents },
    true,
  );
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.kind, 'reply');
  assert.equal(alerts[0]?.title, 'Co-Pilot replied');
  assert.match(alerts[0]?.body ?? '', /Working on it\.\.\. All checks passed cleanly\./);

  // Re-observing the same snapshot does not duplicate.
  assert.deepEqual(
    tracker.observe({ session: { id: 'copilot-1', state: 'idle' }, events: doneEvents }, true),
    [],
  );
});

test('CopilotConversationAlertTracker emits a card alert when a new interactive card arrives', () => {
  const tracker = new CopilotConversationAlertTracker();

  // Seed hydrated empty session.
  tracker.observe({ session: { id: 'copilot-1', state: 'idle' }, events: [] }, true);

  const cardMarkdown = [
    'Please confirm deployment:',
    '```farmslot-card',
    JSON.stringify({
      version: 1,
      id: 'card-deploy-1',
      kind: 'choice',
      title: 'Deploy staging build?',
      detail: 'Choose whether to promote the staging build.',
      questions: [
        {
          id: 'q1',
          prompt: 'Promote staging build now?',
          options: [
            { id: 'yes', label: 'Deploy' },
            { id: 'no', label: 'Hold' },
          ],
        },
      ],
    }),
    '```',
  ].join('\n');

  const events = [
    makeEvent(1, NativeSessionEventTypes.TURN_STARTED, { turnId: 't2' }),
    makeEvent(2, NativeSessionEventTypes.TEXT_DELTA, { turnId: 't2', text: cardMarkdown }),
  ];

  const cardAlerts = tracker.observe(
    { session: { id: 'copilot-1', state: 'running' }, events },
    true,
  );
  assert.equal(cardAlerts.length, 1);
  assert.equal(cardAlerts[0]?.kind, 'card');
  assert.equal(cardAlerts[0]?.title, 'Deploy staging build?');
  assert.match(cardAlerts[0]?.body ?? '', /Choose whether to promote/);

  // Turn finishing right after the card already alerted should not send a redundant reply alert.
  const finishedAlerts = tracker.observe(
    {
      session: { id: 'copilot-1', state: 'idle' },
      events: [
        ...events,
        makeEvent(3, NativeSessionEventTypes.TURN_COMPLETED, { turnId: 't2', status: 'completed' }),
      ],
    },
    true,
  );
  assert.deepEqual(finishedAlerts, []);
});

test('CopilotConversationAlertTracker does not alert for a pre-hydration reply when waiting transitions to idle', () => {
  const tracker = new CopilotConversationAlertTracker();

  const hydratedEvents = [
    makeEvent(1, NativeSessionEventTypes.TURN_STARTED, { turnId: 't0' }),
    makeEvent(2, NativeSessionEventTypes.TEXT_DELTA, {
      turnId: 't0',
      text: 'Reply written before hydration',
    }),
  ];

  assert.deepEqual(
    tracker.observe(
      { session: { id: 'copilot-1', state: 'waiting' }, events: hydratedEvents },
      true,
    ),
    [],
  );

  assert.deepEqual(
    tracker.observe({ session: { id: 'copilot-1', state: 'idle' }, events: hydratedEvents }, true),
    [],
  );
});
