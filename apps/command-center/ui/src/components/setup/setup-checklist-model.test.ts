import assert from 'node:assert/strict';
import test from 'node:test';

import type { CredentialListResult, GatewayDoctorCheck } from '@farmslot/protocol';

import { pairedDeviceCount, setupBlockers, setupSteps } from './setup-checklist-model.js';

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
  const facts = { microphoneWorks: false, pairedDevices: 0 };
  const some = states({ ...facts, section: section(...runners, check('github', true)) });
  assert.deepEqual([some.runner, some.github, some.companion], ['ready', 'todo', 'todo']);
  const none = states({ ...facts, section: section(check('runner:claude', true)) });
  assert.equal(none.runner, 'todo');
});

test('the farm pack never blocks sessions', () => {
  const steps = setupSteps({
    section: section(check('runner:pi'), check('github'), check('voice', true)),
    microphoneWorks: true,
    pairedDevices: 1,
  });
  assert.deepEqual(setupBlockers(steps), []);
});

test('only a paired credential still in force counts as a phone', () => {
  const credentials = [
    { origin: 'issued' },
    { origin: 'paired', revokedAt: '2026-12-01T00:00:00Z' },
    { origin: 'paired' },
  ];
  assert.equal(pairedDeviceCount({ credentials } as CredentialListResult), 1);
});
