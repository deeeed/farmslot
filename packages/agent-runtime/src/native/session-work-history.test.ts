import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import {
  Methods,
  type NativeSessionObservableWork,
  type NativeSessionWorkReadResult,
} from '@farmslot/protocol';
import {
  createGatewayResourceCache,
  type ResourceCacheConnection,
  type ResourceCacheTransport,
  resourceQuery,
} from '@farmslot/protocol/client-cache';
import { pickWork, workReadParams } from '@farmslot/protocol/native-session-models';

import {
  createWorkUnit,
  proveWorkUnit,
  putWorkUnit,
  sessionWorkRoot,
  unitEvidenceStore,
  workStoreId,
} from '../observable-work/index.js';

import { git, type Row, settled, start, worktree } from './session-work.test-support.js';

/** A session as the host launches it: its own root in the environment, named on its row. */
function launched(cwd: string): { row: Row; root: string } {
  const id = randomUUID();
  const root = sessionWorkRoot(id);
  const observableWorkStore = workStoreId({ OBSERVABLE_WORK_ROOT: root });
  return { root, row: { id, cwd, state: 'running', observableWorkStore } };
}
const head = (cwd: string) =>
  execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
/** Reads until it is so, for at most ten seconds: a loaded machine delivers file events late. */
async function eventually(reached: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await reached())) {
    assert.ok(Date.now() < deadline, `not reached within 10 s: ${String(reached)}`);
    await setTimeout(50);
  }
}
const argv = [process.execPath, '-e', 'console.log("ok")'];

test('sessions sharing one worktree never show each other, and proofs follow its HEAD', async (t) => {
  const { cwd, root: shared, observer, row: older, nextChange } = worktree(t);
  const lead = launched(cwd);
  const lane = launched(cwd);
  const rows = [lead.row, lane.row, older];
  const titles = async () =>
    (await observer.list(rows, 'me')).map(({ observableWork }) => observableWork?.title);
  assert.deepEqual(await titles(), [undefined, undefined, undefined]);
  let changed = nextChange();
  const unit = start(lead.root, { title: 'Lead work' });
  await changed;
  assert.deepEqual(await titles(), ['Lead work', undefined, undefined]);
  start(lane.root, { title: 'Lane work' });
  start(shared, { title: 'Standalone work' });
  await eventually(async () => !(await titles()).includes(undefined));
  // The older session has no store of its own and keeps reading its worktree's.
  assert.deepEqual(await titles(), ['Lead work', 'Lane work', 'Standalone work']);

  await proveWorkUnit(unit.id, unit.seq, { argv, cwd, recorder: 'test' }, { root: lead.root });
  const proof = async () => {
    const { work } = await observer.detail(lead.row, 'me');
    return [work?.summary.freshness, work?.proof?.targetMatch, work?.git?.headSha];
  };
  await eventually(async () => (await proof())[0] === 'verified');
  assert.deepEqual(await proof(), ['verified', 'match', head(cwd)]);
  await settled();
  changed = nextChange();
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'second');
  await changed;
  assert.deepEqual(await proof(), ['stale', 'mismatch', head(cwd)]);
  assert.equal((await observer.detail(lane.row, 'me')).work?.summary.title, 'Lane work');
});

test('the current unit comes with its history, and each past unit opens with its proof', async (t) => {
  const { cwd, observer, row: neighbour } = worktree(t);
  const { row, root } = launched(cwd);
  let at = Date.now() - 60_000;
  const options = { root, now: () => (at += 1_000) };
  const make = (title: string) =>
    createWorkUnit(
      {
        producer: 'org.example.agent',
        title,
        state: 'running',
        steps: [{ id: 's1', title: `${title} step`, status: 'in_progress' }],
      },
      options,
    );
  const first = make('First');
  const { snapshot } = await proveWorkUnit(
    first.id,
    first.seq,
    { argv, cwd, recorder: 'test' },
    options,
  );
  putWorkUnit(first.id, snapshot.seq, { state: 'done' }, options);
  const second = make('Second');
  putWorkUnit(second.id, second.seq, { state: 'failed' }, options);
  const third = make('Third');

  const [listed] = await observer.list([row], 'me');
  assert.deepEqual(
    [listed?.observableWork?.id, listed?.observableWork?.unitCount],
    [third.id, 1],
    'only the unit that ended as done counts',
  );
  const read = await observer.detail(row, 'me');
  assert.equal(read.work?.summary.id, third.id);
  assert.deepEqual(
    read.history?.map(({ title, state }) => `${title}:${state}`),
    ['Third:running', 'Second:failed', 'First:done'],
  );

  const past = await observer.detail(row, 'me', { unitId: first.id });
  assert.deepEqual(
    [past.work?.summary.title, past.work?.steps[0]?.title, past.work?.summary.freshness],
    ['First', 'First step', 'verified'],
  );
  assert.equal(past.history?.length, 3);
  const log = past.work?.proof?.run?.log.sha256;
  const opened = await observer.detail(row, 'me', { unitId: first.id, artifact: log });
  assert.ok(opened.artifact?.kind === 'text');
  assert.equal(opened.artifact.text, 'ok\n');
  // The current unit's read does not hand out another unit's evidence.
  assert.equal((await observer.detail(row, 'me', { artifact: log })).artifact, undefined);

  // Neither another session nor a made-up name reaches a unit.
  for (const [asking, unitId] of [
    [neighbour, first.id],
    [row, 'f'.repeat(32)],
    [row, `../${row.id}/${first.id}`],
  ] as const)
    assert.equal((await observer.detail(asking, 'me', { unitId })).work, null);
});

test('history stops at twenty units and still has an older open one', async (t) => {
  const { cwd, observer } = worktree(t);
  const { row, root } = launched(cwd);
  let at = 1_000;
  const make = (state: string) =>
    createWorkUnit(
      { producer: 'org.example.agent', title: `${state} ${at}`, state },
      {
        root,
        now: () => (at += 1_000),
      },
    );
  const open = make('running');
  const finished = Array.from({ length: 24 }, () => make('done'));
  const { work, history } = await observer.detail(row, 'me');
  assert.deepEqual([work?.summary.id, work?.summary.unitCount], [open.id, 24]);
  assert.equal(history?.length, 20);
  assert.deepEqual([history?.[0]?.id, history?.at(-1)?.id], [finished.at(-1)?.id, open.id]);
  // One past the list is still there for whoever knows its id.
  const oldest = await observer.detail(row, 'me', { unitId: finished[0]!.id });
  assert.equal(oldest.work?.summary.id, finished[0]!.id);
});

test('a commit reaches a past proof although the current unit has none', async (t) => {
  const { cwd, observer, nextChange } = worktree(t);
  const { row, root } = launched(cwd);
  const first = start(root, { title: 'Proved' });
  const { snapshot } = await proveWorkUnit(
    first.id,
    first.seq,
    { argv, cwd, recorder: 'test' },
    { root },
  );
  putWorkUnit(first.id, snapshot.seq, { state: 'done' }, { root });
  const second = start(root, { title: 'No proof' });
  putWorkUnit(second.id, second.seq, { state: 'done' }, { root });
  const current = async () => (await observer.list([row], 'me'))[0]?.observableWork;
  const past = async () =>
    (await observer.detail(row, 'me', { unitId: first.id })).work?.summary.freshness;
  const before = await current();
  assert.deepEqual([before?.title, before?.freshness], ['No proof', undefined]);
  assert.equal(before?.headSha, head(cwd).slice(0, 12));
  assert.equal(await past(), 'verified');
  await settled();
  const changed = nextChange();
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'second');
  await changed;
  // Clients read a past unit again when the row's own revision, which names HEAD, changes.
  const after = await current();
  assert.ok(before && after);
  assert.equal(after.headSha, head(cwd).slice(0, 12));
  const session = { id: row.id, executionNodeId: 'local', state: 'running' as const };
  const revisions = [before, after].map(
    (work) => workReadParams(session, work, { pick: { id: first.id, at: 1 } }).revision,
  );
  assert.notEqual(revisions[0], revisions[1]);
  assert.equal(await past(), 'stale');
});

test('a cached Verified of a past unit does not outlive its evidence once it is picked again', async (t) => {
  const { cwd, observer } = worktree(t);
  const { row, root } = launched(cwd);
  const first = start(root, { title: 'Proved' });
  const { snapshot } = await proveWorkUnit(
    first.id,
    first.seq,
    { argv, cwd, recorder: 'test' },
    { root },
  );
  putWorkUnit(first.id, snapshot.seq, { state: 'done' }, { root });
  const second = start(root, { title: 'No proof' });
  putWorkUnit(second.id, second.seq, { state: 'done' }, { root });

  // The clients' own cache, reading this node's observer.
  let reads = 0;
  let answered = 0;
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://localhost:1', principalId: 'me', principalGeneration: 0 },
    authority: { roles: [], workspaceAccess: 'farm' },
    capabilities: {
      httpBearerAuth: true,
      voiceInstructionFormatting: false,
      batchedContent: false,
      resourceChanges: { version: 1, epoch: 'conformance-epoch', versionLists: false },
    },
  };
  const transport: ResourceCacheTransport = {
    getConnection: () => connection,
    onConnectionChange: () => () => {},
    onResourceChanged: () => () => {},
    resynchronize: () => {},
    request: async <T>(_method: string, params: unknown) => {
      reads++;
      const { unitId } = params as { unitId?: string };
      return { data: (await observer.detail(row, 'me', { unitId })) as T };
    },
  };
  const cache = createGatewayResourceCache({ transport });
  t.after(() => cache.dispose());
  const session = { id: row.id, executionNodeId: 'local', state: 'idle' as const };
  /** Every verdict a client is handed for one pick, up to the answer of its own read. */
  const show = async (work: NativeSessionObservableWork, at: number) => {
    const read = reads + 1;
    const verdicts: unknown[] = [];
    const pick = pickWork(work, first.id, at);
    const query = resourceQuery<NativeSessionWorkReadResult>(
      Methods.NATIVE_SESSION_WORK_READ,
      workReadParams(session, work, { pick }),
    );
    const stop = cache.observe(query, ({ data, observedAt }) => {
      if (data && observedAt) verdicts.push(data.work?.summary.freshness);
      if (data && reads === read) answered = read;
    });
    await eventually(async () => answered === read);
    stop();
    return verdicts;
  };
  const current = async () => {
    const [{ observableWork } = {}] = await observer.list([row], 'me');
    assert.ok(observableWork);
    return observableWork;
  };
  const before = await current();
  assert.equal(before.id, second.id);
  assert.deepEqual(await show(before, 1), ['verified']);
  rmSync(path.join(unitEvidenceStore(root, first.id), 'blobs'), { recursive: true });
  await settled();
  const after = await current();
  assert.deepEqual(after, before, 'the row has nothing to say about it');
  // A new pick starts from nothing held. The first one's answer would be shown until the reply.
  assert.deepEqual(await show(after, 2), ['unverified']);
  assert.equal(reads, 2);
});

test('a directory that becomes a checkout later gets its Git facts and proofs', async (t) => {
  const { base, observer } = worktree(t);
  const cwd = path.join(base, 'plain');
  mkdirSync(cwd);
  const { row, root } = launched(cwd);
  const unit = start(root, { title: 'New project' });
  assert.equal((await observer.detail(row, 'me')).work?.git, undefined);
  git(cwd, 'init', '-q');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'first');
  await proveWorkUnit(unit.id, unit.seq, { argv, cwd, recorder: 'test' }, { root });
  await eventually(
    async () => (await observer.detail(row, 'me')).work?.summary.freshness === 'verified',
  );
  assert.equal((await observer.detail(row, 'me')).work?.git?.headSha, head(cwd));
});

test('a session outside any worktree shows its unit without Git facts', async (t) => {
  const { base, observer } = worktree(t);
  const cwd = path.join(base, 'plain');
  mkdirSync(cwd);
  const { row, root } = launched(cwd);
  start(root, { title: 'No checkout' });
  const { work } = await observer.detail(row, 'me');
  assert.deepEqual([work?.summary.title, work?.git], ['No checkout', undefined]);
});
