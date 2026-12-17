import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const home = await mkdtemp(path.join(os.tmpdir(), 'refinement-transport-'));
const previousHome = process.env.FARMSLOT_HOME;
process.env.FARMSLOT_HOME = home;

after(async () => {
  if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
  else process.env.FARMSLOT_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const settings = await import('../methods/session-transport-settings.js');
const { resolveRefinementTransport } = await import('./transport.js');

test('the operator default is Farmslot Chat until saved, then persists', async () => {
  assert.deepEqual(await settings.readSessionTransportSettings(), {
    defaultTransport: 'native',
    configured: false,
  });
  assert.deepEqual(await settings.writeSessionTransportSettings({ defaultTransport: 'tmux' }), {
    defaultTransport: 'tmux',
    configured: true,
  });
  assert.deepEqual(await settings.readSessionTransportSettings(), {
    defaultTransport: 'tmux',
    configured: true,
  });
  await assert.rejects(
    settings.writeSessionTransportSettings({ defaultTransport: 'screen' }),
    /native or tmux/,
  );
  await settings.writeSessionTransportSettings({ defaultTransport: 'native' });
  assert.equal((await settings.readSessionTransportSettings()).defaultTransport, 'native');
});

test('refinement transport follows the operator default and keeps live tmux', async () => {
  const base = { requested: undefined, runner: 'claude', chatAvailable: true, liveTmux: false };
  await settings.writeSessionTransportSettings({ defaultTransport: 'native' });
  assert.equal(await resolveRefinementTransport(base), 'native');
  assert.equal(await resolveRefinementTransport({ ...base, liveTmux: true }), 'tmux');
  assert.equal(await resolveRefinementTransport({ ...base, runnerCommand: 'my-refiner' }), 'tmux');
  assert.equal(await resolveRefinementTransport({ ...base, runner: 'my-fork' }), 'tmux');
  assert.equal(await resolveRefinementTransport({ ...base, safetyTier: 'full-auto' }), 'tmux');
  assert.equal(await resolveRefinementTransport({ ...base, chatAvailable: false }), 'tmux');

  await settings.writeSessionTransportSettings({ defaultTransport: 'tmux' });
  assert.equal(await resolveRefinementTransport(base), 'tmux');
  assert.equal(await resolveRefinementTransport({ ...base, requested: 'native' }), 'native');
  assert.equal(
    await resolveRefinementTransport({ ...base, requested: 'native', liveTmux: true }),
    'native',
  );
  await assert.rejects(
    resolveRefinementTransport({ ...base, requested: 'native', runnerCommand: 'my-refiner' }),
    /unavailable for a custom refinement command/,
  );
  await assert.rejects(
    resolveRefinementTransport({ ...base, requested: 'native', chatAvailable: false }),
    /without a native session owner/,
  );
  await assert.rejects(resolveRefinementTransport({ ...base, requested: 'pty' }), /native or tmux/);
});
