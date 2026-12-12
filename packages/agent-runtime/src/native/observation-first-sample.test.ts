import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeProfileStatusResult } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { NativeHostObservation, type NativeSourceReceipt } from './observation.js';
import { durableWrite } from './storage.js';

const STATUS: NativeProfileStatusResult = {
  profile: {
    id: 'profile',
    runner: 'codex',
    directory: '/',
    accountContextId: 'context',
    state: 'active',
  },
  account: {
    runner: 'codex',
    installed: true,
    login: 'authenticated',
    observedAt: '2026-12-12T00:00:00.000Z',
    mode: 'unknown',
    identityQuality: 'unavailable',
  },
  loginCommand: 'login',
};

class SettlingObservation extends NativeHostObservation {
  /** Settles after every scan already queued, including one a discarded sample started. */
  settled(): Promise<unknown> {
    return Promise.allSettled([this.scan()]);
  }
}

/** A source whose account samples are held until the test settles each one. */
function heldSource(t: import('node:test').TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'native-first-sample-'));
  const root = join(home, 'host');
  mkdirSync(join(root, 'sessions'), { recursive: true, mode: 0o700 });
  let revision = 0;
  const commitMetadata = () =>
    durableWrite(join(root, 'sessions', 'metadata.json'), { revision: String(++revision) });
  commitMetadata();
  const receipts: NativeSourceReceipt[] = [];
  const waiters: Array<{ match: (r: NativeSourceReceipt) => boolean; done: () => void }> = [];
  const samples: Array<{
    resolve: (s: NativeProfileStatusResult[]) => void;
    reject: (e: Error) => void;
  }> = [];
  let sampleStarted: (() => void) | undefined;
  const source = new SettlingObservation(
    new NativeSessionClient(root),
    'A',
    (receipt) => {
      receipts.push(receipt);
      for (const waiter of waiters.splice(0))
        if (waiter.match(receipt)) waiter.done();
        else waiters.push(waiter);
    },
    home,
    () =>
      new Promise<NativeProfileStatusResult[]>((resolve, reject) => {
        samples.push({ resolve, reject });
        sampleStarted?.();
      }),
  );
  t.after(() => {
    source.stop();
    for (const sample of samples) sample.resolve([]); // Settle anything a failed test left held.
    rmSync(home, { recursive: true, force: true });
  });
  return {
    source,
    /** macOS FSEvents may deliver the fixture's own writes while arming; production retries. */
    async arm() {
      for (let attempt = 1; ; attempt++) {
        try {
          return await source.retry();
        } catch (error) {
          const reason = (error as { reason?: string }).reason;
          if (reason !== 'arming-source-changed' || attempt === 3) throw error;
        }
      }
    },
    receipts,
    samples,
    commitMetadata,
    /** Resolves on the next published receipt that `match` accepts. */
    published: (match: (r: NativeSourceReceipt) => boolean) =>
      new Promise<void>((done) => waiters.push({ match, done })),
    /** Resolves once `count` account samples have started. */
    sampling: (count: number) =>
      new Promise<void>((resolve) => {
        sampleStarted = () => {
          if (samples.length >= count) resolve();
        };
        sampleStarted();
      }),
  };
}

const profiles = (r: NativeSourceReceipt) => r.ready && Boolean(r.changed?.includes('profiles'));
const UNAVAILABLE = { code: 'NATIVE_PROFILES_UNAVAILABLE' };
/** A held fixture that regresses fails here instead of at the file watchdog. */
const DEADLINE = { timeout: 5_000 };

test(
  'arming publishes sessions before a held account sample; profile reads never wait for it',
  DEADLINE,
  async (t) => {
    const f = heldSource(t);
    await f.arm();
    await f.sampling(1);
    assert.deepEqual(
      f.receipts.filter((r) => r.ready).map((r) => r.changed),
      [['native-session']],
    );
    // Concurrent first reads answer at once and start no sample of their own.
    await Promise.all([
      assert.rejects(f.source.profileStatus('profile'), UNAVAILABLE),
      assert.rejects(f.source.profileStatus('profile'), UNAVAILABLE),
    ]);
    assert.equal(f.samples.length, 1);
    const landed = f.published(profiles);
    f.samples[0]!.resolve([STATUS]);
    await landed;
    assert.equal((await f.source.profileStatus('profile')).account.login, 'authenticated');
    assert.equal(f.samples.length, 1);
  },
);

test('a session change during the first sample keeps the finished sample', DEADLINE, async (t) => {
  const f = heldSource(t);
  await f.arm();
  await f.sampling(1);
  const sessionsMoved = f.published((r) => Boolean(r.changed?.includes('native-session')));
  f.commitMetadata();
  await sessionsMoved;
  const landed = f.published(profiles);
  f.samples[0]!.resolve([STATUS]);
  await landed;
  assert.equal((await f.source.profileStatus('profile')).loginCommand, 'login');
  assert.equal(f.samples.length, 1, 'session metadata re-probed the accounts');
});

test(
  'a held session read outlives the first profiles publication; a profile read does not',
  DEADLINE,
  async (t) => {
    const f = heldSource(t);
    await f.arm();
    await f.sampling(1);
    let entered = 0;
    let reached!: () => void;
    const bothHeld = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const hold = async (value: string) => {
      if (++entered === 2) reached();
      await held;
      return value;
    };
    const sessions = f.source.read(() => hold('sessions'), true);
    const profileRead = f.source.read(() => hold('profiles'));
    await bothHeld;
    const landed = f.published(profiles);
    f.samples[0]!.resolve([STATUS]);
    await landed;
    release();
    assert.equal((await sessions).value, 'sessions');
    await assert.rejects(profileRead, { code: 'RESOURCE_OBSERVATION_CHANGED' });
  },
);

test(
  'a failed first sample keeps sessions ready and profiles unavailable, logged once',
  DEADLINE,
  async (t) => {
    const warnings: unknown[][] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
    const f = heldSource(t);
    await f.arm();
    await f.sampling(1);
    const landed = f.published(profiles);
    f.samples[0]!.reject(new Error('probe failed'));
    await landed;
    assert.equal((await f.source.fence()).ready, true);
    await assert.rejects(f.source.profileStatus('profile'), UNAVAILABLE);
    assert.equal(warnings.filter((args) => String(args[1]).includes('probe failed')).length, 1);
  },
);

test(
  'a failed probe from a retired arming leaves the first-failure log to the current arming',
  DEADLINE,
  async (t) => {
    const warnings: unknown[][] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
    const f = heldSource(t);
    await f.arm();
    await f.sampling(1);
    await f.arm(); // Re-arms: the first arming's sample is still held.
    const second = f.sampling(2);
    f.samples[0]!.reject(new Error('retired probe failed'));
    await second;
    const landed = f.published(profiles);
    f.samples[1]!.reject(new Error('current probe failed'));
    await landed;
    const logged = warnings.map((args) => String(args[1]));
    assert.equal(logged.filter((line) => line.includes('retired probe failed')).length, 0);
    assert.equal(logged.filter((line) => line.includes('current probe failed')).length, 1);
  },
);

test('stopping during the first sample publishes nothing after the stop', DEADLINE, async (t) => {
  const f = heldSource(t);
  await f.arm();
  await f.sampling(1);
  f.source.stop();
  const stopped = f.receipts.length;
  assert.equal(f.receipts.at(-1)?.ready, false);
  f.samples[0]!.resolve([STATUS]);
  await new Promise((resolve) => setImmediate(resolve)); // The discarded sample continues.
  await f.source.settled(); // Any scan it started has finished.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.receipts.length, stopped);
  await assert.rejects(f.source.profileStatus('profile'));
});

test(
  're-arming while an older sample is in flight still samples the new arming',
  DEADLINE,
  async (t) => {
    const f = heldSource(t);
    await f.arm();
    await f.sampling(1);
    await f.arm(); // Re-arms: the first arming's sample is still held.
    const second = f.sampling(2);
    f.samples[0]!.resolve([{ ...STATUS, loginCommand: 'stale' }]);
    await second;
    const landed = f.published(profiles);
    f.samples[1]!.resolve([STATUS]);
    await landed;
    assert.equal((await f.source.profileStatus('profile')).loginCommand, 'login');
  },
);
