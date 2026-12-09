import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyConversationDeltaEvents,
  conversationJsonBytes,
} from '../../src/client-cache/native-conversation-events.js';
import { RunListCollection } from '../../src/client-cache/run-list-versions.js';
import {
  decisionListSummaryItem,
  extractRunArtifactManifest,
  type PendingDecision,
  resolveRunSlotId,
  reviewPublicationPending,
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
    },
    acceptanceExecutionContract: {
      schemaVersion: 1,
      runId: id,
      revision: 1,
      registrationRevision: 1,
      baseContractHash: 'a'.repeat(64),
      proofModes: [
        {
          id: 'ac-1',
          text: prose,
          source: 'task',
          proofMode: 'state',
        },
      ],
      inheritedCriterionIds: [],
    },
    acceptanceRegistration: {
      schemaVersion: 1,
      runId: id,
      revision: 1,
      intake: {
        kind: 'pr',
        repo: 'example/farmslot',
        prNumber: 500 + index,
        headSha: 'a'.repeat(40),
      },
      original: [{ id: 'ac-1', text: prose, source: 'task' }],
      derived: [],
      units: [],
    },
    artifactBundle: {
      storeId: 'store-1',
      bundleDigest: 'sha256:abc',
      taskKey: `task-${index}`,
      manifestDigest: 'sha256:def',
    },
    sourcePlan: {
      state: 'planned',
      lock: {
        schemaVersion: 1,
        context: { project: 'demo-project', runId: id },
        generation: 1,
        declarationRevision: 1,
        pinRevision: 0,
        resolvedAt: now,
        entries: [],
        packBindings: {},
        digest: 'sha256:lock',
      },
      workerLock: {
        schemaVersion: 1,
        context: { project: 'demo-project', runId: id },
        generation: 1,
        declarationRevision: 1,
        pinRevision: 0,
        resolvedAt: now,
        entries: [],
        packBindings: {},
        digest: 'sha256:worker-lock',
      },
      bindings: [],
    },
    liveRecipeContext: {
      source: 'recipe-run-artifacts',
      recipeRunId: `recipe-${index}`,
      artifactRoot: '/tmp/artifacts',
      artifactManifest: [
        { path: 'evidence/before-home.png', purpose: 'screenshot', sizeBytes: 3000 },
        { path: 'evidence/after-home.png', purpose: 'screenshot', sizeBytes: 3200 },
      ],
      recipeJson: JSON.stringify({ name: 'demo', notes: prose }),
      recipeQualityArtifact: null,
      qualityReport: null,
      workerLearnings: prose,
      isStale: false,
      selectionReason: 'latest-run',
    },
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
          kind: 'review_gate',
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
              issues: [{ severity: 'minor', file: 'a.ts', description: prose }],
            },
          ],
        },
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
              issues: [{ severity: 'minor', file: 'b.ts', description: prose }],
            },
          ],
        },
      },
    ],
    engineState: {
      openReviewFindings: [{ severity: 'minor', file: 'c.ts', description: prose }],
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
            issues: [{ severity: 'minor', file: 'c.ts', description: prose }],
            artifactPaths: ['artifacts/review.md'],
          },
        ],
      },
    } as Run['engineState'],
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
      diffStat: { filesChanged: 2, insertions: 10, deletions: 4, summary: '2 files' },
      prPackage: { title: 'PR', body: 'y'.repeat(8000), reviewSummary: 'ok', qaChecklist: [] },
      workerReport: 'z'.repeat(8000),
    },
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

test('RunListCollection refetches on full->summary upgrade and bypasses mismatched explicit view', async () => {
  const fullRun = runListRow(makeRichRun(1));
  const summaryRun = runListSummaryRow(makeRichRun(1));
  const requests: Array<Record<string, unknown>> = [];
  const collection = new RunListCollection({
    maxBodyBytes: 2 * 1024 * 1024,
    rowView: 'summary',
    async persist() {},
    async request(params) {
      requests.push({ ...params });
      if (params.versions) {
        return {
          data: {
            runs: [],
            totalCount: 1,
            versions: [{ id: fullRun.id, version: 'v1' }],
          },
        };
      }
      return {
        data: {
          runs: [summaryRun],
          totalCount: 1,
          versions: [{ id: summaryRun.id, version: 'v1' }],
          view: 'summary' as const,
        },
      };
    },
  });

  // Hydrate a legacy pre-upgrade full row with the same version 'v1'
  collection.hydrate({
    entry: {
      id: 'run.list:{"versions":true}',
      data: { totalCount: 1 },
      observedAt: 1,
      accessedAt: 1,
      bytes: 1000,
    },
    rows: [
      {
        id: fullRun.id,
        version: 'v1',
        projection: {
          id: fullRun.id,
          project: fullRun.project,
          flowType: fullRun.flowType,
          status: fullRun.status,
          createdAt: fullRun.createdAt,
          updatedAt: fullRun.updatedAt,
          ticketOrPr: fullRun.ticketOrPr,
          summary: fullRun.summary,
          tags: [],
        },
        body: fullRun,
        bytes: 1000,
      },
    ],
  });

  await collection.refresh({});
  // Must have re-fetched ids with view='summary' despite unchanged version 'v1'
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { ids: [fullRun.id], view: 'summary' });
  // Cached summary collection serves summary/default views, but returns undefined for explicit view='full'
  assert.ok(collection.view({}));
  assert.ok(collection.view({ view: 'summary' }));
  assert.equal(collection.view({ view: 'full' }), undefined);
});

test('runListSummaryRow preserves prWork and reviewPublication policy so Publishing review badge stays accurate', () => {
  const base = makeRichRun(9);
  const run: Run = {
    ...base,
    flowType: 'review',
    status: 'done',
    prWork: {
      kind: 'review',
      id: 'prw-1',
      sourceId: 'src-1',
      pr: { host: 'github.com', repo: 'example/farmslot', number: 509 },
      headSha: 'a'.repeat(40),
      publication: { enabled: true, mode: 'direct' },
    },
    reviewPublication: {
      checkedAt: '2026-12-09T00:00:00.000Z',
    },
  };
  assert.equal(reviewPublicationPending(run), true);
  const summary = runListSummaryRow(run);
  assert.equal(reviewPublicationPending(summary), true);
});

test('RunListCollection survives crash mid-migration without mislabeling untouched rows as summary', async () => {
  const full1 = runListRow(makeRichRun(1));
  const full2 = runListRow(makeRichRun(2));
  const summary1 = runListSummaryRow(makeRichRun(1));
  const summary2 = runListSummaryRow(makeRichRun(2));

  let persistedEntry:
    | { id: string; data: unknown; observedAt: number; accessedAt: number; bytes: number }
    | undefined;
  const persistedRows = new Map<
    string,
    { id: string; version: string; projection: unknown; body?: unknown; bytes: number }
  >([
    [
      full1.id,
      {
        id: full1.id,
        version: 'v1',
        projection: {
          id: full1.id,
          project: full1.project,
          flowType: full1.flowType,
          status: full1.status,
          createdAt: full1.createdAt,
          updatedAt: full1.updatedAt,
          ticketOrPr: full1.ticketOrPr,
          summary: full1.summary,
          tags: [],
        },
        body: full1,
        bytes: 1000,
      },
    ],
    [
      full2.id,
      {
        id: full2.id,
        version: 'v1',
        projection: {
          id: full2.id,
          project: full2.project,
          flowType: full2.flowType,
          status: full2.status,
          createdAt: full2.createdAt,
          updatedAt: full2.updatedAt,
          ticketOrPr: full2.ticketOrPr,
          summary: full2.summary,
          tags: [],
        },
        body: full2,
        bytes: 1000,
      },
    ],
  ]);

  let pageCalls = 0;
  const firstCollection = new RunListCollection({
    maxBodyBytes: 2 * 1024 * 1024,
    rowView: 'summary',
    async persist(merge) {
      persistedEntry = merge.entry;
      for (const upsert of merge.upserts) persistedRows.set(upsert.id, upsert);
      for (const del of merge.deletes) persistedRows.delete(del);
    },
    async request(params) {
      if (params.versions) {
        return {
          data: {
            runs: [],
            totalCount: 2,
            versions: [
              { id: full1.id, version: 'v1' },
              { id: full2.id, version: 'v1' },
            ],
          },
        };
      }
      pageCalls += 1;
      if (pageCalls === 1) {
        // First page serves only full1, then second page crashes!
        return {
          data: {
            runs: [summary1],
            totalCount: 2,
            versions: [{ id: summary1.id, version: 'v1' }],
            view: 'summary' as const,
          },
        };
      }
      throw new Error('simulated crash mid-migration');
    },
  });

  firstCollection.hydrate({
    entry: {
      id: 'run.list:{"versions":true}',
      data: { totalCount: 2 },
      observedAt: 1,
      accessedAt: 1,
      bytes: 2000,
    },
    rows: [...persistedRows.values()],
  });
  await assert.rejects(() => firstCollection.refresh({}), /simulated crash mid-migration/);

  // Simulate restart: hydrate from the partially migrated store.
  const secondRequests: Array<Record<string, unknown>> = [];
  const secondCollection = new RunListCollection({
    maxBodyBytes: 2 * 1024 * 1024,
    rowView: 'summary',
    async persist(merge) {
      persistedEntry = merge.entry;
      for (const upsert of merge.upserts) persistedRows.set(upsert.id, upsert);
    },
    async request(params) {
      secondRequests.push({ ...params });
      if (params.versions) {
        return {
          data: {
            runs: [],
            totalCount: 2,
            versions: [
              { id: full1.id, version: 'v1' },
              { id: full2.id, version: 'v1' },
            ],
          },
        };
      }
      return {
        data: {
          runs: [summary2],
          totalCount: 2,
          versions: [{ id: summary2.id, version: 'v1' }],
          view: 'summary' as const,
        },
      };
    },
  });
  secondCollection.hydrate({
    entry: persistedEntry,
    rows: [...persistedRows.values()],
  });
  // Before second refresh completes, full2 is still 'full', so explicit summary view must not lie.
  assert.equal(secondCollection.view({ view: 'summary' }), undefined);
  await secondCollection.refresh({});
  // Second refresh must fetch ONLY full2 (not full1 which was already summary!).
  assert.equal(secondRequests.length, 2);
  assert.deepEqual(secondRequests[1], { ids: [full2.id], view: 'summary' });
  assert.ok(secondCollection.view({ view: 'summary' }));
});

test('RunListCollection marks rows full when an older gateway omits view and upgrades once supported', async () => {
  const full1 = runListRow(makeRichRun(3));
  const summary1 = runListSummaryRow(makeRichRun(3));
  let gatewayUpgraded = false;
  const requests: Array<Record<string, unknown>> = [];
  const collection = new RunListCollection({
    maxBodyBytes: 2 * 1024 * 1024,
    rowView: 'summary',
    async persist() {},
    async request(params) {
      requests.push({ ...params });
      if (params.versions) {
        return { data: { runs: [], totalCount: 1, versions: [{ id: full1.id, version: 'v1' }] } };
      }
      return gatewayUpgraded
        ? {
            data: {
              runs: [summary1],
              totalCount: 1,
              versions: [{ id: summary1.id, version: 'v1' }],
              view: 'summary' as const,
            },
          }
        : {
            data: {
              runs: [full1],
              totalCount: 1,
              versions: [{ id: full1.id, version: 'v1' }],
            },
          };
    },
  });

  await collection.refresh({});
  // Older gateway omitted `view`: rows must NOT be labeled summary, yet must stay current on this connection.
  assert.equal(collection.complete, true);
  assert.equal(collection.view({ view: 'summary' }), undefined);
  assert.ok(collection.view({}));
  // Second refresh on the same older gateway must NOT re-download full rows when versions didn't change.
  await collection.refresh({});
  assert.equal(requests.length, 3);

  // After reconnect (`abort()`) against an upgraded gateway, unchanged version 'v1' upgrades to summary.
  collection.abort();
  gatewayUpgraded = true;
  await collection.refresh({});
  assert.equal(requests.length, 5);
  assert.deepEqual(requests[4], { ids: [full1.id], view: 'summary' });
  assert.equal(collection.complete, true);
  assert.ok(collection.view({ view: 'summary' }));
});

test('runListSummaryRow retains a complete before/after visual pair even behind unrelated screenshots or on resolved decisions', () => {
  const base = makeRichRun(11);
  const run: Run = {
    ...base,
    liveRecipeContext: undefined,
    steps: [
      {
        ...base.steps[0]!,
        outputs: {
          artifacts: [
            { path: 'evidence/extra-1.png', purpose: 'screenshot', sizeBytes: 1000 },
            { path: 'evidence/extra-2.png', purpose: 'screenshot', sizeBytes: 1000 },
          ],
        },
      },
    ],
    decisions: [
      {
        id: 'dec-res-visual',
        type: 'review_gate',
        title: 'Visual gate',
        description: 'Done',
        createdAt: base.createdAt,
        resolvedAt: base.updatedAt,
        resolvedAction: 'approve',
        actions: [],
        payload: {
          kind: 'ready',
          branch: 'feat/perf',
          prNumber: 511,
          repo: 'example/farmslot',
          artifactManifest: [
            { path: 'evidence/before-modal.png', purpose: 'before screenshot', sizeBytes: 2000 },
            { path: 'evidence/after-modal.png', purpose: 'after screenshot', sizeBytes: 2100 },
          ],
        },
      },
    ],
  };
  const summary = runListSummaryRow(run);
  const paths = extractRunArtifactManifest(summary).map((entry) => entry.path);
  assert.ok(paths.includes('evidence/before-modal.png'));
  assert.ok(paths.includes('evidence/after-modal.png'));
  // Resolved decision keeps its `payload.kind` discriminator without detail fields.
  assert.equal(summary.decisions[0]?.payload?.kind, 'ready');
});
