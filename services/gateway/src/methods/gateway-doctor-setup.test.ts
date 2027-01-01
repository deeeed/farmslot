import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';
import type { NativeAccountObservation } from '@farmslot/protocol';

import { pairedDevices, type SetupProbes, setupSection } from './gateway-doctor-setup.js';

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
  const { checks } = await setupSection(undefined, probes());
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
  const { checks } = await setupSection(undefined, probes({ machine: () => undefined }));
  const claude = checks.find(({ id }) => id === 'runner:claude');
  assert.deepEqual(claude?.signIn, { command: 'claude auth login' });
});

test('a CLI that never answers does not hold back the others', async () => {
  const { checks } = await setupSection(
    undefined,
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

test('an expired sign-in is a blocker, and Pi is told what to type', async () => {
  const { checks } = await setupSection(
    undefined,
    probes({
      runner: async (runner) =>
        runner === 'claude'
          ? { ...account(runner, 'authenticated'), authHealth: 'expired' }
          : account(runner, 'signed-out'),
    }),
  );
  const claude = checks.find(({ id }) => id === 'runner:claude');
  assert.deepEqual([claude?.warn, claude?.detail], [true, 'the sign-in has expired']);
  assert.equal(claude?.signIn?.command, 'claude auth login');
  const pi = checks.find(({ id }) => id === 'runner:pi');
  assert.deepEqual(pi?.signIn, { command: 'pi', next: '/login', machine: 'mac-1' });
});

test('a phone is a Companion session or a paired service, never a node or another client', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'doctor-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = new CredentialStoreRuntime({ FARMSLOT_HOME: home });
  const writer = new CredentialStoreWriter(runtime, true);
  const roles = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
  const owner = writer.createPrincipal({ type: 'person', displayName: 'Owner' }, roles);
  const node = writer.createPrincipal({ type: 'node', displayName: 'Mac', machine: 'mac-1' }, []);
  writer.issueCredential(node.id, 'Mac', 'paired');
  const generation = owner.generation ?? 0;
  await writer.issuePersonSession(owner.id, generation, {
    deviceName: 'Browser',
    deviceKind: 'command-center',
  });
  assert.deepEqual(pairedDevices(runtime.snapshot()), []);
  await writer.issuePersonSession(owner.id, generation, {
    deviceName: 'Phone',
    deviceKind: 'companion',
  });
  writer.provisionPairedServicePrincipal('Tablet', roles, 'Tablet');
  const store = runtime.snapshot();
  assert.deepEqual(pairedDevices(store), ['Phone', 'Tablet']);
  const ended = Date.parse(store.personSessions[1]!.refreshExpiresAt) + 1;
  assert.deepEqual(pairedDevices(store, ended), ['Tablet']);
  const { checks } = await setupSection(store, probes());
  assert.equal(checks.find(({ id }) => id === 'companion')?.detail, 'Phone, Tablet');
});
