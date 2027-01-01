import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeAccountObservation } from '@farmslot/protocol';

import { type SetupProbes, setupSection } from './gateway-doctor-setup.js';

const observedAt = '2027-01-01T00:00:00.000Z';
const account = (
  runner: string,
  login: NativeAccountObservation['login'],
  installed = true,
): NativeAccountObservation => ({
  runner,
  login,
  installed,
  mode: 'unknown',
  identityQuality: 'unavailable',
  observedAt,
});

const probes = (overrides: Partial<SetupProbes> = {}): SetupProbes => ({
  runner: async (runner) =>
    account(runner, runner === 'codex' ? 'authenticated' : 'signed-out', runner !== 'pi'),
  github: async () => ({ accounts: [], checkedAt: observedAt }),
  voice: () => ({ enabled: false, maxDurationSec: 0, maxBytes: 0, acceptedMimeTypes: [] }),
  machine: () => 'mac-1',
  ...overrides,
});

test('each blocker names the command that settles it and where to run it', async () => {
  const { checks } = await setupSection(probes());
  const seen = checks.map(({ id, ok, warn, signIn }) => [id, ok, !!warn, signIn]);
  assert.deepEqual(seen, [
    ['runner:claude', true, true, { command: 'claude auth login', machine: 'mac-1' }],
    ['runner:codex', true, false, undefined],
    ['runner:pi', true, true, undefined],
    ['github', true, true, { command: 'gh auth login --hostname github.com', machine: 'mac-1' }],
    ['voice', true, true, undefined],
  ]);
});

test('without a node on the gateway machine, the command is all there is', async () => {
  const { checks } = await setupSection(probes({ machine: () => undefined }));
  const claude = checks.find(({ id }) => id === 'runner:claude');
  assert.deepEqual(claude?.signIn, { command: 'claude auth login' });
});

test('a CLI that never answers does not hold back the others', async () => {
  const { checks } = await setupSection(
    probes({
      runner: (runner) =>
        runner === 'codex'
          ? new Promise(() => undefined)
          : Promise.resolve(account(runner, 'authenticated')),
    }),
    20,
  );
  const codex = checks.find(({ id }) => id === 'runner:codex');
  assert.equal(codex?.detail, 'did not answer in time');
  assert.equal(codex?.signIn?.machine, 'mac-1');
  assert.equal(checks.find(({ id }) => id === 'runner:claude')?.warn, undefined);
});
