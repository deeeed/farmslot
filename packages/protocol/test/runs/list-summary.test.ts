import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyConversationDeltaEvents,
  conversationJsonBytes,
} from '../../src/client-cache/native-conversation-events.js';
import {
  decisionListSummaryItem,
  extractRunArtifactManifest,
  type PendingDecision,
  resolveRunSlotId,
  type Run,
  runHasTrimmedDetail,
  runLinkedTicketRefs,
  runListRow,
  runListSummaryRow,
  summarizeRunEvidence,
} from '../../src/index.js';

function makeRichRun(index = 0): Run {
  const id = `run-summary-test-${index}`;
  const now = '2026-12-09T00:00:00.000Z';
  const prose = `Detailed diagnostic context and acceptance criteria notes ${index}. `.repeat(30);
  return {
    id,
    familyId: 'fam-summary',
    lane: 'production',
    flowType: 'dev',
    project: 'demo-project',
    ticketOrPr: `PR-${500 + index}`,
    prNumber: 500 + index,
    status: 'monitoring',
    slotId: 'slot-1',
    branch: 'feat/perf',
    taskFile: 'tasks/TASK.md',
    summary: 'Optimize list payload',
    createdAt: now,
    updatedAt: now,
    taskNote: prose,
    dispatchRequest: {
      project: 'demo-project',
      flowType: 'dev',
      ticketOrPr: `PR-${500 + index}`,
      taskNote: prose,
      ticketData: {
        source: 'github',
        title: 'Perf issue',
        description: prose.repeat(2),
        acceptanceCriteria: ['Fast'],
        affectedArea: 'core',
        stepsToReproduce: ['Run'],
        screenshots: [],
        labels: ['perf'],
      },
    } as unknown as Run['dispatchRequest'],
    acceptanceExecutionContract: {
      version: 1,
      criteria: [{ id: 'ac-1', text: prose }],
    } as unknown as Run['acceptanceExecutionContract'],
    acceptanceRegistration: {
      version: 1,
      original: [{ id: 'ac-1', text: prose }],
      appends: [],
    } as unknown as Run['acceptanceRegistration'],
    sourcePlan: {
      resolvedAt: now,
      sources: [{ id: 's1', ref: 'main', sha: 'a'.repeat(40), notes: prose }],
    } as unknown as Run['sourcePlan'],
    taskDebrief: {
      summary: prose,
      artifactPath: 'artifacts/debrief.md',
      capturedAt: now,
    } as unknown as Run['taskDebrief'],
    liveRecipeContext: {
      recipeJson: prose,
      workerLearnings: prose,
      artifactManifest: [{ path: 'evidence/live.png', purpose: 'screenshot', sizeBytes: 1000 }],
    } as unknown as Run['liveRecipeContext'],
    artifactBundle: {
      bundleDigest: 'sha256:abc',
      capturedAt: now,
    } as unknown as Run['artifactBundle'],
    ticketData: {
      source: 'github',
      title: 'Perf issue',
      description: prose,
      acceptanceCriteria: [prose],
      affectedArea: 'core',
      stepsToReproduce: [prose],
      screenshots: [],
      labels: ['perf'],
      jiraKey: 'PERF-1',
      linkedTickets: [
        {
          ref: 'PERF-2',
          url: 'https://example.invalid/PERF-2',
          title: 'Related',
          description: prose,
          source: 'jira',
        },
      ],
    },
    metrics: {
      runner: 'codex',
      model: 'gpt-5',
      durationMs: 42_000,
      outcome: 'success',
      nudgeCount: 0,
    } as Run['metrics'],
    steps: [
      {
        name: 'dispatch',
        status: 'done',
        startedAt: now,
        completedAt: now,
        durationMs: 1200,
        detail: prose,
        outputs: {
          selectedSlot: 'slot-1',
          runner: 'codex',
          model: 'gpt-5',
          extraSmallBlob: { note: 'x'.repeat(260) },
        },
      },
      {
        name: 'work',
        status: 'done',
        startedAt: now,
        completedAt: now,
        durationMs: 18_000,
        outputs: {
          verdict: 'pass',
          diffStat: { files: 3, additions: 40, deletions: 12 },
          artifacts: [
            { path: 'evidence/before-home.png', purpose: 'before screenshot', sizeBytes: 3000 },
            { path: 'evidence/after-home.png', purpose: 'after screenshot', sizeBytes: 3200 },
            { path: 'logs/verbose-trace.txt', purpose: 'debug log', sizeBytes: 4000 },
          ],
        },
      },
    ] as Run['steps'],
    decisions: [
      {
        id: 'dec-resolved',
        type: 'review_gate',
        title: 'Resolved review',
        description: prose,
        createdAt: now,
        resolvedAt: now,
        resolvedAction: 'approve',
        actions: [{ id: 'approve', label: 'Approve', style: 'primary', description: prose }],
        payload: {
          kind: 'ready',
          branch: 'feat/perf',
          prNumber: 500,
          repo: 'example/farmslot',
          diffStat: { files: 3, additions: 40, deletions: 12 },
          reviews: [
            {
              id: 'r1',
              mode: 'cold',
              loopNumber: 1,
              verdict: 'pass',
              unresolvedCount: 0,
              runner: 'codex',
              model: 'gpt-5',
              issues: [{ file: 'a.ts', description: prose }],
            },
          ],
        } as unknown as Run['decisions'][number]['payload'],
      },
      {
        id: 'dec-open',
        type: 'engine_human_gate',
        title: 'Publish PR',
        description: prose,
        createdAt: now,
        actions: [{ id: 'approve', label: 'Approve', style: 'primary', description: prose }],
        payload: {
          kind: 'ready',
          branch: 'feat/perf',
          prNumber: 500,
          repo: 'example/farmslot',
          diffStat: { files: 3, additions: 40, deletions: 12 },
          reviews: [
            {
              id: 'r2',
              mode: 'cold',
              loopNumber: 1,
              verdict: 'pass',
              unresolvedCount: 0,
              runner: 'codex',
              model: 'gpt-5',
              issues: [{ file: 'b.ts', description: prose }],
            },
          ],
        } as unknown as Run['decisions'][number]['payload'],
      },
    ] as Run['decisions'],
    engineState: {
      generation: 2,
      validationPlan: { summary: prose },
      publishGate: {
        packageHash: 'pkg-1',
        reviews: [
          {
            id: 'pg-1',
            mode: 'cold',
            loopNumber: 1,
            verdict: 'pass',
            unresolvedCount: 0,
            source: 'dispatch',
            runner: 'codex',
            model: 'gpt-5',
            issues: [{ file: 'c.ts', description: prose }],
            artifactPaths: ['artifacts/review.md'],
          },
        ],
      },
    } as unknown as Run['engineState'],
    output: {
      workerFinished: true,
      capturedAt: now,
      manifestDigest: 'digest-1',
      artifactManifest: [{ path: 'artifacts/demo.mp4', purpose: 'video', sizeBytes: 100_000 }],
    } as Run['output'],
  };
}

test('runListRow drops detail-only megablobs and sets detailTrimmed', () => {
  const run = makeRichRun();
  const row = runListRow(run);
  assert.equal(runHasTrimmedDetail(row), true);
  assert.equal('dispatchRequest' in row, false);
  assert.equal('acceptanceExecutionContract' in row, false);
  assert.equal('acceptanceRegistration' in row, false);
  assert.equal('sourcePlan' in row, false);
  assert.equal('taskDebrief' in row, false);
  // liveRecipeContext stays on default runListRow for older clients that derive evidence counts directly.
  assert.equal('liveRecipeContext' in row, true);
  assert.equal('artifactBundle' in row, false);
  assert.deepEqual(row.evidenceSummary, summarizeRunEvidence(run));
});

test('runListSummaryRow shrinks payload by >80% while preserving list-surface data', () => {
  const run = makeRichRun();
  const fullBytes = Buffer.byteLength(JSON.stringify(run));
  const summary = runListSummaryRow(run);
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary));

  assert.ok(
    summaryBytes < fullBytes * 0.2,
    `expected >80% reduction: summary=${summaryBytes}B full=${fullBytes}B`,
  );
  assert.equal(runHasTrimmedDetail(summary), true);
  assert.equal('liveRecipeContext' in summary, false);
  assert.equal(resolveRunSlotId(summary), 'slot-1');
  assert.deepEqual(runLinkedTicketRefs(summary), ['PR-500', 'PERF-1', 'PERF-2']);
  assert.deepEqual(summary.evidenceSummary, summarizeRunEvidence(run));

  // Before/after visual artifact paths stay intact for RunCard previews.
  const artifactPaths = extractRunArtifactManifest(summary).map((a) => a.path);
  assert.ok(artifactPaths.includes('evidence/before-home.png'));
  assert.ok(artifactPaths.includes('evidence/after-home.png'));
  assert.equal(artifactPaths.includes('logs/verbose-trace.txt'), false);

  // Arbitrary non-allowlisted step outputs and resolved decision payloads are stripped.
  assert.equal('extraSmallBlob' in (summary.steps[0]?.outputs ?? {}), false);
  assert.equal(summary.decisions[0]?.resolvedAction, 'approve');
  assert.equal(summary.decisions[0]?.description, '');
  assert.equal(summary.decisions[1]?.id, 'dec-open');
  assert.equal((summary.decisions[1]?.description.length ?? 0) <= 240, true);
});

test('decisionListSummaryItem strips heavy payloads and checkSnapshot while keeping inbox fields', () => {
  const heavy: PendingDecision = {
    id: 'dec-1',
    type: 'engine_human_gate',
    slotId: 'slot-1',
    title: 'Ready to publish',
    description: 'Review details '.repeat(60),
    createdAt: '2026-12-09T00:00:00.000Z',
    actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
    context: {
      runId: 'run-1',
      checkSnapshot: {
        checks: Array.from({ length: 20 }, (_, i) => ({ name: `c-${i}`, log: 'x'.repeat(200) })),
      },
    },
    payload: {
      kind: 'ready',
      branch: 'feat/perf',
      prNumber: 123,
      repo: 'example/farmslot',
      diffStat: { files: 2, additions: 10, deletions: 4 },
      prPackage: { title: 'PR', body: 'y'.repeat(8000) },
      workerReport: 'z'.repeat(8000),
      gateSummary: { headline: 'Ready', narrative: 'w'.repeat(4000) },
    } as unknown as PendingDecision['payload'],
  };

  const fullBytes = Buffer.byteLength(JSON.stringify(heavy));
  const summary = decisionListSummaryItem(heavy);
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary));

  assert.ok(summaryBytes < fullBytes * 0.15, `summary=${summaryBytes}B full=${fullBytes}B`);
  assert.equal(summary.id, 'dec-1');
  assert.equal(summary.slotId, 'slot-1');
  assert.equal('checkSnapshot' in summary.context, false);
  assert.ok(summary.payloadTrimmed?.includes('context.checkSnapshot'));
  assert.ok(summary.payloadTrimmed?.includes('prPackage'));
  assert.ok(summary.payloadTrimmed?.includes('workerReport'));
});

test('mergeToolOutputDelta keeps exact retainedBytes on both append and tail-truncation', () => {
  let state = {
    cursor: 1,
    events: [
      {
        sequence: 1,
        sessionId: 'sess-1',
        nativeId: 'tool-1',
        commandId: 'cmd-1',
        generation: 1,
        type: 'tool.started' as const,
        at: '2026-12-09T00:00:00.000Z',
        tool: { id: 'tool-1', name: 'bash', status: 'running' as const, output: '' },
      },
    ],
    omissions: [],
    coalescedThrough: {},
    retainedBytes: 0,
    historyBefore: 0,
    lastEventAt: '2026-12-09T00:00:00.000Z',
  };
  state.retainedBytes = conversationJsonBytes(state.events[0]);

  const chunk = 'line output with "quotes" and \\slashes\\ and emoji 🚀\n'.repeat(20);
  for (let seq = 2; seq <= 45; seq += 1) {
    const next = applyConversationDeltaEvents(
      state as Parameters<typeof applyConversationDeltaEvents>[0],
      {
        kind: 'delta',
        cursor: { sessionId: 'sess-1', sequence: seq },
        page: {
          events: [
            {
              sequence: seq,
              sessionId: 'sess-1',
              nativeId: 'tool-1',
              commandId: 'cmd-1',
              generation: 1,
              type: 'tool.output.delta',
              at: '2026-12-09T00:00:01.000Z',
              chunk,
            },
          ],
        },
      } as Parameters<typeof applyConversationDeltaEvents>[1],
    );
    state = next as typeof state;
  }

  const exactBytes = state.events.reduce((sum, ev) => sum + conversationJsonBytes(ev), 0);
  assert.equal(state.retainedBytes, exactBytes);
});
