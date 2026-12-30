import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Events,
  Methods,
  type Run,
  RUN_LIST_SUMMARY_REVISION,
  type RunListParams,
  type RunListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { installFakeGateway } from './testing/fake-gateway.js';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    familyId: 'family-1',
    parentRunId: null,
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'farm',
    ticketOrPr: 'owner/repo#1',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'gpt-5.5', runner: 'codex' },
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    ...overrides,
  } as Run;
}

/** Filters a gateway applies to `run.list`; a version-list client answers them locally. */
const FILTERS = ['active', 'tags', 'familyId', 'project', 'search'] as const;

async function connectWithRuns(t: import('node:test').TestContext) {
  const fakeGateway = installFakeGateway(t, 'operator-a');
  fakeGateway.resourceEpoch = 'run-versions-epoch';
  fakeGateway.versionLists = true;
  fakeGateway.summaryRows = RUN_LIST_SUMMARY_REVISION;
  // More live runs than any page a client used to ask for.
  const runs = [
    makeRun({ id: 'run-1', tags: ['nightly'] }),
    makeRun({
      id: 'run-2',
      status: 'done',
      familyId: 'family-2',
      createdAt: '2026-10-19T00:00:00.000Z',
    }),
    ...Array.from({ length: 1_147 }, (_, index) =>
      makeRun({ id: `older-${index}`, status: 'done', createdAt: '2026-10-18T00:00:00.000Z' }),
    ),
  ];
  const runsState = {
    epoch: fakeGateway.resourceEpoch,
    dependencies: [{ key: { family: 'runs', scope: 'farm' }, revision: 0 }],
  };
  const version = (run: Run) => ({ id: run.id, version: `${run.id}@${run.updatedAt}` });
  fakeGateway.responseForRequest = ({ method, params }) => {
    if (method === 'run.list') {
      const list = (params ?? {}) as RunListParams;
      if (list.versions)
        return {
          payload: {
            runs: [],
            totalCount: runs.length,
            versions: runs.map(version),
            ...(list.includeFamilySummaries
              ? { summaryMeta: { scope: 'returned-runs', isTruncated: false }, familySummaries: [] }
              : {}),
            ...(list.includeProjectAnalytics ? { projectAnalytics: [] } : {}),
          },
          resourceState: runsState,
        };
      const served = list.ids ? runs.filter(({ id }) => list.ids?.includes(id)) : runs;
      return {
        payload: {
          runs: served,
          totalCount: runs.length,
          versions: served.map(version),
          ...(list.view ? { view: list.view } : {}),
        },
        resourceState: runsState,
      };
    }
    if (method === 'decision.list') return { payload: { decisions: [] } };
    if (method === 'fleet.status')
      return { payload: { fleet: { checkedAt: '2026-10-20T00:00:00Z', slots: [], summary: {} } } };
    if (method === 'pr.list') return { payload: { prs: [] } };
    if (method === 'config.projects') return { payload: { projects: [] } };
    if (method === 'workGraph.list') return { payload: { graphs: [] } };
    return { payload: { items: [] } };
  };

  const { gateway } = await import('./gateway-client.js');
  const { getState, initState, runHistoryQuery, activeRunsQuery } = await import('./state.js');
  const { getResourceCache, disposeResourceCache } = await import('./resource-cache.js');
  fakeGateway.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  initState();
  await gateway.setAuthCredentials({ token: 'operator-a-secret' });
  gateway.connect();
  await flush();
  assert.equal(gateway.connectionState, 'connected');
  const cache = getResourceCache()!;
  await Promise.all([cache.retry(runHistoryQuery), cache.retry(activeRunsQuery)]);
  const tagged = await cache.retry(
    resourceQuery<RunListResult>(Methods.RUN_LIST, { tags: ['nightly'] }),
  );
  const family = await cache.retry(
    resourceQuery<RunListResult>(Methods.RUN_LIST, { familyId: 'family-2' }),
  );
  await flush();
  const sentSince = (start: number) =>
    fakeGateway.requests
      .slice(start)
      .filter(({ method }) => method === Methods.RUN_LIST)
      .map(({ params }) => (params ?? {}) as Record<string, unknown>);
  /** What the Evals and Runs refresh buttons do, after the gateway announced a run change. */
  const refresh = async () => {
    const start = fakeGateway.requests.length;
    runsState.dependencies[0].revision += 1;
    fakeGateway.sockets.at(-1)!.event(Events.RESOURCE_CHANGED, {
      version: 1,
      epoch: fakeGateway.resourceEpoch,
      changes: runsState.dependencies,
    });
    await Promise.all([cache.retry(activeRunsQuery), cache.retry(runHistoryQuery)]);
    await flush();
    return sentSince(start);
  };
  return { runs, getState, tagged, family, sent: sentSince(0), refresh };
}

test('with version lists, the run collection and its filtered views read no filtered run.list', async (t) => {
  const { runs, getState, tagged, family, sent, refresh } = await connectWithRuns(t);
  assert.deepEqual(
    getState()
      .runs.slice(0, 2)
      .map(({ id }) => id),
    ['run-1', 'run-2'],
  );
  assert.equal(getState().runs.length, runs.length, 'every live run is listed');
  assert.equal(getState().runsObservation.data?.totalCount, runs.length);
  assert.deepEqual(
    tagged.data?.runs.map(({ id }) => id),
    ['run-1'],
  );
  assert.equal(tagged.data?.totalCount, 1, 'a filtered total counts matching projections');
  assert.deepEqual(
    family.data?.runs.map(({ id }) => id),
    ['run-2'],
  );
  assert.ok(
    sent.some((params) => params.versions === true),
    'the collection reads its versions',
  );
  for (const params of sent)
    for (const filter of FILTERS)
      assert.equal(params[filter], undefined, `no run.list on the wire carries ${filter}`);

  const whole = (params: Record<string, unknown>) => !params.versions && !params.ids;
  assert.deepEqual(sent.filter(whole), [], 'a cold load reads no whole list');
  assert.ok(
    sent.filter(({ ids }) => ids).every(({ view }) => view === 'summary'),
    'catch-up pages ask for summary rows',
  );

  const changed = runs.findIndex(({ id }) => id === 'older-700');
  runs[changed] = { ...runs[changed], summary: 'Renamed', updatedAt: '2026-10-21T00:00:00.000Z' };
  const refreshed = await refresh();
  assert.deepEqual(refreshed.filter(whole), [], 'a refresh reads no whole list');
  assert.deepEqual(
    refreshed.flatMap(({ ids }) => ids ?? []),
    ['older-700'],
    'only the changed row is read again',
  );
  assert.equal(getState().runs.find(({ id }) => id === 'older-700')?.summary, 'Renamed');
});
