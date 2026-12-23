import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunListRow } from '@farmslot/protocol';

import { installFakeGateway } from './testing/fake-gateway.js';

function makeRun(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-1',
    familyId: 'family-1',
    parentRunId: null,
    lane: 'production',
    flowType: 'fix-bug',
    mode: 'autonomous',
    status: 'done',
    project: 'farm',
    ticketOrPr: 'PROJ-1',
    slotId: null,
    branch: 'fix/proj-1',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus' },
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

const cases: [name: string, run: Partial<RunListRow>, missing: boolean][] = [
  ['fix-bug run on a feature branch', {}, true],
  ['review-pr run on a feature branch', { flowType: 'review-pr' }, true],
  ['pr-complete run on a feature branch', { flowType: 'pr-complete' }, true],
  ['update-branch run on a feature branch', { flowType: 'update-branch' }, true],
  ['explicit default completion policy', { completionPolicy: 'default' }, true],
  ['comparison run that is not an eval', { lane: 'comparison' }, true],
  ['fix-bug run with a PR', { prNumber: 42 }, false],
  ['fix-bug run on the default branch', { branch: 'main' }, false],
  ['dev run', { flowType: 'dev' }, false],
  // No policy set, so only the eval check can clear these two.
  ['eval candidate by ticket', { lane: 'comparison', ticketOrPr: 'EVAL-1234' }, false],
  [
    'eval candidate by experiment',
    {
      engineState: {
        evalExperiment: {
          experimentId: 'experiment-1',
          experimentKey: 'key-1',
          experimentManifestPath: '/tmp/experiment.json',
          packagePath: '/tmp/candidate.json',
          candidateStrategyFingerprint: 'fingerprint',
          trialId: 'trial-1',
        },
      },
    },
    false,
  ],
  // Not an eval, so only the policy check can clear it.
  ['artifact-only fix-bug run', { completionPolicy: 'artifact-only' }, false],
];

test('PR missing shows only on runs that publish a PR', async (t) => {
  const fakeGateway = installFakeGateway(t, 'operator-a');
  fakeGateway.responseForRequest = ({ method }) => {
    if (method === 'run.list') return { payload: { runs: [], totalCount: 0 } };
    if (method === 'decision.list') return { payload: { decisions: [] } };
    if (method === 'fleet.status')
      return { payload: { fleet: { checkedAt: '2026-12-20T00:00:00Z', slots: [], summary: {} } } };
    if (method === 'pr.list') return { payload: { prs: [] } };
    if (method === 'config.projects') return { payload: { projects: [] } };
    if (method === 'workGraph.list') return { payload: { graphs: [] } };
    return { payload: { items: [] } };
  };
  const { gateway } = await import('./gateway-client.js');
  const { getState, initState, isPrLinkageMissing } = await import('./state.js');
  const { disposeResourceCache } = await import('./resource-cache.js');
  fakeGateway.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };

  initState();
  assert.equal(isPrLinkageMissing(makeRun()), false, 'no badge before projects hydrate');
  await gateway.setAuthCredentials({ token: 'operator-a-secret' });
  gateway.connect();
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(getState().hydrated.projects, true);

  for (const [name, run, missing] of cases)
    await t.test(`${name}: ${missing ? 'missing' : 'not missing'}`, () => {
      assert.equal(isPrLinkageMissing(makeRun(run)), missing);
    });
});
