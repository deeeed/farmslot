// @farmslot:serial — reads its pool through the gateway config module, imported statically.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { NativeSessionClient } from '@farmslot/agent-runtime/native';
import { NativeHostObservation } from '@farmslot/agent-runtime/native/observation';
import { routeNativeProfile } from '@farmslot/agent-runtime/native/profile-service';
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import { Methods, type NativeAccountObservation } from '@farmslot/protocol';

import { readSlotPools } from '../core/config.js';
import { createGatewayAuthRuntime } from '../security/auth.js';

import { GatewayNativeObservations } from './native-observations.js';

const ENV = [
  'FARMSLOT_POOL_DIR',
  'FARMSLOT_HOME',
  'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID',
  'FARMSLOT_AGY_EXECUTABLE',
] as const;
const DEADLINE = { timeout: 5_000 };

/**
 * A local gateway source whose arming attempts are scripted: each `start()` runs the next
 * scripted step first (hold or fail). Records every digest applied after `applied` is reset.
 */
async function armingFixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'native-arming-pool-edit-'));
  const farmHome = join(root, 'farm-home');
  const poolDir = join(root, 'pool');
  const stateRoot = join(root, 'local-state');
  const agy = join(root, 'bin', 'agy');
  for (const dir of [farmHome, poolDir, join(root, 'profile'), dirname(agy)])
    mkdirSync(dir, { recursive: true });
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  chmodSync(stateRoot, 0o700);
  writeFileSync(agy, '#!/bin/sh\necho 1.5.30\n', { mode: 0o700 });
  const writePool = (name: string) =>
    writeFileSync(
      join(poolDir, name),
      JSON.stringify({
        machine: 'local-arming',
        project: name,
        host: 'localhost',
        ssh_user: process.env.USER || 'operator',
        os: process.platform,
        platform: 'cli',
        antigravity_path: agy,
        slots: [{ id: `slot-${name}`, enabled: true, mode: 'dispatch', repo: root, session: 's' }],
      }),
    );

  const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  let observations: GatewayNativeObservations | undefined;
  // Teardown cancels a parked arming rather than releasing it: a released one would run the real
  // start() after dispose and could leave watchers that keep the file alive. Order: cancel, let
  // started work settle (bounded), dispose, then delete the fixture directory.
  const parked: Array<() => void> = [];
  const starts: Array<Promise<void>> = [];
  t.after(async () => {
    for (const cancel of parked) cancel();
    // A cancelled start rejects; the test already reported its own failure.
    await Promise.race([Promise.allSettled(starts), delay(1_000, undefined, { ref: false })]);
    observations?.dispose();
    for (const key of ENV)
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    rmSync(root, { recursive: true, force: true });
  });
  process.env.FARMSLOT_POOL_DIR = poolDir;
  process.env.FARMSLOT_HOME = farmHome;
  delete process.env.FARMSLOT_AGY_EXECUTABLE;
  const owner = createGatewayAuthRuntime({ FARMSLOT_HOME: farmHome }).writer.createPrincipal(
    { type: 'person', displayName: 'Arming Owner' },
    [{ role: 'admin' as const, scope: { kind: 'global' as const } }],
    'arming-owner',
  );
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
  t.mock.method(
    nativeRunnerDefinitions.antigravity.account,
    'observe',
    async (options: { executable?: string }): Promise<NativeAccountObservation> => ({
      runner: 'antigravity',
      installed: true,
      executable: options.executable,
      version: '1.5.30',
      login: 'authenticated',
      mode: 'subscription',
      identityQuality: 'unavailable',
      observedAt: new Date().toISOString(),
    }),
  );
  const client = new NativeSessionClient(stateRoot, 'local');
  await routeNativeProfile(client, owner.id, Methods.NATIVE_PROFILE_ADD, {
    profileId: 'work',
    runner: 'antigravity',
    directory: join(root, 'profile'),
  });

  const start = NativeHostObservation.prototype.start;
  const setConfig = NativeHostObservation.prototype.setExecutableConfig;
  const steps: Array<{ before: () => Promise<void>; after?: () => void }> = [];
  t.mock.method(
    NativeHostObservation.prototype,
    'start',
    async function (this: NativeHostObservation) {
      const step = steps.shift();
      try {
        await step?.before();
        return await start.call(this);
      } finally {
        step?.after?.();
      }
    },
  );
  const applied: string[] = [];
  t.mock.method(
    NativeHostObservation.prototype,
    'setExecutableConfig',
    function (this: NativeHostObservation, digest: string) {
      applied.push(digest);
      return setConfig.call(this, digest);
    },
  );
  observations = new GatewayNativeObservations(
    () => undefined,
    client,
    () => readSlotPools(),
  );
  return {
    observations,
    owner: owner.id,
    applied,
    startLocal() {
      const starting = observations!.startLocal(owner.id);
      starts.push(starting);
      return starting;
    },
    writePool,
    poolEdited: () => observations!.catalogChanged({ scope: 'all', reason: 'pool' }),
    /** The next arming waits at entry until `release()`; `armed` resolves once it has run. */
    holdNextArming() {
      let entered!: () => void;
      const arrived = new Promise<void>((resolve) => (entered = resolve));
      // Settles with whether the arming may proceed. A gate cancelled before any arming reached
      // it is never awaited, so cancellation resolves instead of rejecting.
      let settle!: (proceed: boolean) => void;
      const gate = new Promise<boolean>((resolve) => (settle = resolve));
      const release = () => settle(true);
      parked.push(() => settle(false));
      let finished!: () => void;
      const armed = new Promise<void>((resolve) => (finished = resolve));
      steps.push({
        before: async () => {
          entered();
          if (!(await gate)) throw new Error('arming cancelled by fixture teardown');
        },
        after: finished,
      });
      return { entered: arrived, release, armed };
    },
    failNextArming() {
      steps.push({
        before: async () => {
          throw new Error('injected arming failure');
        },
      });
    },
    profileUnavailable: () =>
      assert.rejects(
        Promise.resolve().then(() => observations!.localProfileStatus(owner.id, 'work')),
        { code: 'NATIVE_PROFILES_UNAVAILABLE' },
      ),
  };
}

test(
  'a pool edit while startup arming is held keeps its ambiguity over the older digest',
  DEADLINE,
  async (t) => {
    const f = await armingFixture(t);
    f.writePool('aux-a.json');
    const arming = f.holdNextArming();
    const starting = f.startLocal();
    await arming.entered;
    f.writePool('aux-b.json'); // Two pools now claim the local machine: its executables are ambiguous.
    f.poolEdited();
    arming.release();
    await starting;
    assert.deepEqual(f.applied, [], 'the older digest was applied over the pool edit');
    await f.profileUnavailable();
  },
);

test(
  'a pool edit while a re-arm is held keeps its ambiguity over the older digest',
  DEADLINE,
  async (t) => {
    const f = await armingFixture(t);
    f.writePool('aux-a.json');
    f.failNextArming();
    await assert.rejects(f.startLocal(), /injected arming failure/);
    // A pool edit on a source that is not ready re-arms it through `retry()`; hold that arming.
    const arming = f.holdNextArming();
    f.writePool('aux-a.json');
    f.poolEdited();
    await arming.entered;
    const before = f.applied.length; // The re-arm path applies its digest once before retry().
    f.writePool('aux-b.json');
    f.poolEdited();
    arming.release();
    await arming.armed; // The re-arm ran; its caller's continuation runs next.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      f.applied.slice(before),
      [],
      'the older digest was applied over the pool edit',
    );
    await f.profileUnavailable();
  },
);
