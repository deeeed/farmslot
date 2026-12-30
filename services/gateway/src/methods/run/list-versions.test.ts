process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import WebSocket from 'ws';

import {
  Methods,
  type RequestFrame,
  type ResponseFrame,
  type Run,
  RUN_LIST_SUMMARY_REVISION,
  type RunListParams,
  type RunListRow,
  runListRow,
  type RunListVersion,
  trimRunForList,
} from '@farmslot/protocol';
import { canonicalResourceJson } from '@farmslot/protocol/client-cache';

await import('../../runtime/mock-pty.test-support.js');
const { RUN_LIST_PAGE_MAX_BYTES, runListRowHeld, warmRunListVersions } =
  await import('../../runs/list-version.js');
const { archiveRun, createRun, deleteRun, discardUndurableRun, getAllRuns, getRun, updateRun } =
  await import('../../runs/store.js');
const { runList } = await import('./context.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } =
  await import('../../security/auth.js');
const { createWebSocketServer } = await import('../../server.js');

const gatewayDir = path.resolve(import.meta.dirname, '../../..');
const restartFixture = path.join(gatewayDir, 'src/runs/list-version-restart.fixture.ts');

function fixtureRun(t: TestContext, ticketOrPr: string, summary?: string): Run {
  const run = createRun({ flowType: 'dev', project: 'list-versions', ticketOrPr });
  if (summary !== undefined) updateRun(run.id, { summary });
  t.after(async () => {
    if (!getRun(run.id)) return;
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return getRun(run.id)!;
}

const rowVersion = (row: (Run | RunListRow) & { summaryRows?: number }) =>
  createHash('sha256').update(canonicalResourceJson(row)).digest('hex');
// The contract: version = sha256 of trimRunForList(run) with the summary row revision;
// row = runListRow(run), the slim row with the run's evidence summary.
const servedVersion = (id: string): RunListVersion => ({
  id,
  version: rowVersion({
    ...trimRunForList(getRun(id)!),
    summaryRows: RUN_LIST_SUMMARY_REVISION,
  }),
});
const servedRow = (id: string): RunListRow => runListRow(getRun(id)!);

/** Gives a run a large step output and session usage, which a served row leaves out. */
function addDroppedDetail(id: string, bytes: number): void {
  const run = getRun(id)!;
  updateRun(id, {
    steps: [
      ...run.steps,
      { name: 'work', status: 'done', outputs: { transcript: 't'.repeat(bytes), runner: 'codex' } },
    ],
    sessionUsage: [
      {
        runner: 'codex',
        totalTokens: 10,
        measuredAt: new Date().toISOString(),
        source: 'runner-transcript',
      },
    ],
  });
}

// A hang fails its test instead of holding the lane's test lock; cleanup lives in t.after.
const TEST_TIMEOUT = { timeout: 15_000 };

test(
  'a versions read lists every live run in store order, ignoring filters, limit and ids',
  TEST_TIMEOUT,
  async (t) => {
    const running = fixtureRun(t, 'VERSIONS-RUNNING');
    updateRun(running.id, { status: 'monitoring' });
    const listed = fixtureRun(t, 'VERSIONS-TRIMMED');
    updateRun(listed.id, {
      output: {
        workerFinished: true,
        capturedAt: new Date().toISOString(),
        manifestDigest: 'digest',
        artifactManifest: [{ path: 'artifacts/report.md', purpose: 'report' }],
      } as Run['output'],
    });
    // The version is of the row run.list serves, not of the stored run.
    assert.notDeepEqual(trimRunForList(getRun(listed.id)!), getRun(listed.id));
    const archived = fixtureRun(t, 'VERSIONS-ARCHIVED');
    updateRun(archived.id, { status: 'done', completedAt: new Date().toISOString() });
    assert.equal(await archiveRun(archived.id), true);

    const reply = await runList({
      versions: true,
      status: 'monitoring',
      limit: 1,
      ids: [running.id],
    } as RunListParams);

    assert.deepEqual(reply.runs, []);
    assert.deepEqual(
      reply.versions,
      getAllRuns().map((run) => servedVersion(run.id)),
    );
    assert.ok(!reply.versions?.some((entry) => entry.id === archived.id), 'archived runs excluded');
    assert.equal(reply.totalCount, reply.versions?.length);
    assert.equal(reply.summaryMeta, undefined);

    const summarized = await runList({ versions: true, includeFamilySummaries: true });
    const live = getAllRuns().length;
    assert.deepEqual(summarized.summaryMeta, {
      scope: 'returned-runs',
      summaryRunCount: live,
      totalCount: live,
      isTruncated: false,
    });
    assert.ok(summarized.familySummaries?.some((family) => family.familyId === running.familyId));
  },
);

test(
  'an ids page serves rows in the order asked, stops before 2 MB and skips unknown ids',
  TEST_TIMEOUT,
  async (t) => {
    const large = 'x'.repeat(900_000);
    const a = fixtureRun(t, 'PAGE-A', large);
    const b = fixtureRun(t, 'PAGE-B', large);
    const c = fixtureRun(t, 'PAGE-C', large);
    const d = fixtureRun(t, 'PAGE-D');
    const oversized = fixtureRun(t, 'PAGE-OVERSIZED', 'y'.repeat(RUN_LIST_PAGE_MAX_BYTES + 1));
    const page = async (ids: string[]) => {
      const reply = await runList({ ids });
      assert.equal(reply.totalCount, reply.runs.length, 'an ids page counts the rows it served');
      // Version is sha256(trimRunForList(run)), not sha256(servedRow) — the slim
      // projection (runListRow) differs from the version basis (trimRunForList).
      assert.deepEqual(
        reply.versions,
        reply.runs.map((row) => servedVersion(row.id)),
      );
      assert.deepEqual(
        reply.runs,
        reply.runs.map((row) => servedRow(row.id)),
      );
      return reply.runs.map((row) => row.id);
    };

    // c and a fit; b would take the page past the cap, so the page stops before it.
    assert.deepEqual(await page([c.id, 'missing-run', a.id, b.id, d.id]), [c.id, a.id]);
    // The client asks again for the ids after the last served one.
    assert.deepEqual(await page([b.id, d.id]), [b.id, d.id]);
    // The first row is always served, so an oversized row goes alone.
    assert.deepEqual(await page([oversized.id, d.id]), [oversized.id]);
    assert.deepEqual(await page([d.id, oversized.id]), [d.id]);
    assert.deepEqual(await page([d.id, d.id, 'missing-run']), [d.id]);
    assert.deepEqual(await page(['missing-run']), []);
    // Filters, sort, limit and summary flags do not apply to a catch-up page.
    const filtered = await runList({
      ids: [d.id, c.id],
      status: 'monitoring',
      sort: 'oldest',
      limit: 1,
      includeFamilySummaries: true,
    });
    assert.deepEqual(
      filtered.runs.map((row) => row.id),
      [d.id, c.id],
    );
    assert.equal(filtered.familySummaries, undefined);
    await assert.rejects(runList({ ids: [1] } as unknown as RunListParams), {
      code: 'INVALID_PARAMS',
    });
  },
);

test('a plain run.list serves slim rows with evidenceSummary attached', TEST_TIMEOUT, async (t) => {
  const run = fixtureRun(t, 'PLAIN-LIST-SLIM');
  addDroppedDetail(run.id, 10_000);
  const reply = await runList({});
  const served = reply.runs?.find((row) => row.id === run.id);
  assert.ok(served, 'run appears in plain list');
  assert.deepEqual(served, servedRow(run.id), 'row matches slim projection with evidenceSummary');
  assert.equal('sessionUsage' in served, false, 'sessionUsage dropped');
  assert.deepEqual(served.steps.at(-1)?.outputs, { runner: 'codex' }, 'step output slimmed');
  assert.ok(served.evidenceSummary !== undefined, 'evidenceSummary attached');
});

test(
  'an ids page caps the bytes of the rows it serves, not of the full runs',
  TEST_TIMEOUT,
  async (t) => {
    // Each run is ~900 KB in full and trimmed, a few KB served: three fit one 2 MB page.
    const runs = ['PAGE-SERVED-A', 'PAGE-SERVED-B', 'PAGE-SERVED-C'].map((ticket) => {
      const run = fixtureRun(t, ticket);
      addDroppedDetail(run.id, 900_000);
      return run.id;
    });
    const trimmedBytes = runs.reduce(
      (total, id) => total + Buffer.byteLength(JSON.stringify(trimRunForList(getRun(id)!))),
      0,
    );
    assert.ok(trimmedBytes > RUN_LIST_PAGE_MAX_BYTES, `trimmed rows ${trimmedBytes} B`);
    const reply = await runList({ ids: runs });
    assert.deepEqual(
      reply.runs.map((row) => row.id),
      runs,
    );
    assert.deepEqual(
      reply.runs,
      runs.map((id) => servedRow(id)),
    );
  },
);

test(
  'a versions read derives a row only when its run changed since the last read',
  TEST_TIMEOUT,
  async (t) => {
    const run = fixtureRun(t, 'VERSIONS-DERIVED-ON-CHANGE', 'before');
    const first = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id)!;
    assert.deepEqual(first, servedVersion(run.id));

    // A write that neither publishes nor stamps updatedAt is invisible to the stored version:
    // proof that a read with an unchanged stamp does not re-derive the row.
    const live = getRun(run.id)!;
    const summary = live.summary;
    live.summary = 'unpublished in-place write';
    const unchanged = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id);
    assert.equal(unchanged?.version, first.version);
    live.summary = summary;

    // A published write advances the run's resource revision.
    updateRun(run.id, { summary: 'after a published write' });
    const published = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id);
    assert.deepEqual(published, servedVersion(run.id));
    assert.notEqual(published?.version, first.version);

    // An in-place writer that stamps updatedAt is seen as well.
    live.summary = 'after an in-place write';
    live.updatedAt = new Date(Date.parse(live.updatedAt) + 1000).toISOString();
    const stamped = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id);
    assert.deepEqual(stamped, servedVersion(run.id));
    assert.notEqual(stamped?.version, published?.version);
  },
);

test(
  'the startup warm-up derives every live row before the first versions read',
  TEST_TIMEOUT,
  async (t) => {
    const run = fixtureRun(t, 'VERSIONS-WARMED', 'warmed');
    updateRun(run.id, { summary: 'changed before the warm-up' });
    const expected = servedVersion(run.id);
    await warmRunListVersions(getAllRuns, getRun);
    // An unpublished in-place write after the warm-up is invisible: the read used the warmed row.
    const live = getRun(run.id)!;
    live.summary = 'unpublished in-place write';
    const listed = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id);
    const page = await runList({ ids: [run.id] });
    const compact = await runList({ view: 'summary' });
    live.summary = 'changed before the warm-up';
    assert.deepEqual(listed, expected);
    // The warm-up derived the served rows as well, not only their version.
    assert.equal(page.runs[0]?.summary, 'changed before the warm-up');
    assert.equal(
      compact.runs.find(({ id }) => id === run.id)?.summary,
      'changed before the warm-up',
    );
    // The next change derives the compact row again.
    updateRun(run.id, { summary: 'after a published write' });
    const later = await runList({ view: 'summary' });
    assert.equal(later.runs.find(({ id }) => id === run.id)?.summary, 'after a published write');
  },
);

test(
  'the startup warm-up skips a run that left the live store while it waited',
  TEST_TIMEOUT,
  async (t) => {
    const kept = fixtureRun(t, 'WARM-UP-KEPT');
    const removed = fixtureRun(t, 'WARM-UP-REMOVED');
    // The warm-up takes its snapshot of both runs now and yields before each of them.
    const warming = warmRunListVersions(() => [kept, removed], getRun);
    // One yield later it has derived the first run and waits before the second.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runListRowHeld(kept.id), true);
    assert.equal(runListRowHeld(removed.id), false);
    // The second run leaves the live store before the warm-up reaches it.
    const discarded = discardUndurableRun(removed.id);
    assert.equal(getRun(removed.id), undefined);
    await warming;
    await discarded;
    assert.equal(runListRowHeld(removed.id), false);
    assert.equal(runListRowHeld(kept.id), true);
  },
);

test(
  'a terminal run whose analytics append lands later gets a new version',
  TEST_TIMEOUT,
  async (t) => {
    const run = fixtureRun(t, 'VERSIONS-ANALYTICS');
    // Completion starts the analytics append; its flag lands on the run once the append is written.
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    assert.equal(getRun(run.id)!.analyticsEmittedAt, undefined);
    const before = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id);
    for (let waited = 0; !getRun(run.id)!.analyticsEmittedAt && waited < 5000; waited += 10)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(getRun(run.id)!.analyticsEmittedAt);
    const after = (await runList({ versions: true })).versions!.find(({ id }) => id === run.id);
    assert.deepEqual(after, servedVersion(run.id));
    assert.notEqual(after?.version, before?.version);
  },
);

test(
  'repeated catch-up pages reuse a row version until the run changes',
  TEST_TIMEOUT,
  async (t) => {
    const run = fixtureRun(t, 'VERSIONS-IDS-MEMO', 'before');
    const first = await runList({ ids: [run.id] });
    assert.deepEqual(first.versions, [servedVersion(run.id)]);
    // An unpublished in-place write is invisible to a page with an unchanged stamp: no re-derive.
    const live = getRun(run.id)!;
    live.summary = 'unpublished in-place write';
    assert.deepEqual((await runList({ ids: [run.id] })).versions, first.versions);
    live.summary = 'before';
    updateRun(run.id, { summary: 'after a published write' });
    const changed = await runList({ ids: [run.id] });
    assert.deepEqual(changed.versions, [servedVersion(run.id)]);
    assert.notDeepEqual(changed.versions, first.versions);
  },
);

test(
  'a row is derived once per run change and shared by the plain list and the ids page',
  TEST_TIMEOUT,
  async (t) => {
    const changed = fixtureRun(t, 'ROW-MEMO-CHANGED', 'before');
    const untouched = fixtureRun(t, 'ROW-MEMO-UNTOUCHED', 'kept');
    addDroppedDetail(untouched.id, 10_000);
    const rowOf = (reply: { runs: RunListRow[] }, id: string) =>
      reply.runs.find((row) => row.id === id);

    const plain = await runList({});
    const page = await runList({ ids: [changed.id, untouched.id] });
    assert.deepEqual(rowOf(plain, changed.id), servedRow(changed.id));
    assert.deepEqual(rowOf(plain, untouched.id), servedRow(untouched.id));
    // The ids page serves the very objects the plain list derived: no row is derived twice.
    assert.equal(rowOf(page, changed.id), rowOf(plain, changed.id));
    assert.equal(rowOf(page, untouched.id), rowOf(plain, untouched.id));

    // A run change derives that run's row again, and no other run's.
    updateRun(changed.id, { summary: 'after' });
    const next = await runList({ ids: [changed.id, untouched.id] });
    assert.notEqual(rowOf(next, changed.id), rowOf(plain, changed.id));
    assert.deepEqual(rowOf(next, changed.id), servedRow(changed.id));
    assert.equal(rowOf(next, changed.id)?.summary, 'after');
    assert.equal(rowOf(next, untouched.id), rowOf(plain, untouched.id));
    assert.equal(rowOf(await runList({}), changed.id), rowOf(next, changed.id));
  },
);

test(
  'a run that leaves the live store leaves the row memo without a versions read',
  TEST_TIMEOUT,
  async (t) => {
    const kept = fixtureRun(t, 'ROW-MEMO-KEPT');
    const deleted = fixtureRun(t, 'ROW-MEMO-DELETED');
    const archived = fixtureRun(t, 'ROW-MEMO-ARCHIVED');
    // Plain lists only, as from the CLI: no versions read ever prunes the memo.
    const keptRow = (await runList({})).runs.find((row) => row.id === kept.id);
    assert.ok(keptRow);
    for (const run of [kept, deleted, archived]) assert.equal(runListRowHeld(run.id), true);

    for (const run of [deleted, archived])
      updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await runList({});
    assert.equal(await deleteRun(deleted.id), true);
    assert.equal(await archiveRun(archived.id), true);
    // The rows are gone with their runs, before any other read.
    assert.equal(runListRowHeld(deleted.id), false);
    assert.equal(runListRowHeld(archived.id), false);

    const after = await runList({});
    assert.equal(
      after.runs.some((row) => row.id === deleted.id || row.id === archived.id),
      false,
    );
    assert.equal(runListRowHeld(deleted.id), false);
    assert.equal(runListRowHeld(archived.id), false);
    // The live run next to them keeps its row object.
    assert.equal(
      after.runs.find((row) => row.id === kept.id),
      keptRow,
    );
  },
);

test('an unchanged row keeps its version across a gateway restart', { timeout: 90_000 }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'run-list-version-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runsDir = path.join(root, 'runs');
  const lifetime = (mode: 'create' | 'load' | 'change') => {
    // The store logs to stdout, so each lifetime reports through its own file.
    const output = path.join(root, `${mode}.json`);
    execFileSync(process.execPath, ['--import', 'tsx', restartFixture, mode, output], {
      cwd: gatewayDir,
      env: { ...process.env, FARMSLOT_RUNS_DIR: runsDir, TSX_TSCONFIG_PATH: 'tsconfig.json' },
      stdio: 'ignore',
      timeout: 25_000,
    });
    return JSON.parse(readFileSync(output, 'utf8')) as {
      versions: RunListVersion[];
      changed?: RunListVersion[];
    };
  };
  const byId = (versions: RunListVersion[]) =>
    [...versions].sort((left, right) => left.id.localeCompare(right.id));

  const created = lifetime('create');
  assert.equal(created.versions.length, 2);
  const first = lifetime('load');
  const second = lifetime('change');
  // Two real store loads of the same files give every row the same version.
  assert.deepEqual(byId(second.versions), byId(first.versions));
  assert.deepEqual(byId(first.versions), byId(created.versions));
  // The version follows the row: the one changed run gets a new version, the other keeps its own.
  const [changedId] = second.versions.map((entry) => entry.id);
  for (const entry of second.changed!) {
    const before = first.versions.find((version) => version.id === entry.id)!;
    if (entry.id === changedId) assert.notEqual(entry.version, before.version);
    else assert.equal(entry.version, before.version);
  }
});

test(
  'version lists and catch-up pages keep run.list operator authorization',
  TEST_TIMEOUT,
  async (t) => {
    const home = mkdtempSync(path.join(tmpdir(), 'run-list-versions-auth-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
    initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
    const operator = runtime.writer.createPrincipal(
      { type: 'service', displayName: 'versions-operator' },
      [{ role: 'operator', scope: { kind: 'global' } }],
    );
    const outsider = runtime.writer.createPrincipal(
      { type: 'service', displayName: 'versions-outsider' },
      [],
    );
    // Credentials are issued before any session exists: an authority change closes live sockets.
    const tokens = new Map(
      [operator, outsider].map((principal) => [
        principal.id,
        runtime.writer.issueCredential(principal.id, 'versions-proof').secret,
      ]),
    );
    const server = createServer();
    const wss = createWebSocketServer(server, runtime);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    const { port } = server.address() as { port: number };
    for (const [principal, allowed] of [
      [operator, true],
      [outsider, false],
    ] as const) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      t.after(() => ws.terminate());
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
        ws.once('close', (code) => reject(new Error(`socket closed before open (${code})`)));
      });
      const token = tokens.get(principal.id);
      assert.equal((await request(ws, Methods.AUTH_CONNECT, { clientKind: 'ui', token })).ok, true);
      for (const params of [{ versions: true }, { ids: ['missing-run'] }]) {
        const reply = await request(ws, Methods.RUN_LIST, params);
        assert.equal(reply.ok, allowed, JSON.stringify(params));
        if (allowed) assert.ok(Array.isArray((reply.payload as { versions?: unknown }).versions));
        else assert.equal(reply.error?.code, 'AUTH_FORBIDDEN');
      }
      ws.close();
    }
  },
);

let requestId = 0;
function request(ws: WebSocket, method: string, params: unknown): Promise<ResponseFrame> {
  const id = `run-list-versions-${++requestId}`;
  const response = new Promise<ResponseFrame>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as ResponseFrame;
      if (frame.type !== 'res' || frame.id !== id) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
    // A session the server closes fails the request at once instead of waiting it out.
    ws.once('close', (code, reason) =>
      reject(new Error(`socket closed before ${method} replied (${code} ${reason.toString()})`)),
    );
  });
  const frame: RequestFrame = { type: 'req', id, method, params };
  ws.send(JSON.stringify(frame));
  return response;
}
