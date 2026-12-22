import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { NativeProfileStatusResult } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { type HostIdentity, socketDirectory } from './ipc.js';
import {
  NativeHostObservation,
  type NativeSourceReceipt,
  NativeSourceUnavailable,
  sameNativeSource,
} from './observation.js';
import { alive, appendDurable, durableWrite, readJson } from './storage.js';

/** Sees each receipt; `sampled` resolves on the first account sample's `profiles` publication. */
function firstSample() {
  let resolve!: () => void;
  const sampled = new Promise<void>((done) => (resolve = done));
  const see = (receipt: NativeSourceReceipt) => {
    if (receipt.revision > 0 && receipt.changed?.includes('profiles')) resolve();
  };
  return { sampled, see };
}

/**
 * Watchers that deliver only what the test emits, for tests of scans and fences. Real ones
 * can deliver the fixture's own earlier writes at any later moment, and scan again for them.
 */
function heldWatchers(t: TestContext) {
  const watch = fs.watch;
  const silent = mkdtempSync(join(tmpdir(), 'native-silent-'));
  let listener: ((event: string, filename: string | null) => void) | undefined;
  let armed = 0;
  t.mock.method(
    fs,
    'watch',
    (_path: unknown, options: { recursive?: boolean }, listen: NonNullable<typeof listener>) => {
      armed++;
      listener = listen;
      return watch(silent, options, () => undefined);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.reset(); // Mocked timers too: the sync below would otherwise export them for good.
    syncBuiltinESMExports();
    rmSync(silent, { recursive: true, force: true });
  });
  return { armed: () => armed, emit: () => listener?.('change', 'metadata.json') };
}

/** Arms over real watchers, which can deliver the fixture's own writes while arming. */
async function arm(source: NativeHostObservation) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await source.start();
    } catch (error) {
      const changed =
        error instanceof NativeSourceUnavailable && error.reason === 'arming-source-changed';
      if (!changed || attempt === 10) throw error;
    }
  }
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'native-source-'));
  const root = join(home, 'host');
  mkdirSync(join(root, 'sessions'), { recursive: true, mode: 0o700 });
  let revision = 0;
  const commitMetadata = () =>
    durableWrite(join(root, 'sessions', 'metadata.json'), { revision: String(++revision) });
  commitMetadata();
  const notices: unknown[] = [];
  const { sampled, see } = firstSample();
  const source = new NativeHostObservation(
    new NativeSessionClient(root),
    'A',
    (notice) => {
      notices.push(notice);
      see(notice);
    },
    home,
    async () => [],
  );
  return {
    source,
    home,
    root,
    notices,
    sampled,
    commitMetadata,
    close() {
      source.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test(
  'source admits the actual supervisor and its separately registered ready host',
  { skip: process.env.NATIVE_OBSERVATION_LIVE !== '1' },
  async () => {
    const fixture = setup();
    let supervisorPid: number | undefined;
    try {
      const client = new NativeSessionClient(fixture.root);
      await client.warm();
      assert.deepEqual(await client.list('A'), []);
      const supervisor = readJson<HostIdentity>(join(fixture.root, 'host.json'));
      supervisorPid = supervisor.pid;
      const worker = readJson<{ pid: number }>(join(fixture.root, 'worker.json'));
      const ready = readJson<{ pid: number }>(join(fixture.root, 'ready.json'));
      assert.notEqual(supervisor.pid, worker.pid);
      assert.equal(ready.pid, worker.pid);
      await fixture.source.start();
      assert.equal((await fixture.source.fence()).ready, true);
      writeFileSync(join(fixture.root, 'ready.json'), JSON.stringify({ pid: supervisor.pid }));
      await assert.rejects(() => fixture.source.fence(), NativeSourceUnavailable);
    } finally {
      fixture.source.stop();
      if (supervisorPid && alive(supervisorPid)) process.kill(supervisorPid, 'SIGTERM');
      const deadline = Date.now() + 4000;
      while (existsSync(join(fixture.root, 'lock')) && Date.now() < deadline) await delay(20);
      assert.equal(existsSync(join(fixture.root, 'lock')), false, 'Private native owner must stop');
      rmSync(socketDirectory(fixture.root), { recursive: true, force: true });
      fixture.close();
    }
  },
);

test('armed source sees real journal appends before fs.watch callback; no command or host launch', async () => {
  const fixture = setup();
  try {
    await assert.rejects(() => fixture.source.fence(), NativeSourceUnavailable);
    await arm(fixture.source);
    const before = await fixture.source.fence();
    for (const entry of [
      { info: { id: 'session', ownerPrincipalId: 'A', state: 'idle' } },
      { event: { sequence: 1, type: 'message.delta', text: 'fragment' } },
      { pending: [{ id: 'approval' }] },
      { commands: [{ commandId: 'receipt', state: 'accepted' }] },
      { info: { id: 'session', ownerPrincipalId: 'A', state: 'closed' } },
    ])
      appendDurable(join(fixture.root, 'sessions', 'session.journal'), entry);
    fixture.commitMetadata();
    const after = await fixture.source.fence();
    assert.equal(after.ready, true);
    assert.ok(after.revision > before.revision);
    assert.equal(sameNativeSource(before, after), false);
    assert.ok(fixture.notices.length >= 2);
    assert.equal(JSON.stringify(after).includes('fragment'), false);
  } finally {
    fixture.close();
  }
});

test('source events keep their watchers; a created or replaced directory re-arms', async (t) => {
  const watch = fs.watch;
  let armed = 0;
  t.mock.method(fs, 'watch', (...args: Parameters<typeof watch>) => {
    armed++;
    return watch(...args);
  });
  syncBuiltinESMExports();
  const fixture = setup();
  const ready = () => fixture.source.current().ready;
  // Each separate atomic commit is published by its watcher event alone: no fence is called.
  // The ceiling only reports a hang; watcher delivery is usually milliseconds.
  const delivered = async (label: string) => {
    const seen = fixture.notices.length;
    fixture.commitMetadata();
    for (let i = 0; i < 250 && (fixture.notices.length === seen || !ready()); i++) await delay(20);
    assert.ok(fixture.notices.length > seen && ready(), label);
  };
  try {
    await arm(fixture.source);
    const started = armed;
    assert.ok(started > 0);
    // A just-created FSEvents stream can miss its first events: commit until it delivers one.
    const primed = fixture.notices.length;
    for (let i = 0; i < 250 && fixture.notices.length === primed; i++) {
      fixture.commitMetadata();
      await delay(20);
    }
    assert.ok(fixture.notices.length > primed, 'the new watcher delivers');
    for (let i = 0; i < 3; i++) await delivered(`commit ${i} is delivered by the watcher`);
    // Linux re-arms on every event, since Node's recursive watch there is inode-bound.
    if (process.platform !== 'linux')
      assert.equal(armed, started, 'events under an unchanged root reuse its watchers');
    // Count from the replacement itself: Linux has already re-armed on the commits above.
    const replaced = armed;
    rmSync(fixture.root, { recursive: true, force: true });
    mkdirSync(join(fixture.root, 'sessions'), { recursive: true, mode: 0o700 });
    fixture.commitMetadata();
    // Commits drive recovery until the replaced root is armed and admitted.
    for (let i = 0; i < 250 && !(armed > replaced && ready()); i++) {
      await delay(20);
      fixture.commitMetadata();
    }
    assert.ok(armed > replaced && ready(), 'a replaced root is armed again and admitted');
    // The replacement's delete and create events can recover the source more than once: without
    // further commits, wait until arming has been quiet for 200 ms.
    let quiet = 0;
    for (let i = 0, last = armed; i < 250 && !(quiet >= 10 && ready()); i++) {
      await delay(20);
      quiet = armed === last ? quiet + 1 : 0;
      last = armed;
    }
    assert.ok(quiet >= 10 && ready(), 'arming settles after the replacement');
    const rearmed = armed;
    for (let i = 0; i < 2; i++) await delivered(`commit ${i} after replacement is delivered`);
    if (process.platform !== 'linux') assert.equal(armed, rearmed, 'the new watchers are kept');
  } finally {
    fixture.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('healthy journal append supersedes a held read without revoking source admission', async (t) => {
  heldWatchers(t);
  const fixture = setup();
  const notices: unknown[][] = [];
  t.mock.method(console, 'info', (...args: unknown[]) => notices.push(args));
  try {
    await fixture.source.start();
    await fixture.sampled;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let began!: () => void;
    const reading = new Promise<void>((resolve) => {
      began = resolve;
    });
    const pending = fixture.source.read(async () => {
      began();
      await held;
      return { text: 'old' };
    });
    await reading;
    appendDurable(join(fixture.root, 'sessions', 's.journal'), { pending: [] });
    fixture.commitMetadata();
    release();
    await assert.rejects(pending, { code: 'RESOURCE_OBSERVATION_CHANGED' });
    assert.equal(fixture.source.current().ready, true);
    assert.ok(notices.some((args) => String(args[1]).includes('"reason":"node-read"')));
    assert.equal((await fixture.source.read(async () => 'fresh')).value, 'fresh');
    await assert.rejects(
      fixture.source.read(async () => {
        throw Object.assign(new Error('Missing'), { code: 'NOT_FOUND' });
      }),
      { code: 'NOT_FOUND' },
    );
    await assert.rejects(
      fixture.source.read(async () => {
        throw Object.assign(new Error('Offline'), { code: 'NATIVE_SESSION_ERROR' });
      }),
      { code: 'NATIVE_SESSION_ERROR' },
    );
  } finally {
    fixture.close();
  }
});

test('uncommitted journal bytes do not invalidate metadata; a corrupt receipt revokes admission', async (t) => {
  heldWatchers(t);
  const fixture = setup();
  const logs: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => logs.push(args));
  try {
    await fixture.source.start();
    await fixture.sampled;
    const old = fixture.source.current();
    const journal = join(fixture.root, 'sessions', 's.journal');
    writeFileSync(journal, '{', { mode: 0o600 });
    assert.equal((await fixture.source.fence()).revision, old.revision);
    writeFileSync(join(fixture.root, 'sessions', 'metadata.json'), '{', { mode: 0o600 });
    await assert.rejects(() => fixture.source.fence(), NativeSourceUnavailable);
    assert.ok(logs.some((args) => String(args[1]).includes('scan-failed')));
    assert.equal(fixture.source.current().ready, false);
    writeFileSync(journal, '{}\n', { mode: 0o600 });
    fixture.commitMetadata();
    await fixture.source.start();
    assert.equal(fixture.source.current().ready, true);
    assert.notEqual(old.incarnation, fixture.source.current().incarnation);
  } finally {
    fixture.close();
  }
});

test('a failed profile sample keeps sessions observable; profile reads recover on a later sample', async (t) => {
  heldWatchers(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings: unknown[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
  const fixture = setup();
  const receipts: NativeSourceReceipt[] = [];
  const first = firstSample();
  let samplePublished: (() => void) | undefined;
  let fail = true;
  const status: NativeProfileStatusResult = {
    profile: {
      id: 'profile',
      runner: 'grok',
      directory: fixture.home,
      accountContextId: 'context',
      state: 'active' as const,
    },
    account: {
      runner: 'grok',
      installed: true,
      login: 'authenticated',
      observedAt: '2026-11-02T00:00:00.000Z',
      mode: 'unknown',
      identityQuality: 'unavailable',
    },
    loginCommand: 'login',
  };
  const source = new NativeHostObservation(
    new NativeSessionClient(fixture.root),
    'A',
    (receipt) => {
      receipts.push(receipt);
      first.see(receipt);
      samplePublished?.();
    },
    fixture.home,
    async () => {
      if (fail) throw new Error('Account capability unavailable');
      return [status];
    },
  );
  try {
    await source.start();
    await first.sampled;
    assert.equal((await source.fence()).ready, true);
    await assert.rejects(() => source.profileStatus('profile'), {
      code: 'NATIVE_PROFILES_UNAVAILABLE',
    });
    assert.match(JSON.stringify(warnings), /Account capability unavailable/);
    fail = false;
    const sampled = new Promise<void>((resolve) => {
      samplePublished = resolve;
    });
    // The publication follows both asynchronous scans; event-loop turns do not fence IO.
    t.mock.timers.tick(60_000);
    await sampled;
    assert.deepEqual(receipts.at(-1)?.changed, ['profiles']);
    assert.equal((await source.profileStatus('profile')).account.login, 'authenticated');
    assert.equal((await source.fence()).ready, true);
  } finally {
    source.stop();
    fixture.close();
  }
});

test('an unreadable profile file leaves sessions observable until it is repaired', async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  const fixture = setup();
  try {
    const file = join(fixture.home, 'provider-accounts.json');
    writeFileSync(file, '{not json', { mode: 0o600 });
    const source = new NativeHostObservation(
      new NativeSessionClient(fixture.root),
      'A',
      () => undefined,
      fixture.home,
    );
    try {
      await arm(source);
      assert.equal((await source.fence()).ready, true);
      await assert.rejects(() => source.profileStatus('profile'), {
        code: 'NATIVE_PROFILES_UNAVAILABLE',
      });
      // The repaired file re-arms the source through its watcher; profile reads come back.
      // The ceiling only reports a hang: a loaded host re-arms in more than 2 s.
      writeFileSync(file, JSON.stringify({ version: 1, accounts: {} }), { mode: 0o600 });
      for (let i = 0; i < 500; i++) {
        try {
          await source.profileStatus('profile');
        } catch (error) {
          // Re-arming briefly reports the whole source unavailable, then profiles return.
          if ((error as { code?: string }).code === 'NOT_FOUND') break;
        }
        await delay(20);
      }
      await assert.rejects(
        () => source.profileStatus('profile'),
        { code: 'NOT_FOUND' },
        JSON.stringify(warnings),
      );
      assert.equal((await source.fence()).ready, true);
    } finally {
      source.stop();
    }
  } finally {
    fixture.close();
  }
});

test('manager missing identity is structured and indistinguishable from foreign identity', async () => {
  const { NativeSessionManager } = await import('./manager.js');
  const fixture = setup();
  try {
    const manager = new NativeSessionManager(join(fixture.root, 'sessions'));
    for (const owner of ['A', 'B'])
      assert.throws(() => manager.read(owner, 'missing'), { code: 'NOT_FOUND' });
  } finally {
    fixture.close();
  }
});

test('marked profile readers reuse one real capability sample and preserve its observed time', async (t) => {
  heldWatchers(t);
  const fixture = setup();
  let probes = 0;
  const status: NativeProfileStatusResult = {
    profile: {
      id: 'profile',
      runner: 'codex',
      directory: fixture.home,
      accountContextId: 'context',
      state: 'active' as const,
    },
    account: {
      runner: 'codex',
      installed: true,
      login: 'signed-out',
      observedAt: '2026-10-23T00:00:00.000Z',
      mode: 'unknown',
      identityQuality: 'unavailable',
    },
    loginCommand: 'login',
  };
  const first = firstSample();
  const source = new NativeHostObservation(
    new NativeSessionClient(fixture.root),
    'A',
    first.see,
    fixture.home,
    async () => {
      probes++;
      return [status];
    },
  );
  try {
    await source.start();
    await first.sampled;
    assert.equal(
      (await source.profileStatus('profile')).account.observedAt,
      status.account.observedAt,
    );
    assert.equal(
      (await source.profileStatus('profile')).account.observedAt,
      status.account.observedAt,
    );
    assert.equal(probes, 1);
    await assert.rejects(() => source.profileStatus('deleted'), { code: 'NOT_FOUND' });
  } finally {
    source.stop();
    fixture.close();
  }
});

test('metadata fences never read journal bodies, including rewritten token files', async (t) => {
  heldWatchers(t);
  const f = setup();
  const journal = join(f.root, 'sessions', 'cache.journal');
  writeFileSync(journal, '{"value":1}\n', { mode: 0o600 });
  let reads = 0;
  const read = fs.readFileSync;
  const open = fsPromises.open;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    if (args[0] === journal) reads++;
    return read(...args);
  });
  t.mock.method(fsPromises, 'open', (...args: Parameters<typeof open>) => {
    if (args[0] === journal) reads++;
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    await f.source.start();
    await f.sampled; // Its `profiles` publication would advance the revision below.
    const before = await f.source.fence();
    const warmed = reads;
    await f.source.fence();
    await f.source.fence();
    assert.equal(reads, warmed, 'Unchanged fences read journal contents again');
    writeFileSync(journal, '{"value":2}\n', { mode: 0o600 });
    const after = await f.source.fence();
    assert.equal(reads, 0, 'A metadata fence read the conversation journal');
    assert.equal(after.revision, before.revision, 'Text alone invalidated metadata');
    f.commitMetadata();
    assert.ok((await f.source.fence()).revision > before.revision);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.close();
  }
});

test('a fresh fence queues behind an older active scan rather than inheriting its prefix', async (t) => {
  heldWatchers(t);
  const f = setup();
  const journal = join(f.root, 'sessions', 'metadata.json');
  let armed = false;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const open = fsPromises.open;
  let intercepted = false;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (armed && args[0] === journal && !intercepted) {
      intercepted = true;
      entered();
      await held;
    }
    return file;
  });
  syncBuiltinESMExports();
  try {
    await f.source.start();
    await f.sampled;
    armed = true;
    const before = f.source.fence();
    assert.ok(before instanceof Promise);
    await opened;
    f.commitMetadata();
    const after = f.source.fence();
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const [a, b] = await Promise.all([before, after]);
    assert.ok(b.revision > a.revision, 'Post-append fence reused a pre-append active scan');
  } finally {
    release();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.close();
  }
});

test('a dead host fails once; its events do not re-arm until the source changes', async (t) => {
  const watch = fs.watch;
  let armed = 0;
  t.mock.method(fs, 'watch', (...args: Parameters<typeof watch>) => {
    armed++;
    return watch(...args);
  });
  syncBuiltinESMExports();
  const fixture = setup();
  // A supervisor that exited (a reboot) left host.json and worker.json, but no ready.json.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(dead && !alive(dead));
  writeFileSync(
    join(fixture.root, 'host.json'),
    JSON.stringify({ pid: dead, socket: join(fixture.root, 'gone.sock') }),
    { mode: 0o600 },
  );
  writeFileSync(join(fixture.root, 'worker.json'), JSON.stringify({ pid: dead }), { mode: 0o600 });
  try {
    await assert.rejects(fixture.source.start(), { reason: 'host-identity-invalid' });
    const failedArms = armed;
    // Session commits keep arriving; the failed source must not re-arm for any of them.
    // The ceiling only bounds the wait; every commit is a watcher event.
    for (let i = 0; i < 25; i++) {
      fixture.commitMetadata();
      await delay(20);
    }
    assert.equal(armed, failedArms, 'events of an unchanged failed source keep its watchers');
    assert.equal(fixture.source.current().ready, false);
    // The dead host's files go away: the source differs, so the next event arms it. One commit:
    // a commit every 20 ms would keep changing the source under an arming on a loaded host.
    rmSync(join(fixture.root, 'host.json'));
    fixture.commitMetadata();
    for (let i = 0; i < 250 && !fixture.source.current().ready; i++) await delay(20);
    assert.ok(armed > failedArms && fixture.source.current().ready, 'a changed source re-arms');
  } finally {
    fixture.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a source repaired while arming failed is armed without another event', async (t) => {
  // No watcher delivers: only the failed arming's own check can see the repair.
  heldWatchers(t);
  const open = fsPromises.open;
  let repaired = false;
  const fixture = setup();
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    // The dead host's files go away right after the failing scan opened them.
    if (!repaired && String(args[0]).endsWith('host.json')) {
      repaired = true;
      rmSync(join(fixture.root, 'host.json'));
    }
    return handle;
  });
  syncBuiltinESMExports();
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(dead && !alive(dead));
  writeFileSync(join(fixture.root, 'host.json'), JSON.stringify({ pid: dead }), { mode: 0o600 });
  try {
    await assert.rejects(fixture.source.start(), { reason: 'host-identity-invalid' });
    assert.ok(repaired);
    // The ceiling only reports a hang; the check is one scan.
    for (let i = 0; i < 250 && !fixture.source.current().ready; i++) await delay(20);
    assert.ok(fixture.source.current().ready, 'the repaired source is armed');
  } finally {
    fixture.close();
  }
});

test('an event that lands while arming is followed without another event', async (t) => {
  const watchers = heldWatchers(t);
  const fixture = setup();
  const open = fsPromises.open;
  let scans = 0;
  // Arming scans twice; the event lands in the second scan, and no other one follows it.
  const landInSecondScan = () => (scans = 2);
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('metadata.json') && scans > 0 && --scans === 0) watchers.emit();
    return handle;
  });
  syncBuiltinESMExports();
  const ready = async (label: string) => {
    // Wait for the account sample too: its scans must not count as the next arming's.
    const sampled = () => {
      const { ready, changed } = fixture.source.current();
      return ready && Boolean(changed?.includes('profiles'));
    };
    // The ceiling only reports a hang; arming is two scans.
    for (let i = 0; i < 250 && !sampled(); i++) await delay(20);
    assert.ok(sampled(), label);
  };
  try {
    landInSecondScan();
    await assert.rejects(fixture.source.start(), { reason: 'arming-source-changed' });
    await ready('a failed start is armed again');
    landInSecondScan();
    await assert.rejects(fixture.source.retry(), { reason: 'arming-source-changed' });
    await ready('a failed Retry is armed again');
    // A registration change re-arms the source by itself, and an event lands meanwhile.
    writeFileSync(join(fixture.home, 'provider-accounts.json'), '{not json', { mode: 0o600 });
    await assert.rejects(fixture.source.fence(), { reason: 'profiles-changed' });
    landInSecondScan();
    await ready('a failed recovery is armed again');
    assert.equal(scans, 0, 'the event landed in the recovery');
  } finally {
    fixture.close();
  }
});

test('events that keep interrupting arming space the armings out; stopping ends them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watchers = heldWatchers(t);
  const fixture = setup();
  const open = fsPromises.open;
  let interrupting = true;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (interrupting && String(args[0]).endsWith('metadata.json')) watchers.emit();
    return handle;
  });
  syncBuiltinESMExports();
  // No timer runs here unless ticked: turns of the event loop let the scans finish.
  const settled = async (done: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!done() && Date.now() < deadline) await new Promise((next) => setImmediate(next));
    assert.ok(done());
  };
  const failures = () => fixture.notices.length;
  try {
    await assert.rejects(fixture.source.start(), { reason: 'arming-source-changed' });
    for (const wait of [50, 100, 200, 400]) {
      const armed = watchers.armed();
      const failed = failures();
      t.mock.timers.tick(wait - 1);
      assert.equal(watchers.armed(), armed, `no arming within ${wait} ms`);
      t.mock.timers.tick(1);
      assert.ok(watchers.armed() > armed, `armed again after ${wait} ms`);
      await settled(() => failures() > failed);
    }
    interrupting = false;
    t.mock.timers.tick(800);
    await settled(() => fixture.source.current().ready);
    interrupting = true;
    await assert.rejects(fixture.source.start(), { reason: 'arming-source-changed' });
    fixture.source.stop();
    const armed = watchers.armed();
    const published = fixture.notices.length;
    t.mock.timers.tick(5_000);
    await new Promise((next) => setImmediate(next));
    assert.equal(watchers.armed(), armed, 'a stopped source is not armed again');
    assert.equal(fixture.notices.length, published, 'a stopped source publishes nothing');
  } finally {
    fixture.close();
  }
});

test('a cleanly retired legacy host with completed cleanup is treated as host-absent rather than host-identity-invalid', async (t) => {
  heldWatchers(t);
  const fixture = setup();
  const deadSup = spawnSync(process.execPath, ['-e', '']).pid;
  const deadWorker = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(deadSup && !alive(deadSup));
  assert.ok(deadWorker && !alive(deadWorker));
  writeFileSync(
    join(fixture.root, 'host.json'),
    JSON.stringify({ pid: deadSup, socket: join(fixture.root, 'gone.sock') }),
    { mode: 0o600 },
  );
  writeFileSync(join(fixture.root, 'worker.json'), JSON.stringify({ pid: deadWorker }), {
    mode: 0o600,
  });
  writeFileSync(
    join(fixture.root, 'cleanup.json'),
    JSON.stringify({ hostPid: deadWorker, state: 'complete' }),
    { mode: 0o600 },
  );
  try {
    await fixture.source.start();
    assert.equal(fixture.source.current().ready, true);

    // An error cleanup or leftover lock is NOT a clean retirement and must still fail closed.
    writeFileSync(
      join(fixture.root, 'cleanup.json'),
      JSON.stringify({ hostPid: deadWorker, state: 'complete', error: 'census timeout' }),
      { mode: 0o600 },
    );
    await assert.rejects(fixture.source.start(), { reason: 'host-identity-invalid' });

    writeFileSync(
      join(fixture.root, 'cleanup.json'),
      JSON.stringify({ hostPid: deadWorker, state: 'complete' }),
      { mode: 0o600 },
    );
    mkdirSync(join(fixture.root, 'lock'), { mode: 0o700 });
    await assert.rejects(fixture.source.start(), { reason: 'host-identity-invalid' });
  } finally {
    fixture.close();
  }
});

test('a live supervisor without ready.json reports host-not-ready rather than host-identity-invalid', async () => {
  const fixture = setup();
  writeFileSync(
    join(fixture.root, 'host.json'),
    JSON.stringify({ pid: process.pid, socket: join(fixture.root, 'starting.sock') }),
    { mode: 0o600 },
  );
  writeFileSync(join(fixture.root, 'worker.json'), JSON.stringify({ pid: process.pid }), {
    mode: 0o600,
  });
  try {
    await assert.rejects(fixture.source.start(), { reason: 'host-not-ready' });
  } finally {
    fixture.close();
  }
});
