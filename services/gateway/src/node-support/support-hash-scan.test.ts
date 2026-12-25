import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

// Counts the legacy path lookups one support-hash scan makes.
let legacyLookups = 0;
const farmPaths = await import('@farmslot/protocol/node/farm-paths');
mock.module('@farmslot/protocol/node/farm-paths', {
  namedExports: {
    ...farmPaths,
    legacyRemoteFarmPaths: (...args: Parameters<typeof farmPaths.legacyRemoteFarmPaths>) => {
      legacyLookups++;
      return farmPaths.legacyRemoteFarmPaths(...args);
    },
  },
});
const { makeRun } = await import('../run-engine/test-fixtures.js');
const { resourceRevisions } = await import('../resources/revisions.js');
const {
  RUN_SUPPORT_SCAN_MAX_AGE_MS,
  RUN_SUPPORT_SCAN_PATTERNS,
  referencedNodeSupportHashes,
  scanNodeSupportHashes,
} = await import('./support-hash-scan.js');

const hash = (index: number) => index.toString(16).padStart(64, '0');

/** A run whose scans are counted: a scan reads every value, its summary included. */
function countedRun(id: string, outputs: Record<string, string>) {
  const run = makeRun({
    id,
    updatedAt: '2026-11-13T00:00:00.000Z',
    steps: [{ name: 'prepare', status: 'done', outputs }],
  });
  let scans = 0;
  Object.defineProperty(run, 'summary', {
    enumerable: true,
    get: () => {
      scans++;
      return 'counted';
    },
  });
  return { run, scans: () => scans };
}

test('an unchanged run is not scanned again; one with a new updatedAt is', () => {
  const a = countedRun('cache-updated-a', { dir: `/farm/support/${hash(1)}` });
  const b = countedRun('cache-updated-b', { dir: `/farm/support/${hash(2)}` });
  const runs = [a.run, b.run];
  assert.deepEqual(referencedNodeSupportHashes(runs, '/farm/support'), [hash(1), hash(2)]);
  assert.deepEqual(referencedNodeSupportHashes(runs, '/farm/support'), [hash(1), hash(2)]);
  assert.deepEqual([a.scans(), b.scans()], [1, 1]);
  // updateRunStep changes a step in place and stamps updatedAt.
  a.run.steps[0].outputs = { dir: `/farm/support/${hash(3)}` };
  a.run.updatedAt = '2026-11-13T00:00:01.000Z';
  assert.deepEqual(referencedNodeSupportHashes(runs, '/farm/support'), [hash(3), hash(2)]);
  assert.deepEqual([a.scans(), b.scans()], [2, 1]);
});

test('a run whose resource revision advanced is scanned again, even with the same updatedAt', () => {
  const a = countedRun('cache-revision-a', { dir: `/farm/support/${hash(4)}` });
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(4)]);
  // A published in-place write (for example the QA follow-up) that keeps updatedAt.
  a.run.steps[0].outputs = { dir: `/farm/support/${hash(5)}` };
  resourceRevisions.advance({ family: 'run', runId: a.run.id });
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(5)]);
  assert.equal(a.scans(), 2);
});

test('a replaced record is scanned again, even with the same id and stamp', () => {
  const a = countedRun('cache-replaced', { dir: `/farm/support/${hash(6)}` });
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(6)]);
  // A load or disk read gives a new object; its stamp can match the last one.
  const reloaded = makeRun({
    id: a.run.id,
    updatedAt: a.run.updatedAt,
    steps: [{ name: 'prepare', status: 'done', outputs: { dir: `/farm/support/${hash(7)}` } }],
  });
  assert.deepEqual(referencedNodeSupportHashes([reloaded], '/farm/support'), [hash(7)]);
});

test('each support root keeps its own scans and gives its own hashes', () => {
  const a = countedRun('cache-roots', {
    farm: `/farm/support/${hash(10)}`,
    other: `/other/support/${hash(11)}`,
  });
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(10)]);
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/other/support'), [hash(11)]);
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(10)]);
  assert.equal(a.scans(), 2);
});

/** The monotonic clock the scan ages by, moved by the test. */
function monotonicClock(t: test.TestContext) {
  let now = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  return { tick: (ms: number) => (now += ms) };
}

test('a scan older than the maximum age is read again, though the run did not change', (t) => {
  const clock = monotonicClock(t);
  const a = countedRun('cache-expiry', { dir: `/farm/support/${hash(12)}` });
  referencedNodeSupportHashes([a.run], '/farm/support');
  clock.tick(RUN_SUPPORT_SCAN_MAX_AGE_MS - 1);
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(12)]);
  assert.equal(a.scans(), 1);
  // A writer that skips the stamp: its change goes unseen for one window at most.
  a.run.steps[0].outputs = { dir: `/farm/support/${hash(13)}` };
  clock.tick(1);
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(13)]);
  assert.equal(a.scans(), 2);
});

test('a wall-clock step back does not stretch the maximum age', (t) => {
  const clock = monotonicClock(t);
  const wall = Date.parse('2026-11-13T12:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: wall });
  const a = countedRun('cache-rollback', { dir: `/farm/support/${hash(15)}` });
  referencedNodeSupportHashes([a.run], '/farm/support');
  // The system clock moves back an hour; the maximum age still passes in real time.
  t.mock.timers.setTime(wall - 60 * 60_000);
  clock.tick(RUN_SUPPORT_SCAN_MAX_AGE_MS);
  t.mock.timers.tick(RUN_SUPPORT_SCAN_MAX_AGE_MS);
  a.run.steps[0].outputs = { dir: `/farm/support/${hash(16)}` };
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(16)]);
  assert.equal(a.scans(), 2);
});

test('only the most recently used support roots keep their scans', () => {
  const a = countedRun('cache-turnover', { dir: `/farm/support/${hash(14)}` });
  for (let index = 0; index <= RUN_SUPPORT_SCAN_PATTERNS; index++)
    referencedNodeSupportHashes([a.run], `/turnover/${index}`);
  assert.equal(a.scans(), RUN_SUPPORT_SCAN_PATTERNS + 1);
  // The latest root reuses its scan; the first root's scans were dropped for the ones after it.
  referencedNodeSupportHashes([a.run], `/turnover/${RUN_SUPPORT_SCAN_PATTERNS}`);
  assert.equal(a.scans(), RUN_SUPPORT_SCAN_PATTERNS + 1);
  referencedNodeSupportHashes([a.run], '/turnover/0');
  assert.equal(a.scans(), RUN_SUPPORT_SCAN_PATTERNS + 2);
});

test('one support-hash scan looks up the legacy support root once, however many strings it reads', () => {
  const runs = Array.from({ length: 200 }, (_, index) =>
    makeRun({
      id: `run-${index}`,
      steps: [
        {
          name: 'prepare',
          status: 'done',
          outputs: {
            legacy: `cd ~/farmslot-node/support/${hash(index)}/bin`,
            current: `/farm/support/${hash(index + 1000)}`,
            note: 'no support path here',
          },
        },
      ],
    }),
  );
  legacyLookups = 0;
  const hashes = referencedNodeSupportHashes(runs, '/farm/support');
  assert.equal(legacyLookups, 1);
  assert.equal(hashes.length, 400, 'both roots still match in every run');
  assert.ok(hashes.includes(hash(0)) && hashes.includes(hash(1199)));
});

test('a sliced scan yields, and the call after it rescans only the runs that changed meanwhile', async (t) => {
  let now = 1_000_000;
  // Every clock read moves on, so each run fills its slice.
  t.mock.method(performance, 'now', () => (now += 10));
  const counted = Array.from({ length: 5 }, (_, index) =>
    countedRun(`sliced-${index}`, { dir: `/farm/support/${hash(100 + index)}` }),
  );
  const runs = counted.map(({ run }) => run);
  const scan = scanNodeSupportHashes(runs, '/farm/support');
  assert.deepEqual(
    counted.map(({ scans }) => scans()),
    [1, 0, 0, 0, 0],
    'the first slice ends before the next run',
  );
  runs[0].steps[0].outputs = { dir: `/farm/support/${hash(200)}` };
  runs[0].updatedAt = '2026-11-13T00:00:02.000Z';
  await scan;
  assert.deepEqual(referencedNodeSupportHashes(runs, '/farm/support'), [
    hash(200),
    ...[101, 102, 103, 104].map(hash),
  ]);
  assert.deepEqual(
    counted.map(({ scans }) => scans()),
    [2, 1, 1, 1, 1],
  );
});

test('a scan among given hashes returns the ones the runs reference', () => {
  const a = countedRun('among-a', { bare: hash(300), dir: `/farm/support/${hash(301)}` });
  assert.deepEqual(
    referencedNodeSupportHashes([a.run], '/farm/support', [hash(301), hash(302), hash(300)]),
    [hash(300), hash(301)],
  );
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support', []), []);
});

test('a scan that nears its maximum age is refreshed in the sliced pass, not in the call after it', async (t) => {
  const clock = monotonicClock(t);
  const a = countedRun('near-expiry', { dir: `/farm/support/${hash(400)}` });
  referencedNodeSupportHashes([a.run], '/farm/support');
  a.run.steps[0].outputs = { dir: `/farm/support/${hash(401)}` };
  clock.tick(RUN_SUPPORT_SCAN_MAX_AGE_MS - 24);
  await scanNodeSupportHashes([a.run], '/farm/support');
  assert.equal(a.scans(), 2);
  // The old scan would expire here.
  clock.tick(47);
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(401)]);
  assert.equal(a.scans(), 2);
});

test('a scan that expired since the sliced pass is not trusted, however recent the pass', async (t) => {
  const clock = monotonicClock(t);
  const a = countedRun('expired-since', { dir: `/farm/support/${hash(402)}` });
  await scanNodeSupportHashes([a.run], '/farm/support');
  a.run.steps[0].outputs = { dir: `/farm/support/${hash(403)}` };
  clock.tick(RUN_SUPPORT_SCAN_MAX_AGE_MS);
  assert.deepEqual(referencedNodeSupportHashes([a.run], '/farm/support'), [hash(403)]);
});

test('the listed hashes are walked once, not once per run', () => {
  const runs = Array.from({ length: 50 }, (_, index) =>
    makeRun({
      id: `large-${index}`,
      steps: [{ name: 'prepare', status: 'done', outputs: { dir: hash(500 + index) } }],
    }),
  );
  const among = Array.from({ length: 1_000 }, (_, index) => hash(500 + index));
  let walked = 0;
  among[Symbol.iterator] = function* () {
    for (let index = 0; index < among.length; index++) {
      walked++;
      yield among[index];
    }
    return undefined;
  };
  assert.equal(referencedNodeSupportHashes(runs, '/farm/support', among).length, 50);
  assert.equal(walked, among.length);
});

test('concurrent passes over separate reads of the same runs keep their own scans', async (t) => {
  let now = 1_000_000;
  // Every clock read moves on, so each run fills its slice and the two passes alternate.
  t.mock.method(performance, 'now', () => (now += 10));
  const snapshot = () =>
    Array.from({ length: 5 }, (_, index) =>
      countedRun(`concurrent-${index}`, { dir: `/farm/support/${hash(600 + index)}` }),
    );
  const inventory = async (counted: ReturnType<typeof snapshot>) => {
    const runs = counted.map(({ run }) => run);
    await scanNodeSupportHashes(runs, '/farm/support');
    assert.equal(referencedNodeSupportHashes(runs, '/farm/support').length, 5);
    return counted.map(({ scans }) => scans());
  };
  assert.deepEqual(await Promise.all([inventory(snapshot()), inventory(snapshot())]), [
    [1, 1, 1, 1, 1],
    [1, 1, 1, 1, 1],
  ]);
});

test('a pass keeps its scans while more roots than the cache holds are scanned at once', async (t) => {
  let now = 1_000_000;
  t.mock.method(performance, 'now', () => (now += 10));
  const inventory = async (root: string) => {
    const counted = Array.from({ length: 3 }, (_, index) =>
      countedRun(`roots-${index}`, { dir: `${root}/${hash(700 + index)}` }),
    );
    const runs = counted.map(({ run }) => run);
    const passScans = await scanNodeSupportHashes(runs, root);
    // Changed since the pass: the handed-over scan is still checked against the stamp.
    runs[0].steps[0].outputs = { dir: `${root}/${hash(710)}` };
    runs[0].updatedAt = '2026-11-13T00:00:03.000Z';
    assert.deepEqual(
      referencedNodeSupportHashes(runs, root, undefined, passScans),
      [710, 701, 702].map(hash),
    );
    return counted.map(({ scans }) => scans());
  };
  const roots = Array.from({ length: RUN_SUPPORT_SCAN_PATTERNS + 1 }, (_, i) => `/concurrent/${i}`);
  assert.deepEqual(
    await Promise.all(roots.map(inventory)),
    roots.map(() => [2, 1, 1]),
  );
});
