import assert from 'node:assert/strict';
import test from 'node:test';

import { type NativeSessionEvent, NativeSessionEventTypes } from '@farmslot/protocol';

import {
  CompanionCopilotAlertTracker,
  shouldNotifyCopilotForAppContext,
} from './copilot-notification-monitor';

function makeEvent(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'copilot-companion',
    sequence,
    generation: 'gen-1',
    at: '2026-12-06T00:00:00Z',
    type,
    ...extra,
  };
}

test('shouldNotifyCopilotForAppContext alerts when backgrounded or away from Co-Pilot', () => {
  assert.equal(
    shouldNotifyCopilotForAppContext({ appState: 'background', pathname: '/(tabs)/copilot' }),
    true,
  );
  assert.equal(
    shouldNotifyCopilotForAppContext({ appState: 'active', pathname: '/(tabs)/runs' }),
    true,
  );
  assert.equal(
    shouldNotifyCopilotForAppContext({ appState: 'active', pathname: '/(tabs)/copilot' }),
    false,
  );
  assert.equal(
    shouldNotifyCopilotForAppContext({ appState: 'active', pathname: '/copilot' }),
    false,
  );
});

test('CompanionCopilotAlertTracker fires on live turn reply and interactive card without hydrating noise', () => {
  const tracker = new CompanionCopilotAlertTracker();

  assert.deepEqual(
    tracker.observe(
      {
        session: { id: 'copilot-companion', state: 'idle' },
        events: [
          makeEvent(1, NativeSessionEventTypes.TEXT_DELTA, {
            turnId: 't0',
            text: 'Hydrated reply',
          }),
          makeEvent(2, NativeSessionEventTypes.TURN_COMPLETED, {
            turnId: 't0',
            status: 'completed',
          }),
        ],
      },
      true,
    ),
    [],
  );

  // Live turn completes with reply.
  tracker.observe(
    {
      session: { id: 'copilot-companion', state: 'running' },
      events: [
        makeEvent(3, NativeSessionEventTypes.TURN_STARTED, { turnId: 't1' }),
        makeEvent(4, NativeSessionEventTypes.TEXT_DELTA, {
          turnId: 't1',
          text: 'PR #12 is ready.',
        }),
      ],
    },
    true,
  );

  const replyAlerts = tracker.observe(
    {
      session: { id: 'copilot-companion', state: 'idle' },
      events: [
        makeEvent(3, NativeSessionEventTypes.TURN_STARTED, { turnId: 't1' }),
        makeEvent(4, NativeSessionEventTypes.TEXT_DELTA, {
          turnId: 't1',
          text: 'PR #12 is ready.',
        }),
        makeEvent(5, NativeSessionEventTypes.TURN_COMPLETED, { turnId: 't1', status: 'completed' }),
      ],
    },
    true,
  );
  assert.equal(replyAlerts.length, 1);
  assert.equal(replyAlerts[0]?.kind, 'reply');
  assert.equal(replyAlerts[0]?.body, 'PR #12 is ready.');

  // Live interactive card fires immediately.
  const cardText = [
    '```farmslot-card',
    JSON.stringify({
      version: 1,
      id: 'card-1',
      kind: 'choice',
      title: 'Confirm release',
      detail: 'Ship v1.2 now?',
      questions: [
        {
          id: 'q1',
          prompt: 'Proceed?',
          options: [
            { id: 'yes', label: 'Yes' },
            { id: 'no', label: 'No' },
          ],
        },
      ],
    }),
    '```',
  ].join('\n');

  const cardAlerts = tracker.observe(
    {
      session: { id: 'copilot-companion', state: 'running' },
      events: [
        makeEvent(6, NativeSessionEventTypes.TURN_STARTED, { turnId: 't2' }),
        makeEvent(7, NativeSessionEventTypes.TEXT_DELTA, { turnId: 't2', text: cardText }),
      ],
    },
    true,
  );
  assert.equal(cardAlerts.length, 1);
  assert.equal(cardAlerts[0]?.kind, 'card');
  assert.equal(cardAlerts[0]?.title, 'Confirm release');
});
