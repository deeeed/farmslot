process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { type Run, runListRow, runListSummaryRow } from '@farmslot/protocol';

await import('../../runtime/mock-pty.test-support.js');
const { RUN_LIST_SUMMARY_PAGE_MAX_BYTES } = await import('../../runs/list-version.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../../runs/store.js');
const { runList } = await import('./context.js');
const { decisionList } = await import('../decisions.js');

function makeFixtureRun(t: TestContext, ticketOrPr: string): Run {
  const run = createRun({ flowType: 'dev', project: 'summary-proj', ticketOrPr });
  const prose = `Summary test notes for ${ticketOrPr}. `.repeat(40);
  updateRun(run.id, {
    status: 'monitoring',
    summary: `Work on ${ticketOrPr}`,
    taskNote: prose,
    steps: [
      {
        name: 'dispatch',
        status: 'done',
        detail: prose,
        outputs: { selectedSlot: 'slot-1', runner: 'codex', extraBlob: 'x'.repeat(280) },
      },
    ],
    decisions: [
      {
        id: `dec-${run.id}`,
        type: 'engine_human_gate',
        title: 'Ready gate',
        description: prose,
        createdAt: new Date().toISOString(),
        actions: [{ id: 'approve', label: 'Approve', style: 'primary', description: prose }],
        context: { checkSnapshot: { checks: [{ name: 'ci', log: 'y'.repeat(4000) }] } },
        payload: {
          kind: 'ready',
          branch: 'feat/summary',
          prNumber: 77,
          repo: 'example/farmslot',
          diffStat: { files: 1, additions: 5, deletions: 2 },
          prPackage: {
            id: 'pkg-1',
            packageHash: 'hash-1',
            artifactPath: 'artifacts/pr-package.json',
            branch: 'feat/summary',
            diffStat: { files: 1, additions: 5, deletions: 2 },
            draftTitle: 'PR',
            draftBody: 'b'.repeat(6000),
            reviewArtifactIds: [],
            gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'test' },
            publicationTarget: 'ready',
            publicationStatus: 'not_published',
            createdAt: new Date().toISOString(),
          },
          workerReport: 'w'.repeat(6000),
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

test('run.list supports view="summary" for full lists and ids catch-up pages, and rejects invalid view', async (t) => {
  const run = makeFixtureRun(t, 'SUM-1');

  const fullReply = await runList({ project: 'summary-proj' });
  const summaryReply = await runList({ project: 'summary-proj', view: 'summary' });
  const idsSummaryReply = await runList({ ids: [run.id], view: 'summary' });

  const fullRow = fullReply.runs.find((r) => r.id === run.id)!;
  const summaryRow = summaryReply.runs.find((r) => r.id === run.id)!;
  const idsSummaryRow = idsSummaryReply.runs.find((r) => r.id === run.id)!;

  assert.deepEqual(fullRow, runListRow(run));
  assert.deepEqual(summaryRow, runListSummaryRow(run));
  assert.deepEqual(idsSummaryRow, runListSummaryRow(run));
  assert.ok(
    Buffer.byteLength(JSON.stringify(summaryRow)) < Buffer.byteLength(JSON.stringify(fullRow)),
  );
  assert.ok(RUN_LIST_SUMMARY_PAGE_MAX_BYTES < 512 * 1024);

  await assert.rejects(
    () => runList({ view: 'invalid' as 'summary' }),
    (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS',
  );
});

test('decision.list supports view="summary" and preserves default full payloads', async (t) => {
  const run = makeFixtureRun(t, 'SUM-DEC-1');
  const targetId = `dec-${run.id}`;

  const full = await decisionList();
  const summary = await decisionList({ view: 'summary' });

  const fullDecision = full.decisions.find((d) => d.id === targetId)!;
  const summaryDecision = summary.decisions.find((d) => d.id === targetId)!;

  assert.ok(fullDecision);
  assert.ok(summaryDecision);
  assert.ok(
    Buffer.byteLength(JSON.stringify(summaryDecision)) <
      Buffer.byteLength(JSON.stringify(fullDecision)) * 0.5,
  );
  assert.equal('checkSnapshot' in summaryDecision.context, false);
  assert.ok(summaryDecision.payloadTrimmed?.includes('prPackage'));

  await assert.rejects(
    () => decisionList({ view: 'bogus' as 'summary' }),
    (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS',
  );
});
