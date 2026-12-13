// ADR-065 Amendment 15: while the engine sends a stale receipt back by itself, its hold's
// decision is not a person's. Every read leaves it out and a resolution is refused until the
// engine hands the hold over.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { PipelineSteps as S, type Run } from '@farmslot/protocol';

await import('../../runtime/mock-pty.test-support.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
const { runGet, runList } = await import('./context.js');
const { decisionList, decisionResolve } = await import('../decisions.js');
const { familyObservabilityGet } = await import('../family-observability.js');
const { runContextBundle, runRecoveryProposal } = await import('../operator.js');
const { askForResultDecision } = await import('../../run-completion/stale-receipt-send-back.js');
// The hand-over announces the decision through the gateway's broadcaster: loaded once, up front.
await import('../../server.js');

const staleReason = {
  code: 'deterministic-stale' as const,
  prerequisite: 'deterministic' as const,
  message: 'Step 4 is stale.',
  actionId: 'hold' as const,
};

/** A run COMPLETE refused for a stale receipt, quietly held for the engine's send-back. */
function heldForSendBack(t: TestContext): Run {
  const run = createRun({ flowType: 'dev', project: 'quiet-hold-proj', ticketOrPr: 'QH-1' });
  updateRun(run.id, {
    status: 'needs-decision',
    engineState: { generation: 1, staleReceiptHold: {} },
    steps: [
      {
        name: S.COMPLETE,
        status: 'failed',
        outputs: { gatePrerequisiteRefusal: { reasons: [staleReason] } },
      },
    ],
    decisions: [
      {
        id: `result-${run.id}`,
        type: 'engine_result_decision',
        title: 'Result needs a decision',
        description: 'COMPLETE was refused',
        createdAt: new Date().toISOString(),
        actions: [],
        payload: {
          kind: 'result-decision',
          stoppedAt: 'complete',
          reason: 'COMPLETE was refused',
          refusal: { message: 'COMPLETE was refused', reasons: [staleReason] },
          delivered: { headSha: 'abc123' },
          findingsDigest: 'digest',
          actions: [{ id: 'close-result', available: true, requiresReason: false }],
        },
      },
    ],
  });
  t.after(async () => {
    if (!getRun(run.id)) return;
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return getRun(run.id)!;
}

async function servedDecisionCounts(run: Run) {
  const listed = (await decisionList()).decisions.filter((d) => d.id === `result-${run.id}`);
  const [row] = (await runList({ ids: [run.id] })).runs;
  const [summary] = (await runList({ ids: [run.id], view: 'summary' })).runs;
  const { snapshot } = await familyObservabilityGet({ familyId: run.familyId });
  const { proposal } = await runRecoveryProposal({ runId: run.id });
  return {
    family: snapshot.runs.find((entry) => entry.runId === run.id)!.decisions?.length,
    context: (await runContextBundle({ runId: run.id })).pendingDecisions.length,
    recovery: proposal.evidence.filter((entry) => entry.label.startsWith('Pending decision'))
      .length,
    list: listed.length,
    get: (await runGet({ runId: run.id })).run.decisions.length,
    snapshot: (await runGet({ runId: run.id, view: 'snapshot' })).run.decisions.length,
    row: row!.decisions.length,
    summary: summary!.decisions.length,
  };
}

test('a quiet send-back hold shows no decision and refuses resolution until handed over', async (t) => {
  const run = heldForSendBack(t);
  const decisionId = `result-${run.id}`;

  assert.deepEqual(await servedDecisionCounts(run), {
    family: 0,
    context: 0,
    recovery: 0,
    list: 0,
    get: 0,
    snapshot: 0,
    row: 0,
    summary: 0,
  });
  await assert.rejects(
    decisionResolve({ decisionId, actionId: 'close-result' }),
    /sending this result back to its worker/,
  );
  assert.equal(getRun(run.id)!.status, 'needs-decision');
  assert.equal(getRun(run.id)!.decisions[0]!.resolvedAt, undefined);

  await askForResultDecision(run.id);

  assert.equal(getRun(run.id)!.engineState?.staleReceiptHold, undefined);
  assert.deepEqual(await servedDecisionCounts(run), {
    family: 1,
    context: 1,
    recovery: 1,
    list: 1,
    get: 1,
    snapshot: 1,
    row: 1,
    summary: 1,
  });
});
