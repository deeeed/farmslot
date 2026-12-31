import assert from 'node:assert/strict';
import test from 'node:test';

import {
  afterLeadInput,
  afterWorkerObservation,
  LEAD_REMINDER_MS,
  leadReminderDue,
  leadWaitMs,
} from './lead-driven-state.js';

const T0 = Date.parse('2026-12-31T10:00:00.000Z');
const start = {
  leadDriven: true as const,
  waitingOn: 'worker' as const,
  waitingSince: new Date(T0).toISOString(),
  leadWaitMs: 0,
  turnCount: 0,
  steerCount: 0,
};
const idle = (turn?: string) => ({ state: 'idle', lastTurnStartedAt: turn });

test('a finished turn hands the run to the lead and counts once', () => {
  const ended = afterWorkerObservation(start, idle('t1'), 0, T0 + 1000);
  assert.equal(ended.waitingOn, 'lead');
  assert.equal(ended.turnCount, 1);
  assert.equal(afterWorkerObservation(ended, idle('t1'), 0, T0 + 9000).turnCount, 1);
});

test('input before the next turn starts does not flip back to the lead', () => {
  const ended = afterWorkerObservation(start, idle('t1'), 0, T0 + 1000);
  const sent = afterLeadInput(ended, { speaker: 'Lead' }, T0 + 11_000);
  assert.equal(sent.leadWaitMs, 10_000);
  assert.equal(afterWorkerObservation(sent, idle('t1'), 0, T0 + 12_000).waitingOn, 'worker');
  assert.equal(afterWorkerObservation(sent, idle('t1'), 0, T0 + 200_000).waitingOn, 'lead');
  const second = afterWorkerObservation(sent, idle('t2'), 0, T0 + 13_000);
  assert.equal(second.turnCount, 2);
});

test('steering counts separately and keeps the worker turn', () => {
  const steered = afterLeadInput(start, { speaker: 'Arthur', steer: true }, T0 + 5);
  assert.equal(steered.steerCount, 1);
  assert.equal(steered.waitingOn, 'worker');
  assert.equal(steered.lastSpeaker?.label, 'Arthur');
});

test('a question waits on the lead without ending the turn', () => {
  const asked = afterWorkerObservation(start, { state: 'waiting' }, 1, T0 + 1000);
  assert.equal(asked.waitingOn, 'lead');
  assert.equal(asked.turnCount, 0);
});

test('a stopped worker changes nothing', () => {
  assert.equal(afterWorkerObservation(start, { state: 'failed' }, 0, T0 + 1000), start);
});

test('one reminder is due after four hours on the lead', () => {
  const ended = afterWorkerObservation(start, idle('t1'), 0, T0);
  assert.equal(leadReminderDue(ended, T0 + LEAD_REMINDER_MS - 1), false);
  assert.equal(leadReminderDue(ended, T0 + LEAD_REMINDER_MS), true);
  assert.equal(leadReminderDue({ ...ended, leadReminderAt: 'x' }, T0 + LEAD_REMINDER_MS), false);
  assert.equal(leadWaitMs(ended, T0 + 5000), 5000);
});
