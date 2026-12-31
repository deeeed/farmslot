import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import {
  afterLeadInput,
  afterSteer,
  afterWorkerObservation,
  LEAD_REMINDER_MS,
  leadCloseInterrupted,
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

test('a steer counts once per command and keeps the worker turn', () => {
  const steered = afterSteer(afterLeadInput(start, { speaker: 'Arthur' }, T0 + 5), 'c1');
  assert.equal(steered.steerCount, 1);
  assert.equal(steered.waitingOn, 'worker');
  assert.equal(steered.lastSpeaker?.label, 'Arthur');
  assert.equal(afterSteer(steered, 'c1'), steered);
  const second = afterSteer(steered, 'c2');
  assert.equal(second.steerCount, 2);
  assert.equal(afterSteer(second, 'c1'), second, 'an older steer sent again');
});

const running = (turn: string) => ({ state: 'running', lastTurnStartedAt: turn });
type Observed = Parameters<typeof afterWorkerObservation>[1];
const observe = (...reads: Observed[]) =>
  reads.reduce(
    (state: Parameters<typeof afterWorkerObservation>[0], read, index) =>
      afterWorkerObservation(state, read, 0, T0 + index * 1000),
    start,
  );

test('turns that queued input runs back to back are all counted', () => {
  const both = [running('t1'), { ...idle('t1'), queuedCount: 1 }, running('t2'), idle('t2')];
  assert.equal(observe(...both).turnCount, 2);
  // No read has to land between the two turns.
  assert.equal(observe(running('t1'), running('t2'), idle('t2')).turnCount, 2);
  // Nor to land on a turn at all: the host counts them.
  assert.equal(observe(running('t1'), { ...idle('t3'), turnCount: 3 }).turnCount, 3);
  const queued = observe(running('t1'), { ...idle('t1'), queuedCount: 1 });
  assert.equal(queued.waitingOn, 'worker');
});

test('a read that arrives late changes nothing', () => {
  const second = observe(running('t1'), idle('t1'), running('t2'));
  assert.equal(second.turnCount, 1);
  assert.equal(afterWorkerObservation(second, idle('t1'), 0, T0 + 9000), second);
  const ended = observe(running('t1'), idle('t1'), idle('t2'));
  assert.equal(afterWorkerObservation(ended, idle('t1'), 0, T0 + 9000), ended);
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

test('a close stopped halfway holds its run until the run ended or resumed with its PR', () => {
  const closeStartedAt = new Date(T0).toISOString();
  const run = (interactiveDev: object, status = 'monitoring') =>
    ({ status, engineState: { interactiveDev: { ...start, ...interactiveDev } } }) as Run;
  const noPr = { closeStartedAt, close: { outcome: 'no-pr', branchKept: true } };
  const withPr = { closeStartedAt, close: { outcome: 'pr', branchKept: true } };
  const linked = [{ action: 'link-pr-and-ci-watch', source: 'operator', timestamp: '' }];

  assert.equal(leadCloseInterrupted(run({})), false);
  assert.equal(leadCloseInterrupted(run({ closeStartedAt })), true);
  assert.equal(leadCloseInterrupted(run(noPr)), true);
  assert.equal(leadCloseInterrupted(run(noPr, 'done')), false);
  assert.equal(leadCloseInterrupted(run(withPr)), true);
  assert.equal(leadCloseInterrupted(run({ ...withPr, terminalActions: linked })), false);
});
