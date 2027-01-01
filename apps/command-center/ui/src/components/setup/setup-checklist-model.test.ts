import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewayDoctorCheck } from '@farmslot/protocol';

import { setupBlockers, setupSteps } from './setup-checklist-model.js';

const check = (id: string, warn = false): GatewayDoctorCheck => ({
  id,
  label: id,
  ok: true,
  warn,
  detail: '',
});
const section = (...checks: GatewayDoctorCheck[]) => ({
  id: 'setup' as const,
  label: 'First-run setup',
  checks,
});
const states = (facts: Parameters<typeof setupSteps>[0]) =>
  Object.fromEntries(setupSteps(facts).map(({ id, state }) => [id, state]));

test('nothing is called missing before the gateway has answered', () => {
  assert.deepEqual(states({ microphoneWorks: false }), {
    runner: 'checking',
    github: 'checking',
    microphone: 'todo',
    companion: 'checking',
    farm: 'todo',
  });
});

test('one signed-in runner is enough, and a warning is not a sign-in', () => {
  const runners = [check('runner:claude', true), check('runner:codex')];
  const facts = { microphoneWorks: false };
  const some = states({
    ...facts,
    section: section(...runners, check('github', true), check('companion', true)),
  });
  assert.deepEqual([some.runner, some.github, some.companion], ['ready', 'todo', 'todo']);
  const none = states({ ...facts, section: section(check('runner:claude', true)) });
  assert.equal(none.runner, 'todo');
});

test('the farm pack never blocks sessions', () => {
  const steps = setupSteps({
    section: section(check('runner:pi'), check('github'), check('voice', true), check('companion')),
    microphoneWorks: true,
  });
  assert.deepEqual(setupBlockers(steps), []);
});

test('a gateway that cannot say leaves the steps unknown, not checking for ever', () => {
  const unanswered = states({ microphoneWorks: false, unanswered: true });
  assert.deepEqual(
    [unanswered.runner, unanswered.github, unanswered.companion, unanswered.microphone],
    ['unknown', 'unknown', 'unknown', 'todo'],
  );
});
