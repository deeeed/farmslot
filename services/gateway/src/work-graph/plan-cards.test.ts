import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  Events,
  type FleetStatus,
  WORK_GRAPH_CARD_PENDING_GRACE_MS,
  WORK_GRAPH_MAX_CARDS_PER_GRAPH,
  type WorkGraphCardPayload,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { resourceRevisions } from '../resources/revisions.js';
import type { WorkOriginator } from '../security/work-originator.js';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-plan-cards-test-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });

test.after(() => rm(testDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const operator: WorkOriginator = { kind: 'principal', principalId: 'local-admin' };
const emptyFleet: FleetStatus = {
  checkedAt: '2026-12-19T00:00:00.000Z',
  slots: [],
  summary: {
    total: 0,
    ready: 0,
    busy: 0,
    held: 0,
    manual: 0,
    disabled: 0,
    blocked: 0,
    warmCount: 0,
  },
};

const broadcastedEvents: Array<{ event: string; payload: unknown }> = [];
const fleetState = await import('../fleet/state.js');
const workGraph = await import('./store.js');
const methods = await import('../methods/work-graph.js');
const { assertActivePlanCardClaim, withAdmittedPlanCardClaim } = await import('./plan-cards.js');
const { reconcilePendingPlanCardCommands, setPlanCardReconcilePortsForTests } =
  await import('./plan-cards-reconcile.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');

fleetState.setCachedFleetForTests(emptyFleet);
workGraph.initWorkGraphStore((event, payload) => {
  broadcastedEvents.push({ event, payload });
});
await workGraph.loadWorkGraphs();

const asOperator = <T>(operation: () => Promise<T>) =>
  runWithSessionOriginator(
    { id: 'local-admin', subject: { type: 'person', displayName: 'Operator' }, roles: [] },
    operation,
  );

let graphCounter = 0;
async function createTestGraph(title = 'Lead Plan') {
  graphCounter += 1;
  const created = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: `${title} ${graphCounter}` },
    operator,
  );
  return created.graph.graph.id;
}

const sampleVisualCard = (label: string): WorkGraphCardPayload => ({
  version: 1,
  kind: 'visual',
  title: `Pipeline ${label}`,
  summary: `Live status ${label}`,
  html: `<div class="card"><h3 id="s">${label}</h3><svg viewBox="0 0 120 32"><rect x="2" y="2" width="116" height="28" rx="6"/></svg></div>`,
  annotatable: true,
});

const sampleChoiceCard = (title: string): WorkGraphCardPayload => ({
  version: 1,
  kind: 'choice',
  title,
  questions: [
    {
      id: 'q1',
      prompt: 'Next action',
      options: [{ label: 'Ship now', recommended: true }, { label: 'Hold' }],
    },
  ],
});

test('upsert, in-place update by stable cardId, receipt transitions, list, persistence, and ADR-071 notifications', async () => {
  const graphId = await createTestGraph('Lifecycle');
  const revBefore = resourceRevisions.revision({
    family: 'planning',
    collection: 'work-graphs',
    itemId: graphId,
  });
  broadcastedEvents.length = 0;

  // 1. Insert new visual card
  const first = await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'lane-health',
      slotOrder: 1,
      pinned: true,
      authorSessionId: 'lead-session-1',
      card: sampleVisualCard('v1'),
    }),
  );
  assert.equal(first.created, true);
  assert.equal(first.card.id, 'lane-health');
  assert.equal(first.card.revision, 1);
  assert.equal(first.card.receiptStatus, 'open');
  assert.equal(first.graph.cards?.length, 1);
  assert.equal(first.graph.cardCount, 1);

  // workGraph.list and operator-scoped workGraph.get omit card bodies; admin workGraph.get includes bodies
  const listedGraph = methods.workGraphList().graphs.find((g) => g.graph.id === graphId);
  assert.equal(listedGraph?.cardCount, 1);
  assert.equal(listedGraph?.cards, undefined);
  assert.equal(methods.workGraphGet({ graphId }, false).graph.cardCount, 1);
  assert.equal(methods.workGraphGet({ graphId }, false).graph.cards, undefined);
  assert.equal(methods.workGraphGet({ graphId }, true).graph.cards?.length, 1);

  const revAfterInsert = resourceRevisions.revision({
    family: 'planning',
    collection: 'work-graphs',
    itemId: graphId,
  });
  assert.ok(revAfterInsert > revBefore, 'upsert must advance ADR-071 work-graphs revision');
  const lastBroadcast = broadcastedEvents.at(-1);
  assert.equal(lastBroadcast?.event, Events.WORK_GRAPH_UPDATED);
  const broadcastGraph = (lastBroadcast?.payload as { graph: WorkGraphProjection }).graph;
  assert.equal(broadcastGraph.cardCount, 1);
  assert.equal(broadcastGraph.cards, undefined, 'legacy broadcast must omit card bodies');

  // 2. Update same cardId in place (no duplicate created, preserves slotOrder/pinned)
  const updated = await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'lane-health',
      card: sampleVisualCard('v2'),
    }),
  );
  assert.equal(updated.created, false);
  assert.equal(updated.card.revision, 2);
  assert.equal(updated.graph.cards?.length, 1);
  assert.equal(updated.card.card.title, 'Pipeline v2');
  assert.equal(updated.card.slotOrder, 1);
  assert.equal(updated.card.pinned, true);
  assert.equal(updated.card.authorSessionId, 'lead-session-1');

  // 3. Receipt transitions: open -> past -> dismissed -> open
  const past = await asOperator(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'lane-health',
      receiptStatus: 'past',
      receiptSummary: 'Reviewed v2',
    }),
  );
  assert.equal(past.card.receiptStatus, 'past');
  assert.equal(past.card.receiptSummary, 'Reviewed v2');
  assert.equal(methods.workGraphCardList({ graphId, includePast: false }).cards.length, 0);
  assert.equal(methods.workGraphCardList({ graphId }).cards.length, 1);

  const dismissed = await asOperator(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'lane-health',
      receiptStatus: 'dismissed',
    }),
  );
  assert.equal(dismissed.card.receiptStatus, 'dismissed');
  assert.equal(dismissed.card.receiptSummary, undefined);
  assert.equal(methods.workGraphCardList({ graphId, includeDismissed: false }).cards.length, 0);

  // 4. Reload from disk preserves cards accurately
  await workGraph.loadWorkGraphs();
  const reloaded = methods.workGraphCardList({ graphId });
  assert.equal(reloaded.cards.length, 1);
  assert.equal(reloaded.cards[0]?.card.title, 'Pipeline v2');
  assert.equal(reloaded.cards[0]?.receiptStatus, 'dismissed');

  // 5. Reopen then remove
  const reopened = await asOperator(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'lane-health',
      receiptStatus: 'open',
    }),
  );
  assert.equal(reopened.card.receiptStatus, 'open');

  const revBeforeRemove = resourceRevisions.revision({
    family: 'planning',
    collection: 'work-graphs',
    itemId: graphId,
  });
  const removed = await asOperator(() =>
    methods.workGraphCardRemove({ graphId, cardId: 'lane-health' }),
  );
  assert.equal(removed.removedCardId, 'lane-health');
  assert.equal(removed.graph.cards, undefined);
  assert.ok(
    resourceRevisions.revision({
      family: 'planning',
      collection: 'work-graphs',
      itemId: graphId,
    }) > revBeforeRemove,
  );
});

test('enforces per-graph card count cap (12), allows in-place update at cap, and enforces total byte cap', async () => {
  const graphId = await createTestGraph('Bounds');

  for (let i = 0; i < WORK_GRAPH_MAX_CARDS_PER_GRAPH; i += 1) {
    const res = await asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: `card-${i}`,
        slotOrder: i,
        card: sampleChoiceCard(`Card ${i}`),
      }),
    );
    assert.equal(res.created, true);
  }

  // 13th distinct card must fail closed
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: 'card-overflow',
        card: sampleChoiceCard('Overflow'),
      }),
    ),
    /maximum of 12 custom cards/,
  );

  // Updating an existing cardId while at the 12-card cap succeeds cleanly
  const inPlace = await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'card-0',
      card: sampleChoiceCard('Card 0 updated'),
    }),
  );
  assert.equal(inPlace.created, false);
  assert.equal(inPlace.graph.cards?.length, WORK_GRAPH_MAX_CARDS_PER_GRAPH);

  // Total per-graph byte cap (512 KiB) rejects adding a 5th ~120 KiB visual card
  const byteGraphId = await createTestGraph('ByteCap');
  const bigHtml = `<div class="card">${'x'.repeat(120 * 1024)}</div>`;
  for (let i = 0; i < 4; i += 1) {
    await asOperator(() =>
      methods.workGraphCardUpsert({
        graphId: byteGraphId,
        cardId: `big-${i}`,
        card: {
          version: 1,
          kind: 'visual',
          title: `Big ${i}`,
          html: bigHtml,
          annotatable: true,
        },
      }),
    );
  }
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId: byteGraphId,
        cardId: 'big-overflow',
        card: {
          version: 1,
          kind: 'visual',
          title: 'Big 4',
          html: bigHtml,
          annotatable: true,
        },
      }),
    ),
    /exceed total byte cap/,
  );
});

test('fails closed on invalid payloads, visual scripts, external URLs, unsafe paths, and corrupt disk rows', async () => {
  const graphId = await createTestGraph('FailClosed');

  // Visual script injection
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: 'bad-script',
        card: {
          version: 1,
          kind: 'visual',
          title: 'XSS',
          html: '<div><script>alert(1)</script></div>',
          annotatable: true,
        },
      }),
    ),
    /disallows <script>/,
  );

  // Visual external URL
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: 'bad-url',
        card: {
          version: 1,
          kind: 'visual',
          title: 'Tracker',
          html: '<img src="https://evil.test/pixel.png" alt="x"/>',
          annotatable: true,
        },
      }),
    ),
    /inline data:image/,
  );

  // Unsafe media artifact path traversal
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: 'bad-path',
        card: {
          version: 1,
          kind: 'media',
          title: 'Traversal',
          items: [{ kind: 'image', label: 'bad', runId: 'run-1', artifactPath: '../secret.png' }],
        },
      }),
    ),
    /failed ADR-073 validation/,
  );

  // Invalid cardId
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: '../escape',
        card: sampleChoiceCard('Bad id'),
      }),
    ),
    /cardId is required/,
  );

  assert.equal(methods.workGraphCardList({ graphId }).cards.length, 0);

  // Corrupt card tampered onto disk is dropped fail-closed on reload
  await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'good-card',
      card: sampleVisualCard('good'),
    }),
  );
  const graphPath = path.join(process.env.FARMSLOT_WORK_GRAPH_DIR!, `${graphId}.json`);
  const persisted = JSON.parse(await readFile(graphPath, 'utf-8')) as {
    cards: unknown[];
  };
  persisted.cards.push({
    id: 'tampered',
    graphId,
    slotOrder: 9,
    pinned: true,
    updatedAt: '2026-12-19T00:00:00.000Z',
    receiptStatus: 'open',
    card: {
      version: 1,
      kind: 'visual',
      title: 'Tampered',
      html: '<script>evil()</script>',
      annotatable: true,
    },
  });
  await writeFile(graphPath, JSON.stringify(persisted, null, 2), 'utf-8');
  await workGraph.loadWorkGraphs();
  const afterReload = methods.workGraphCardList({ graphId });
  assert.deepEqual(
    afterReload.cards.map((c) => c.id),
    ['good-card'],
  );
});

test('archiving a work graph clears stale custom cards and notifies subscribed clients', async () => {
  const graphId = await createTestGraph('ArchiveCleanup');
  await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'ephemeral-status',
      card: sampleVisualCard('before-archive'),
    }),
  );
  assert.equal(methods.workGraphGet({ graphId }).graph.cards?.length, 1);

  const revBeforeArchive = resourceRevisions.revision({
    family: 'planning',
    collection: 'work-graphs',
    itemId: graphId,
  });
  await asOperator(() => methods.workGraphArchive({ graphId, force: true }));

  const archived = methods.workGraphGet({ graphId }).graph;
  assert.equal(archived.graph.status, 'archived');
  assert.equal(archived.cards, undefined);
  assert.equal(methods.workGraphCardList({ graphId }).cards.length, 0);
  assert.ok(
    resourceRevisions.revision({
      family: 'planning',
      collection: 'work-graphs',
      itemId: graphId,
    }) > revBeforeArchive,
  );

  // Mutations on archived graph fail closed
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: 'post-archive',
        card: sampleVisualCard('nope'),
      }),
    ),
    /cannot mutate an archived work graph/,
  );
});

test('card edits preserve graph dispatch originator, enforce optimistic revision & claim locking, and reconcile queued replies', async () => {
  const graphId = await createTestGraph('ConcurrencyAndOwnership');
  assert.deepEqual(workGraph.workGraphRecordOriginator(graphId), operator);

  // Upsert & transition as a DIFFERENT principal must NOT overwrite graph dispatch originator
  const secondAdmin = <T>(op: () => Promise<T>) =>
    runWithSessionOriginator(
      { id: 'second-admin', subject: { type: 'person', displayName: 'Second' }, roles: [] },
      op,
    );
  const upserted = await secondAdmin(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'decision-1',
      card: sampleChoiceCard('Approve wave'),
    }),
  );
  assert.equal(upserted.card.revision, 1);
  assert.deepEqual(workGraph.workGraphRecordOriginator(graphId), operator);

  // Claim open card at revision 1 with a queued command
  const claimed = await secondAdmin(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'decision-1',
      expectedRevision: 1,
      expectedStatus: 'open',
      receiptStatus: 'open',
      pendingCommand: {
        commandId: 'cmd-100',
        summary: 'Ship now',
        sessionId: 'lead-s1',
        executionNodeId: 'macpro',
      },
    }),
  );
  assert.equal(claimed.card.pendingCommand?.commandId, 'cmd-100');
  assert.deepEqual(workGraph.workGraphRecordOriginator(graphId), operator);

  // Concurrent second client trying to claim with a different commandId fails closed
  await assert.rejects(
    secondAdmin(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'decision-1',
        expectedRevision: 1,
        expectedStatus: 'open',
        receiptStatus: 'open',
        pendingCommand: { commandId: 'cmd-200', summary: 'Hold' },
      }),
    ),
    /already has a pending reply/,
  );

  // Reconcile cancellation unlocks card back to open without pendingCommand
  const unlocked = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-s1',
    executionNodeId: 'macpro',
    commands: [
      {
        commandId: 'cmd-100',
        state: 'failed',
        submitted: false,
        accepted: false,
        outcome: 'cancelled',
      },
    ],
    events: [],
  });
  assert.equal(unlocked, 1);
  assert.equal(methods.workGraphCardList({ graphId }).cards[0]?.pendingCommand, undefined);
  assert.equal(methods.workGraphCardList({ graphId }).cards[0]?.receiptStatus, 'open');

  // Re-claim and reconcile submission promotes card to `past`
  await secondAdmin(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'decision-1',
      expectedRevision: 1,
      expectedStatus: 'open',
      receiptStatus: 'open',
      pendingCommand: {
        commandId: 'cmd-101',
        summary: 'Ship now',
        sessionId: 'lead-s1',
        executionNodeId: 'macpro',
      },
    }),
  );
  const promoted = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-s1',
    executionNodeId: 'macpro',
    commands: [{ commandId: 'cmd-101', state: 'done', submitted: true, accepted: true }],
    events: [{ type: 'command.submitted', commandId: 'cmd-101' }],
  });
  assert.equal(promoted, 1);
  const afterSubmit = methods.workGraphCardList({ graphId }).cards[0];
  assert.equal(afterSubmit?.receiptStatus, 'past');
  assert.equal(afterSubmit?.receiptSummary, 'Ship now');
  assert.equal(afterSubmit?.pendingCommand, undefined);

  // Lead updates card in place (revision 1 -> 2); stale client replying to revision 1 fails closed
  const v2 = await secondAdmin(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'decision-1',
      receiptStatus: 'open',
      card: sampleChoiceCard('Approve wave v2'),
    }),
  );
  assert.equal(v2.card.revision, 2);
  await assert.rejects(
    secondAdmin(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'decision-1',
        expectedRevision: 1,
        receiptStatus: 'past',
        receiptSummary: 'Stale reply',
      }),
    ),
    /revision 2 != 1/,
  );

  // Visual annotation claim (`keepOpenOnSubmit: true`) clears pendingCommand while keeping card open
  await secondAdmin(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'visual-1',
      card: sampleVisualCard('annotatable'),
    }),
  );
  await secondAdmin(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'visual-1',
      expectedRevision: 1,
      expectedStatus: 'open',
      receiptStatus: 'open',
      pendingCommand: {
        commandId: 'cmd-vis-1',
        summary: 'Add metric row',
        sessionId: 'lead-s1',
        executionNodeId: 'macpro',
        keepOpenOnSubmit: true,
      },
    }),
  );
  const visSubmitted = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-s1',
    executionNodeId: 'macpro',
    commands: [{ commandId: 'cmd-vis-1', state: 'done', submitted: true, accepted: true }],
    events: [{ type: 'command.submitted', commandId: 'cmd-vis-1' }],
  });
  assert.equal(visSubmitted, 1);
  const visAfter = methods.workGraphCardList({ graphId }).cards.find((c) => c.id === 'visual-1');
  assert.equal(visAfter?.receiptStatus, 'open');
  assert.equal(visAfter?.pendingCommand, undefined);

  // Abandoned claim absent from commands/events stays locked inside grace window, unlocks after grace
  const abandonedClaim = await secondAdmin(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'decision-1',
      expectedRevision: 2,
      expectedStatus: 'open',
      receiptStatus: 'open',
      pendingCommand: {
        commandId: 'cmd-abandoned',
        summary: 'Never reached node',
        sessionId: 'lead-s1',
        executionNodeId: 'macpro',
      },
    }),
  );
  const queuedMs = Date.parse(abandonedClaim.card.pendingCommand?.queuedAt ?? '');
  assert.ok(Number.isFinite(queuedMs));
  const beforeGrace = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-s1',
    executionNodeId: 'macpro',
    commands: [],
    events: [],
    nowMs: queuedMs + 1000,
  });
  assert.equal(beforeGrace, 0);
  const afterGrace = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-s1',
    executionNodeId: 'macpro',
    commands: [],
    events: [],
    nowMs: queuedMs + WORK_GRAPH_CARD_PENDING_GRACE_MS + 10,
  });
  assert.equal(afterGrace, 1);
  const unlockedDecision = methods
    .workGraphCardList({ graphId })
    .cards.find((c) => c.id === 'decision-1');
  assert.equal(unlockedDecision?.receiptStatus, 'open');
  assert.equal(unlockedDecision?.pendingCommand, undefined);
});

test('reconciler indexes pending sessions, coalesces overlapping native changes, and resumes after loadWorkGraphs restart', async () => {
  const graphId = await createTestGraph('ReconcilerIndexAndRestart');
  await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'restart-card',
      card: sampleChoiceCard('Restart wave'),
    }),
  );

  let notifyAny: ((nodeId: string, ownerId: string) => void) | undefined;
  let readCount = 0;
  let releaseFirstRead: (() => void) | undefined;
  const firstReadStarted = new Promise<void>((resolve) => {
    setPlanCardReconcilePortsForTests({
      graceMs: 60_000,
      subscribeAny: (listener) => {
        notifyAny = listener;
        return () => {
          notifyAny = undefined;
        };
      },
      readSession: async (_ownerId, _nodeId, _sessionId) => {
        readCount += 1;
        if (readCount === 1) {
          resolve();
          await new Promise<void>((done) => {
            releaseFirstRead = done;
          });
          return {
            commands: [
              { commandId: 'cmd-overlap', state: 'queued', submitted: false, accepted: false },
            ],
            events: [],
          };
        }
        return {
          commands: [{ commandId: 'cmd-overlap', state: 'done', submitted: true, accepted: true }],
          events: [{ type: 'command.submitted', commandId: 'cmd-overlap' }],
        };
      },
    });
  });

  try {
    await asOperator(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'restart-card',
        expectedRevision: 1,
        expectedStatus: 'open',
        receiptStatus: 'open',
        pendingCommand: {
          commandId: 'cmd-overlap',
          summary: 'Ship',
          sessionId: 'lead-overlap',
          executionNodeId: 'macpro',
        },
      }),
    );

    // Unrelated node event does not trigger any read (O(1) pendingByNode index)
    notifyAny?.('other-node', 'local-admin');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(readCount, 0);

    // Matching node event starts read #1; overlapping event mid-read coalesces into follow-up read #2
    notifyAny?.('macpro', 'local-admin');
    await firstReadStarted;
    notifyAny?.('macpro', 'local-admin');
    releaseFirstRead?.();

    for (let i = 0; i < 40 && readCount < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(readCount, 2);
    for (let i = 0; i < 40; i += 1) {
      const card = methods.workGraphCardList({ graphId }).cards[0];
      if (card?.receiptStatus === 'past') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(methods.workGraphCardList({ graphId }).cards[0]?.receiptStatus, 'past');

    // Persisted pending claim across gateway restart (`loadWorkGraphs`) resumes reconciliation automatically
    await asOperator(() =>
      methods.workGraphCardUpsert({
        graphId,
        cardId: 'boot-card',
        card: sampleChoiceCard('Boot reconcile'),
      }),
    );
    await asOperator(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'boot-card',
        expectedRevision: 1,
        expectedStatus: 'open',
        receiptStatus: 'open',
        pendingCommand: {
          commandId: 'cmd-boot',
          summary: 'Approve boot',
          sessionId: 'lead-boot',
          executionNodeId: 'macpro',
        },
      }),
    );

    let bootReads = 0;
    setPlanCardReconcilePortsForTests({
      graceMs: 60_000,
      subscribeAny: () => () => undefined,
      readSession: async (ownerId, nodeId, sessionId) => {
        bootReads += 1;
        assert.equal(ownerId, 'local-admin');
        assert.equal(nodeId, 'macpro');
        assert.equal(sessionId, 'lead-boot');
        return {
          commands: [{ commandId: 'cmd-boot', state: 'done', submitted: true, accepted: true }],
          events: [{ type: 'command.submitted', commandId: 'cmd-boot' }],
        };
      },
    });

    await workGraph.loadWorkGraphs();
    for (let i = 0; i < 40; i += 1) {
      const card = methods.workGraphCardList({ graphId }).cards.find((c) => c.id === 'boot-card');
      if (card?.receiptStatus === 'past') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(bootReads, 1);
    const bootAfter = methods
      .workGraphCardList({ graphId })
      .cards.find((c) => c.id === 'boot-card');
    assert.equal(bootAfter?.receiptStatus, 'past');
    assert.equal(bootAfter?.receiptSummary, 'Approve boot');
  } finally {
    setPlanCardReconcilePortsForTests(undefined);
  }
});

test('fences expired claims, preserves pendingCommand on refresh, rotates incarnation on recreate, scopes expectedPendingCommandId, and checks out-of-window receipts', async () => {
  const graphId = await createTestGraph('FencingAndIncarnation');
  const first = await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'guarded-card',
      card: sampleChoiceCard('Proposal A'),
    }),
  );
  assert.ok(first.card.incarnation);

  // Claim open card
  await asOperator(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'guarded-card',
      expectedRevision: 1,
      expectedIncarnation: first.card.incarnation,
      expectedStatus: 'open',
      receiptStatus: 'open',
      pendingCommand: {
        commandId: 'cmd-fence-1',
        summary: 'Ship now',
        sessionId: 'lead-fence',
        executionNodeId: 'macpro',
      },
    }),
  );

  // Active claim passes gateway send fence; mismatched commandId/revision fails with CONFLICT
  assert.doesNotThrow(() =>
    assertActivePlanCardClaim({
      claim: {
        graphId,
        cardId: 'guarded-card',
        expectedRevision: 1,
        expectedIncarnation: first.card.incarnation,
      },
      commandId: 'cmd-fence-1',
      sessionId: 'lead-fence',
      executionNodeId: 'macpro',
    }),
  );
  assert.throws(
    () =>
      assertActivePlanCardClaim({
        claim: { graphId, cardId: 'guarded-card', expectedRevision: 1 },
        commandId: 'cmd-wrong',
        sessionId: 'lead-fence',
        executionNodeId: 'macpro',
      }),
    /expired or was superseded/,
  );

  // In-place Lead refresh preserves pendingCommand (bound to claimedRevision=1) while bumping revision to 2
  const refreshed = await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'guarded-card',
      card: sampleChoiceCard('Proposal A (edited)'),
    }),
  );
  assert.equal(refreshed.card.revision, 2);
  assert.equal(refreshed.card.incarnation, first.card.incarnation);
  assert.equal(refreshed.card.pendingCommand?.commandId, 'cmd-fence-1');
  assert.equal(refreshed.card.pendingCommand?.claimedRevision, 1);

  // Late finalizer with WRONG expectedPendingCommandId fails closed
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'guarded-card',
        expectedRevision: 2,
        expectedPendingCommandId: 'cmd-other',
        receiptStatus: 'open',
        pendingCommand: null,
      }),
    ),
    /pending reply changed/,
  );

  // Incomplete coverage does NOT falsely reopen an out-of-window claim; lookupCommand settles it
  const queuedMs = Date.parse(refreshed.card.pendingCommand?.queuedAt ?? '');
  const incomplete = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-fence',
    executionNodeId: 'macpro',
    commands: [],
    events: [],
    hasCompleteCoverage: false,
    nowMs: queuedMs + WORK_GRAPH_CARD_PENDING_GRACE_MS + 60_000,
  });
  assert.equal(incomplete, 0);
  const lookedUp = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-fence',
    executionNodeId: 'macpro',
    commands: [],
    events: [],
    hasCompleteCoverage: false,
    lookupCommand: async (id) =>
      id === 'cmd-fence-1'
        ? {
            authoritative: true,
            receipt: { commandId: id, state: 'completed', submitted: true, accepted: true },
          }
        : { authoritative: true },
    nowMs: queuedMs + WORK_GRAPH_CARD_PENDING_GRACE_MS + 60_000,
  });
  assert.equal(lookedUp, 1);
  // Because cmd-fence-1 answered revision 1 while card is now revision 2, revision 2 stays `open`!
  const afterStaleRevSubmit = methods
    .workGraphCardList({ graphId })
    .cards.find((c) => c.id === 'guarded-card');
  assert.equal(afterStaleRevSubmit?.receiptStatus, 'open');
  assert.equal(afterStaleRevSubmit?.pendingCommand, undefined);

  // Already-settled claim finalizer is an idempotent no-op (never errors)
  const noop = await asOperator(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'guarded-card',
      expectedRevision: 2,
      expectedPendingCommandId: 'cmd-fence-1',
      receiptStatus: 'past',
      receiptSummary: 'Late',
      pendingCommand: null,
    }),
  );
  assert.equal(noop.card.receiptStatus, 'open');

  // Serialized admission fence (`withAdmittedPlanCardClaim`) blocks grace expiry while send is in flight
  const rev2Claim = await asOperator(() =>
    methods.workGraphCardTransition({
      graphId,
      cardId: 'guarded-card',
      expectedRevision: 2,
      expectedIncarnation: first.card.incarnation,
      expectedStatus: 'open',
      receiptStatus: 'open',
      pendingCommand: {
        commandId: 'cmd-admit-lock',
        summary: 'Ship rev 2',
        sessionId: 'lead-fence',
        executionNodeId: 'macpro',
      },
    }),
  );
  const admitQueuedMs = Date.parse(rev2Claim.card.pendingCommand?.queuedAt ?? '');
  await withAdmittedPlanCardClaim(
    {
      claim: {
        graphId,
        cardId: 'guarded-card',
        expectedRevision: 2,
        expectedIncarnation: first.card.incarnation,
      },
      commandId: 'cmd-admit-lock',
      sessionId: 'lead-fence',
      executionNodeId: 'macpro',
    },
    async () => {
      // Even past graceMs, reconciliation MUST NOT expire an actively-admitting claim
      const expiredWhileAdmitting = await reconcilePendingPlanCardCommands({
        sessionId: 'lead-fence',
        executionNodeId: 'macpro',
        commands: [],
        events: [],
        hasCompleteCoverage: true,
        nowMs: admitQueuedMs + WORK_GRAPH_CARD_PENDING_GRACE_MS + 60_000,
      });
      assert.equal(expiredWhileAdmitting, 0);
    },
  );
  // Once matching revision 2 reply submits, card transitions to `past`
  const settledRev2 = await reconcilePendingPlanCardCommands({
    sessionId: 'lead-fence',
    executionNodeId: 'macpro',
    commands: [
      { commandId: 'cmd-admit-lock', state: 'completed', submitted: true, accepted: true },
    ],
    events: [],
  });
  assert.equal(settledRev2, 1);
  assert.equal(
    methods.workGraphCardList({ graphId }).cards.find((c) => c.id === 'guarded-card')
      ?.receiptStatus,
    'past',
  );

  // Remove + recreate with same cardId mints a brand-new incarnation token (blocks stale rev-1 client)
  await asOperator(() => methods.workGraphCardRemove({ graphId, cardId: 'guarded-card' }));
  const recreated = await asOperator(() =>
    methods.workGraphCardUpsert({
      graphId,
      cardId: 'guarded-card',
      card: sampleChoiceCard('Proposal B'),
    }),
  );
  assert.equal(recreated.card.revision, 1);
  assert.notEqual(recreated.card.incarnation, first.card.incarnation);
  await assert.rejects(
    asOperator(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'guarded-card',
        expectedRevision: 1,
        expectedIncarnation: first.card.incarnation,
        receiptStatus: 'past',
        receiptSummary: 'Wrong proposal answer',
      }),
    ),
    /was replaced/,
  );

  // Deleting a graph with a pending claim cleans up its index so native wakeups trigger 0 reads
  let postDeleteReads = 0;
  let notifyAfterDelete: ((nodeId: string, ownerId: string) => void) | undefined;
  setPlanCardReconcilePortsForTests({
    graceMs: 60_000,
    subscribeAny: (listener) => {
      notifyAfterDelete = listener;
      return () => {
        notifyAfterDelete = undefined;
      };
    },
    readSession: async () => {
      postDeleteReads += 1;
      return { commands: [], events: [] };
    },
  });
  try {
    await asOperator(() =>
      methods.workGraphCardTransition({
        graphId,
        cardId: 'guarded-card',
        expectedRevision: 1,
        expectedIncarnation: recreated.card.incarnation,
        receiptStatus: 'open',
        pendingCommand: {
          commandId: 'cmd-delete-cleanup',
          summary: 'Ship',
          sessionId: 'lead-del',
          executionNodeId: 'macpro',
        },
      }),
    );
    await asOperator(() => methods.workGraphDelete({ graphId, force: true }));
    notifyAfterDelete?.('macpro', 'local-admin');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(postDeleteReads, 0);
  } finally {
    setPlanCardReconcilePortsForTests(undefined);
  }
});

test('routeNativeSession routes NATIVE_SESSION_COMMAND_STATUS to exact commandStatus lookup', async () => {
  const { NativeSessionClient } = await import('@farmslot/agent-runtime/native/client');
  const { NATIVE_SESSION_COMMAND_STATUS, routeNativeSession } =
    await import('@farmslot/agent-runtime/native/service');
  let called: unknown;
  const client = new NativeSessionClient(path.join(testDir, 'unused-native'));
  client.commandStatus = async (owner, id, commandId, wait = false) => {
    called = { owner, id, commandId, wait };
    return {
      session: {
        id,
        nativeSessionId: id,
        executionNodeId: 'local',
        ownerPrincipalId: owner,
        accountContextId: 'default',
        accountMode: 'native',
        executable: 'pi',
        version: '1.0.0',
        runner: 'pi',
        cwd: testDir,
        state: 'idle',
        generation: 'gen-1',
        hostPid: process.pid,
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        mode: 'default',
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
        },
      },
      receipt: {
        generation: 'gen-1',
        commandId,
        state: 'completed',
        submitted: true,
        accepted: true,
      },
    };
  };
  const observed = (await routeNativeSession(client, 'owner-1', NATIVE_SESSION_COMMAND_STATUS, {
    sessionId: 'sess-9',
    commandId: 'cmd-old-1',
  })) as { receipt?: { commandId: string; submitted: boolean } };
  assert.deepEqual(called, {
    owner: 'owner-1',
    id: 'sess-9',
    commandId: 'cmd-old-1',
    wait: false,
  });
  assert.equal(observed.receipt?.commandId, 'cmd-old-1');
  assert.equal(observed.receipt?.submitted, true);
});
