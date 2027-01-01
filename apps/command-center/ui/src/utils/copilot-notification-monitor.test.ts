import assert from 'node:assert/strict';
import test from 'node:test';

import {
  copilotConversationNeedsAttention,
  type InteractiveCardReceipt,
  type NativeSessionEvent,
  NativeSessionEventTypes,
} from '@farmslot/protocol';

import { CopilotConversationAlertTracker } from './copilot-notification-monitor.js';
import {
  notifyCardReceiptListeners,
  savePersistedCardReceipt,
} from './native-session-card-receipts.js';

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

test('needsAttention keeps an open decision card until it is answered, dismissed or replaced, never masked by later turns', () => {
  const tracker = new CopilotConversationAlertTracker();
  const card = (extra: string) =>
    '```farmslot-card\n{"version":1,"kind":"choice"' +
    extra +
    ',"title":"Pick","questions":[{"id":"q","prompt":"Which?","options":[{"label":"A"},{"label":"B"}]}]}\n```';
  const turn = (id: string, start: number, text: string) => [
    makeEvent(start, NativeSessionEventTypes.TURN_STARTED, { turnId: id }),
    makeEvent(start + 1, NativeSessionEventTypes.TEXT_DELTA, { turnId: id, text }),
    makeEvent(start + 2, NativeSessionEventTypes.TURN_COMPLETED, {
      turnId: id,
      status: 'completed',
    }),
  ];
  const user = (sequence: number, text: string) =>
    makeEvent(sequence, NativeSessionEventTypes.COMMAND_SUBMITTED, {
      commandId: `c${sequence}`,
      text,
    });
  const session = { id: 'copilot-1', executionNodeId: 'local', state: 'idle' as const };
  const idle = (events: NativeSessionEvent[], receipts?: Map<string, InteractiveCardReceipt>) =>
    copilotConversationNeedsAttention({ session, events }, receipts);

  assert.equal(idle(turn('t0', 1, 'All clear.')), false);
  const asked = turn('t0', 1, `Choose next:\n${card('')}`);
  assert.equal(idle(asked), true);
  // A queued worker callback and the reply to it do not close the earlier card.
  const callback = [...asked, user(4, '[worker] review finished'), ...turn('t1', 5, 'Noted.')];
  assert.equal(idle(callback), true);
  // Dismissing it (its receipt, keyed like the transcript card) closes it.
  const cardKey = 'local:copilot-1:2:0';
  assert.equal(idle(callback, new Map([[cardKey, { phase: 'dismissed' }]])), false);
  // So does the formatted reply sent from any device.
  assert.equal(idle([...callback, user(8, 'Selection \u2014 Pick\n- Which?: A')]), false);
  // A later card with the same id replaces it; the replacement is open.
  const replaced = [...turn('t0', 1, card(',"id":"pick"')), ...turn('t1', 4, card(',"id":"pick"'))];
  assert.equal(
    idle(replaced, new Map([['local:copilot-1:5:0', { phase: 'submitted', summary: 'A' }]])),
    false,
  );
  // Transient `waiting` without an open request (e.g. submitting a queued message) never raises attention.
  assert.equal(idle([]), false);
  assert.equal(
    copilotConversationNeedsAttention({
      session: { ...session, state: 'waiting' },
      events: [],
      pendingRequests: [],
    }),
    false,
  );
  assert.equal(
    tracker.needsAttention({
      session: { ...session, state: 'waiting' },
      events: [],
      pendingRequests: [],
    }),
    false,
  );
  // A genuine unanswered request (via pendingRequests or pendingRequestSince) still raises attention.
  const openRequest = {
    request: { id: 'req-1', title: 'Approve?' },
  };
  assert.equal(
    copilotConversationNeedsAttention({
      session: { ...session, state: 'waiting' },
      events: [],
      pendingRequests: [openRequest],
    }),
    true,
  );
  assert.equal(
    tracker.needsAttention({
      session: { ...session, state: 'waiting', pendingRequestSince: '2026-12-18T10:00:00Z' },
      events: [],
    }),
    true,
  );
  assert.equal(
    copilotConversationNeedsAttention({
      session: { ...session, state: 'waiting' },
      events: [],
      pendingRequests: [{ ...openRequest, responseState: 'unknown' }],
    }),
    false,
  );
  assert.equal(
    tracker.needsAttention({
      session: { ...session, state: 'waiting' },
      events: [],
      pendingRequests: [],
      metadataOmitted: { pendingRequests: 1 },
    }),
    true,
  );
});

test('a local receipt closes the badge, and streamed chunks reread no storage', () => {
  const store = new Map<string, string>();
  let storageReads = 0;
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => {
        storageReads += 1;
        return store.get(key) ?? null;
      },
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  try {
    notifyCardReceiptListeners(); // Drop receipts cached by earlier tests, read without storage.
    const attention: boolean[] = [];
    const tracker = new CopilotConversationAlertTracker((open) => attention.push(open));
    const session = { id: 'copilot-1', executionNodeId: 'local', state: 'idle' as const };
    const card =
      '```farmslot-card\n{"version":1,"kind":"choice","title":"Pick","questions":[{"id":"q","prompt":"Which?","options":[{"label":"A"},{"label":"B"}]}]}\n```';
    const events: NativeSessionEvent[] = [
      makeEvent(1, NativeSessionEventTypes.TURN_STARTED, { turnId: 't0' }),
      makeEvent(2, NativeSessionEventTypes.TEXT_DELTA, { turnId: 't0', text: card }),
      makeEvent(3, NativeSessionEventTypes.TURN_COMPLETED, { turnId: 't0', status: 'completed' }),
      makeEvent(4, NativeSessionEventTypes.TURN_STARTED, { turnId: 't1' }),
    ];
    assert.equal(tracker.needsAttention({ session, events: [...events] }), true);
    assert.equal(storageReads, 1);

    // A streamed reply that cannot complete a card reads no storage.
    for (let sequence = 5; sequence < 205; sequence += 1) {
      events.push(
        makeEvent(sequence, NativeSessionEventTypes.TEXT_DELTA, { turnId: 't1', text: 'x' }),
      );
      assert.equal(tracker.needsAttention({ session, events: [...events] }), true);
    }
    assert.equal(storageReads, 1);

    // Dismissing the card in a chat view writes its receipt and notifies: the badge clears.
    assert.equal(savePersistedCardReceipt('local:copilot-1:2:0', { phase: 'dismissed' }), true);
    notifyCardReceiptListeners();
    assert.deepEqual(attention, [false], 'the receipt listener rechecked the last snapshot');
    tracker.reset();
    notifyCardReceiptListeners();
    assert.deepEqual(attention, [false], 'a reset tracker rechecks nothing');
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
