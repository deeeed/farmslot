import assert from 'node:assert/strict';
import test from 'node:test';

import { createGatewayResourceCache } from '../../src/client-cache/cache.js';
import { resourceQuery } from '../../src/client-cache/registry.js';
import type { ResourceCacheConnection } from '../../src/client-cache/types.js';
import { Methods } from '../../src/rpc/registry.js';
import type { RunListParams, RunListResult } from '../../src/rpc/run.js';
import { RUN_LIST_SUMMARY_REVISION } from '../../src/runs/list-row.js';
import { runListSummaryRow } from '../../src/runs/list-summary.js';
import { runListRow } from '../../src/runs/list-trim.js';
import { storedRun } from '../fixtures/run.js';

/** One cold read of the run list from a gateway whose summary rows have this revision. */
async function catchUpViews(summaryRows: number | undefined, needed: number | undefined) {
  const run = storedRun('run-1');
  const connection: ResourceCacheConnection = {
    id: 1,
    connected: true,
    metered: false,
    authMode: 'token',
    scope: { gatewayUrl: 'ws://revision.invalid/', principalId: 'p', principalGeneration: 0 },
    authority: { roles: [], workspaceAccess: 'farm' },
    capabilities: {
      httpBearerAuth: true,
      voiceInstructionFormatting: false,
      resourceChanges: {
        version: 1,
        epoch: 'epoch',
        versionLists: true,
        ...(summaryRows ? { summaryRows } : {}),
      },
    },
  };
  const pages: Array<string | undefined> = [];
  const query = resourceQuery<RunListResult>(Methods.RUN_LIST, {});
  const cache = createGatewayResourceCache({
    runListRowView: 'summary',
    ...(needed ? { runListSummaryRevision: needed } : {}),
    transport: {
      getConnection: () => connection,
      onConnectionChange: () => () => {},
      onResourceChanged: () => () => {},
      resynchronize: () => {},
      async request<T>(_method: string, params: unknown) {
        const { versions, view } = params as RunListParams;
        if (!versions) pages.push(view);
        const result: RunListResult = {
          runs: versions ? [] : [view === 'summary' ? runListSummaryRow(run) : runListRow(run)],
          totalCount: 1,
          versions: [{ id: run.id, version: 'v1' }],
          ...(view ? { view } : {}),
        };
        return {
          data: result as T,
          resourceState: {
            epoch: 'epoch',
            dependencies: query.dependencies.map((key) => ({ key, revision: 1 })),
          },
        };
      },
    },
  });
  const state = await cache.retry(query);
  await cache.dispose();
  assert.equal(state.data?.runs.length, 1);
  return pages;
}

test('a client reads full rows from a gateway whose summary rows lack what it needs', async () => {
  const needed = RUN_LIST_SUMMARY_REVISION;
  assert.deepEqual(await catchUpViews(undefined, needed), [undefined]);
  assert.deepEqual(await catchUpViews(needed, needed), ['summary']);
  // A client that names no revision takes any gateway's summary rows.
  assert.deepEqual(await catchUpViews(undefined, undefined), ['summary']);
});
