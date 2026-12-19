// @farmslot:serial. Uses a real detached native host, supervisor, observation watcher, and drain monitor.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack, until } from './durability.test-support.js';
import { NativeHostDrainMonitor } from './host-drain.js';
import type { HostIdentity } from './ipc.js';
import { NativeHostObservation } from './observation.js';
import { alive, readJson } from './storage.js';

function skewHost(root: string): HostIdentity {
  const hostFile = join(root, 'host.json');
  const before = readJson<HostIdentity>(hostFile);
  writeFileSync(hostFile, JSON.stringify({ ...before, runtimeVersion: '0.0.0' }));
  return before;
}

test('drain-on-idle retires stale host without host-identity-invalid and re-hydrates idle standalone sessions cleanly', async (t) => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  const observation = new NativeHostObservation(
    client,
    'owner',
    () => undefined,
    fixture.root,
    async () => [],
  );
  const monitor = new NativeHostDrainMonitor(client, {
    pollIntervalMs: 60_000,
    onLog: () => undefined,
  });
  try {
    await client.warm();
    await observation.start();
    assert.equal(observation.current().ready, true);

    // Start two named standalone sessions: one idle (sparks), one mid-turn (harness-neon).
    const sparks = await client.create('owner', {
      runner: 'codex',
      cwd: fixture.cwd,
      name: 'sparks',
    });
    await client.send('owner', sparks.id, 'sparks-turn-1', 'first');
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', sparks.id)).state === 'idle');

    const harness = await client.create('owner', {
      runner: 'codex',
      cwd: fixture.cwd,
      name: 'harness-neon',
    });
    await client.send('owner', harness.id, 'harness-turn-1', 'first');
    await until(async () => (await client.inspect('owner', harness.id)).state === 'running');

    const before = skewHost(fixture.root);
    monitor.arm();

    // While harness-neon is running, drain must leave the host untouched.
    await monitor.tick();
    assert.equal(monitor.isArmed, true);
    assert.equal(readJson<HostIdentity>(join(fixture.root, 'host.json')).pid, before.pid);

    // Complete harness-neon's turn cleanly -> both sessions are idle -> drain retires, warms, and re-hydrates.
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', harness.id)).state === 'idle');

    await monitor.tick();
    assert.equal(monitor.isArmed, false);

    const after = readJson<HostIdentity>(join(fixture.root, 'host.json'));
    assert.notEqual(after.pid, before.pid, 'a fresh native host replaced the stale host');
    assert.equal(client.metadata().hostUpdatePending, undefined);

    // Both standalone sessions remain idle, named, live, and free of any failed-crash event.
    for (const original of [sparks, harness]) {
      const page = await client.read('owner', original.id, 0, 500);
      assert.equal(page.session.id, original.id);
      assert.equal(page.session.name, original.name);
      assert.equal(page.session.nativeSessionId, original.nativeSessionId);
      assert.equal(page.session.state, 'idle');
      assert.equal(page.session.processStopped, false);
      assert.equal(page.session.error, undefined);
      assert.equal(page.session.hostUpdatePending, undefined);
      assert.equal(
        page.events.some((event) => event.type === 'session.closed' && event.status === 'failed'),
        false,
        `session ${original.name} must not record a failed crash closure`,
      );
    }

    // Both re-hydrated sessions immediately accept new turns on the refreshed host.
    const followUp = await client.send('owner', harness.id, 'harness-turn-2', 'second');
    assert.equal(followUp.submitted, true);
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', harness.id)).state === 'idle');

    // Observation never reported host-identity-invalid across the graceful retirement and warm.
    assert.equal(
      warnings.some((line) => line.includes('host-identity-invalid')),
      false,
      `unexpected host-identity-invalid warning: ${warnings.join('\n')}`,
    );

    await client.close('owner', sparks.id);
    await client.close('owner', harness.id);
  } finally {
    monitor.dispose();
    observation.stop();
    await stopNativeStack(fixture);
  }
});

test('graceful idle retirement removes host.json on supervisor exit and a host crash closes an idle session without failing it', async () => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  client.setRefreshPolicy(async () => new Map());
  try {
    await client.warm();
    const idle = await client.create('owner', { runner: 'codex', cwd: fixture.cwd, name: 'clean' });
    await client.send('owner', idle.id, 't1', 'first');
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', idle.id)).state === 'idle');

    skewHost(fixture.root);
    assert.deepEqual(await client.refreshStaleHost(), { refreshed: true, busy: [] });
    assert.equal(
      existsSync(join(fixture.root, 'host.json')),
      false,
      'graceful retirement removes host.json before releasing lock',
    );

    // The next host records the gracefully retired idle session as closed (not failed), then
    // resumes it by itself: its state is `closed` only until that starts, its journal says so.
    await client.warm();
    await until(async () => {
      const { state, generation } = await client.inspect('owner', idle.id);
      return state === 'idle' && generation !== idle.generation;
    });
    const retired = await client.read('owner', idle.id, 0, 500);
    assert.equal(retired.session.error, undefined);
    assert.equal(retired.session.closedAt, undefined, 'a resumed session is not closed');
    const ends = retired.events.filter((event) => event.type === 'session.closed');
    assert.deepEqual(
      ends.map(({ generation, status }) => ({ generation, status })),
      [{ generation: idle.generation, status: undefined }],
    );

    // An unplanned host crash (SIGKILL) while idle lost no input: the session closes, not fails.
    const crashed = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    await client.send('owner', crashed.id, 't2', 'first');
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', crashed.id)).state === 'idle');
    const sup = readJson<HostIdentity>(join(fixture.root, 'host.json'));
    const hostPid = crashed.hostPid;
    process.kill(hostPid, 'SIGKILL');
    await until(() => !alive(sup.pid) && !alive(hostPid));

    await client.warm();
    const afterCrash = await client.inspect('owner', crashed.id);
    assert.equal(afterCrash.state, 'closed');
    assert.ok(afterCrash.closedAt);
    assert.equal(afterCrash.error, undefined);
    assert.match(afterCrash.recovery ?? '', /Native host stopped while this session was idle/);
  } finally {
    await stopNativeStack(fixture);
  }
});
