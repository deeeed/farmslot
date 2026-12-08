import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Methods, type Run } from '@farmslot/protocol';

import { VISUAL_REVIEW_MESSAGE_MAX_BYTES, VISUAL_REVIEW_PALETTE } from '../../lib/visual-review';

import {
  type EvidenceDeliveryRun,
  isRetrySafeWorkerRun,
  resolveEvidenceWorkerSendAvailability,
  resolveRetryableOperatorMessage,
  sendUniversalVisualFeedbackToWorker,
} from './evidence-annotator-delivery';
import {
  buildUniversalAnnotatorResult,
  initialUniversalAnnotatorState,
  universalAnnotatorOverallNote,
  universalAnnotatorReducer,
  universalAnnotatorSelectedAnnotation,
} from './universal-annotator-state';

const target = {
  uri: 'file:///tmp/screenshot.png',
  label: 'Settings screen',
  artifactPath: 'artifacts/settings.png',
  width: 390,
  height: 844,
  runId: 'run-99',
};

test('universal annotator reducer reuses visual-review geometry and palette rules', () => {
  let state = initialUniversalAnnotatorState();
  assert.equal(buildUniversalAnnotatorResult(target, state), null);

  // Add a point pin
  state = universalAnnotatorReducer(state, {
    type: 'add-annotation',
    input: { shape: 'point', x: 0.4, y: 0.2 },
  });
  assert.equal(state.draft.annotations.length, 1);
  const firstId = state.draft.annotations[0]!.id;
  assert.equal(state.selectedAnnotationId, firstId);
  assert.equal(state.draft.annotations[0]!.color, VISUAL_REVIEW_PALETTE[0]);

  // Accidental tiny area sliver is ignored via shared addVisualReviewAnnotation guard
  state = universalAnnotatorReducer(state, {
    type: 'add-annotation',
    input: { shape: 'area', x: 0.2, y: 0.2, width: 0.002, height: 0.1 },
  });
  assert.equal(state.draft.annotations.length, 1);

  // Valid area box is added and selected
  state = universalAnnotatorReducer(state, { type: 'set-mode', mode: 'area' });
  assert.equal(state.mode, 'area');
  state = universalAnnotatorReducer(state, {
    type: 'add-annotation',
    input: { shape: 'area', x: 0.1, y: 0.3, width: 0.5, height: 0.2 },
  });
  assert.equal(state.draft.annotations.length, 2);
  const secondId = state.draft.annotations[1]!.id;
  assert.equal(state.selectedAnnotationId, secondId);
  assert.equal(state.draft.annotations[1]!.color, VISUAL_REVIEW_PALETTE[1]);

  // Move clamps area inside [0, 1 - size]
  state = universalAnnotatorReducer(state, {
    type: 'move-annotation',
    annotationId: secondId,
    delta: { x: 0.8, y: 0.9 },
  });
  const movedArea = universalAnnotatorSelectedAnnotation(state);
  assert.ok(movedArea && movedArea.shape === 'area');
  assert.ok(Math.abs(movedArea.x - 0.5) < 1e-9);
  assert.ok(Math.abs(movedArea.y - 0.8) < 1e-9);

  // Comment & recolor
  state = universalAnnotatorReducer(state, {
    type: 'update-annotation',
    annotationId: firstId,
    patch: { body: 'Align header title', color: VISUAL_REVIEW_PALETTE[3] },
  });
  state = universalAnnotatorReducer(state, {
    type: 'update-annotation',
    annotationId: secondId,
    patch: { body: 'Tighten card spacing' },
  });
  state = universalAnnotatorReducer(state, {
    type: 'set-overall-note',
    body: 'Match dark surface elevation.',
  });
  assert.equal(universalAnnotatorOverallNote(state), 'Match dark surface elevation.');

  const result = buildUniversalAnnotatorResult(target, state);
  assert.ok(result);
  assert.ok(result.markdown.includes('### Visual feedback: `Settings screen`'));
  assert.ok(result.markdown.includes('1. **Point** `(x=0.40, y=0.20)` — Align header title'));
  assert.ok(
    result.markdown.includes(
      '2. **Area** `(x=0.50, y=0.80, w=0.50, h=0.20)` — Tighten card spacing',
    ),
  );
  assert.equal(result.workerMessage.includes('\n'), false);

  // Removing selected annotation clears selection
  state = universalAnnotatorReducer(state, { type: 'remove-annotation', annotationId: secondId });
  assert.equal(state.selectedAnnotationId, null);
  assert.equal(state.draft.annotations.length, 1);

  // Reset restores initial state
  state = universalAnnotatorReducer(state, { type: 'reset' });
  assert.equal(state.draft.annotations.length, 0);
  assert.equal(universalAnnotatorOverallNote(state), '');
  assert.equal(state.mode, 'point');
  assert.equal(state.activeColor, null);

  // Explicit color selection applies to newly added annotations and recolors selected pin
  state = universalAnnotatorReducer(state, { type: 'set-color', color: VISUAL_REVIEW_PALETTE[4] });
  assert.equal(state.activeColor, VISUAL_REVIEW_PALETTE[4]);
  state = universalAnnotatorReducer(state, {
    type: 'add-annotation',
    input: { shape: 'point', x: 0.5, y: 0.5 },
  });
  assert.equal(state.draft.annotations[0]!.color, VISUAL_REVIEW_PALETTE[4]);
  state = universalAnnotatorReducer(state, { type: 'set-color', color: VISUAL_REVIEW_PALETTE[2] });
  assert.equal(state.draft.annotations[0]!.color, VISUAL_REVIEW_PALETTE[2]);
});

test('evidence worker send availability handles offline, detached, terminal, and ready runs', () => {
  const activeRun: Pick<Run, 'id' | 'slotId' | 'status'> = {
    id: 'run-1',
    slotId: 'slot-1',
    status: 'monitoring',
  };
  const doneRun: Pick<Run, 'id' | 'slotId' | 'status'> = {
    id: 'run-2',
    slotId: 'slot-1',
    status: 'done',
  };
  const detachedRun: Pick<Run, 'id' | 'slotId' | 'status'> = {
    id: 'run-3',
    slotId: null,
    status: 'monitoring',
  };

  assert.equal(
    resolveEvidenceWorkerSendAvailability({ connected: false, commandsReady: true, run: activeRun })
      .canSend,
    false,
  );
  assert.match(
    resolveEvidenceWorkerSendAvailability({ connected: true, commandsReady: true, run: doneRun })
      .disabledReason ?? '',
    /done/u,
  );
  assert.match(
    resolveEvidenceWorkerSendAvailability({
      connected: true,
      commandsReady: true,
      run: detachedRun,
    }).disabledReason ?? '',
    /not attached to a slot/u,
  );
  assert.equal(
    resolveEvidenceWorkerSendAvailability({ connected: true, commandsReady: false, run: activeRun })
      .canSend,
    false,
  );
  assert.deepEqual(
    resolveEvidenceWorkerSendAvailability({ connected: true, commandsReady: true, run: activeRun }),
    { canSend: true, disabledReason: null },
  );

  const nativeWithoutRegistration: EvidenceDeliveryRun = {
    id: 'run-native',
    slotId: 'slot-1',
    status: 'monitoring',
    flowType: 'dev',
    agentContexts: [
      {
        id: 'ctx-1',
        role: 'dev',
        label: 'Dev',
        status: 'working',
        slotId: 'slot-1',
        runId: 'run-native',
        nativeSession: {
          sessionId: 'sess-1',
          executionNodeId: 'local',
          ownerPrincipalId: 'owner-1',
          leaseId: 'lease-1',
          commandId: 'cmd-1',
        },
      },
    ],
  };
  const nativeBlocked = resolveEvidenceWorkerSendAvailability({
    connected: true,
    commandsReady: true,
    run: nativeWithoutRegistration,
  });
  assert.equal(nativeBlocked.canSend, false);
  assert.match(nativeBlocked.disabledReason ?? '', /Farmslot Chat worker/u);
  assert.equal(isRetrySafeWorkerRun(nativeWithoutRegistration), false);

  const closedNativeWithoutRegistration: EvidenceDeliveryRun = {
    ...nativeWithoutRegistration,
    agentContexts: [
      {
        ...nativeWithoutRegistration.agentContexts![0]!,
        nativeSession: {
          ...nativeWithoutRegistration.agentContexts![0]!.nativeSession!,
          closedAt: '2026-12-03T01:00:00.000Z',
        },
      },
    ],
  };
  assert.equal(
    resolveEvidenceWorkerSendAvailability({
      connected: true,
      commandsReady: true,
      run: closedNativeWithoutRegistration,
    }).canSend,
    false,
  );

  const nativeWithRegistration: EvidenceDeliveryRun = {
    ...nativeWithoutRegistration,
    acceptanceRegistration: {
      schemaVersion: 1,
      runId: 'run-native',
      revision: 1,
      intake: {
        provider: 'github',
        repository: 'deeeed/farmslot',
        prNumber: 1,
        headSha: 'abc1234',
        capturedAt: '2026-12-03T00:00:00.000Z',
      },
      original: [],
      derived: [],
      units: [],
    },
  };
  assert.equal(isRetrySafeWorkerRun(nativeWithRegistration), true);
  assert.deepEqual(
    resolveEvidenceWorkerSendAvailability({
      connected: true,
      commandsReady: true,
      run: nativeWithRegistration,
    }),
    { canSend: true, disabledReason: null },
  );
});

test('resolveRetryableOperatorMessage reuses operatorMessageId on retry and rotates on edits', () => {
  const first = resolveRetryableOperatorMessage(null, {
    runId: 'run-1',
    slotId: 'slot-1',
    text: 'Operator visual feedback: #1 Point (x=0.50, y=0.50): Fix alignment.',
  });
  const retry = resolveRetryableOperatorMessage(first, {
    runId: 'run-1',
    slotId: 'slot-1',
    text: 'Operator visual feedback: #1 Point (x=0.50, y=0.50): Fix alignment.',
  });
  assert.equal(retry, first);
  assert.equal(retry.input.operatorMessageId, first.input.operatorMessageId);

  const edited = resolveRetryableOperatorMessage(first, {
    runId: 'run-1',
    slotId: 'slot-1',
    text: 'Operator visual feedback: #1 Point (x=0.50, y=0.50): Updated comment.',
  });
  assert.notEqual(edited.input.operatorMessageId, first.input.operatorMessageId);
});

test('sendUniversalVisualFeedbackToWorker dispatches terminal.send and enforces safety guards', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client = {
    request: async <T>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params: params ?? {} });
      return undefined as T;
    },
  };
  const activeRun: Pick<Run, 'id' | 'slotId' | 'status'> = {
    id: 'run-1',
    slotId: 'slot-1',
    status: 'monitoring',
  };

  await sendUniversalVisualFeedbackToWorker({
    client,
    run: activeRun,
    workerMessage: 'Operator visual feedback for shot.png: #1 Point (x=0.20, y=0.30): Fix padding.',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, Methods.TERMINAL_SEND);
  assert.equal(calls[0]!.params.slotId, 'slot-1');
  assert.equal(calls[0]!.params.runId, 'run-1');
  assert.equal(calls[0]!.params.enter, true);
  assert.equal(
    calls[0]!.params.text,
    'Operator visual feedback for shot.png: #1 Point (x=0.20, y=0.30): Fix padding.',
  );

  // Empty message rejected
  await assert.rejects(
    () =>
      sendUniversalVisualFeedbackToWorker({
        client,
        run: activeRun,
        workerMessage: '   ',
      }),
    /Add a comment or overall note/u,
  );

  // Oversized message rejected
  await assert.rejects(
    () =>
      sendUniversalVisualFeedbackToWorker({
        client,
        run: activeRun,
        workerMessage: 'x'.repeat(VISUAL_REVIEW_MESSAGE_MAX_BYTES + 1),
      }),
    /limited to/u,
  );

  // Terminal run rejected
  await assert.rejects(
    () =>
      sendUniversalVisualFeedbackToWorker({
        client,
        run: { id: 'run-2', slotId: 'slot-1', status: 'done' },
        workerMessage: 'Valid feedback',
      }),
    /no longer takes input/u,
  );

  // assertCurrent guard runs before RPC
  await assert.rejects(
    () =>
      sendUniversalVisualFeedbackToWorker({
        client,
        run: activeRun,
        workerMessage: 'Valid feedback',
        assertCurrent: () => {
          throw new Error('Stale workspace');
        },
      }),
    /Stale workspace/u,
  );
  assert.equal(calls.length, 1);
});
