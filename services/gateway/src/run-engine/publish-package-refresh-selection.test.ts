import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { ReadyGatePrPackage, RunDecision } from '@farmslot/protocol';

import '../core/private-pool.test-support.js';

import type { PrepareCompletionPackageOptions } from '../run-completion/orchestrator.js';
import * as realOrchestrator from '../run-completion/orchestrator.js';

import * as realTaskArtifacts from './task-artifacts.js';

/** What the refresh asked package preparation for; the sentinel stops it there. */
const prepared: Array<PrepareCompletionPackageOptions | undefined> = [];
const STOP = new Error('selection recorded');
mock.module('../run-completion/orchestrator.js', {
  namedExports: {
    ...realOrchestrator,
    prepareCompletionPackageTransitionLocked: async (
      _runId: string,
      options?: PrepareCompletionPackageOptions,
    ) => {
      prepared.push(options);
      throw STOP;
    },
  },
});
mock.module('./task-artifacts.js', {
  namedExports: {
    ...realTaskArtifacts,
    getDiffStat: async () => ({ files: 1, additions: 1, deletions: 0 }),
  },
});
// The real orchestrator's graph already loaded the refresh with the real preparation, so the
// refresh is loaded again as its own module instance, which resolves the mocks above.
const freshRefresh = new URL('./publish-package-refresh.js?mocked-preparation', import.meta.url);
const { refreshPublishPackage }: typeof import('./publish-package-refresh.js') = await import(
  freshRefresh.href
);
const { createRun, updateRun } = await import('../runs/store.js');
const { deleteTestRunIfPresent, makeReadyGatePackage } = await import('./test-fixtures.js');

test('the refresh marks only a selection the caller sent as the operator choice', async (t) => {
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'refresh-selection',
    ticketOrPr: 'REFRESH-SELECTION-1',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  // The held package selected nothing; without a slot the refresh keeps its HEAD.
  const held = makeReadyGatePackage({ selectedEvidenceKeys: [] });
  const gateFor = (prPackage: ReadyGatePrPackage): RunDecision => ({
    id: 'ready',
    type: 'engine_human_gate',
    title: 'Ready',
    description: '',
    createdAt: prPackage.createdAt,
    actions: [{ id: 'approve-publish', label: 'Approve', style: 'primary' }],
    payload: {
      kind: 'ready',
      prNumber: null,
      repo: null,
      branch: prPackage.branch,
      diffStat: prPackage.diffStat,
      workerReport: '',
      prPackage,
    },
  });
  const decision = gateFor(held);
  updateRun(run.id, { status: 'human-gating', decisions: [decision] });

  const refresh = (selectedEvidenceKeys?: string[]) =>
    assert.rejects(
      refreshPublishPackage({
        runId: run.id,
        decisionId: decision.id,
        ...(selectedEvidenceKeys ? { selectedEvidenceKeys } : {}),
      }),
      STOP,
    );
  await refresh([]);
  await refresh();
  // A package that carries the operator's choice passes it on to the next automatic rebuild.
  updateRun(run.id, { decisions: [gateFor({ ...held, operatorSelectedEvidence: true })] });
  await refresh();
  assert.deepEqual(
    prepared.map((options) => [options?.selectedEvidenceKeys, options?.operatorSelectedEvidence]),
    [
      // The operator's empty selection is theirs, kept as sent.
      [[], true],
      // The inherited empty selection is not, so preparation may select the default evidence.
      [[], false],
      // The held package records that its empty selection was the operator's.
      [[], true],
    ],
  );
});
