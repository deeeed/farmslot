import assert from 'node:assert/strict';
import test from 'node:test';

import * as protocol from '@farmslot/protocol';
import { canActOn, resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';
import * as reviewDispatch from '@farmslot/review-dispatch';

import { mountHook } from '../../hooks/hook-harness.fixtures';
import * as connectionAuthority from '../../lib/connection-authority';
import * as decisionResolve from '../../lib/decision-resolve';
import { testFeedback } from '../../lib/feedback.fixtures';
import * as adoption from '../../lib/gate-review-adoption';
import { readErrorMessage } from '../../lib/resource-read-status';
import {
  HELD_EVIDENCE_MANIFEST,
  HELD_PACKAGE_HASH,
  heldGateRun,
  newerSlimRow,
} from '../run-detail/held-detail.fixtures';
import { heldDetailWithNewerRow } from '../run-detail/run-detail-reads';

import type { GateReviewScreenState, useGateReviewController } from './use-gate-review-controller';

type Run = protocol.Run;
type RunDecision = protocol.RunDecision;
type RunListRow = protocol.RunListRow;
type Controller = ReturnType<typeof useGateReviewController>;
type ReadyViewModel = Extract<GateReviewScreenState, { status: 'ready' }>['viewModel'];
interface Request {
  method: string;
  params: Record<string, unknown>;
}

const { acceptanceCriterionId, APPROVE_PUBLISH_ACTION, HUMAN_GATE_DECISION_TYPE, Methods } =
  protocol;
const params = { runId: 'run-1', decisionId: 'gate-1' };
const confirmId = acceptanceCriterionId(0);
const skipId = acceptanceCriterionId(1);
const settle = async () => {
  for (let index = 0; index < 20; index++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

function gateDecision(packageHash: string): RunDecision {
  return {
    id: params.decisionId,
    type: HUMAN_GATE_DECISION_TYPE,
    title: 'Publish',
    description: 'Prepared package',
    createdAt: '2026-10-28T00:00:00.000Z',
    actions: [{ id: APPROVE_PUBLISH_ACTION, label: 'Approve', style: 'primary' }],
    payload: {
      kind: 'ready',
      acceptanceCriteria: ['Shows the banner', 'Works on a cold start'],
      prPackage: { id: 'package', packageHash, headSha: 'head-1' },
    },
  } as unknown as RunDecision;
}

/** One gate on screen, read from the shared cache, with the real controller and draft hooks. */
function gateWorld({
  online = true,
  runBound = true,
  detailStored = true,
  nullRun = false,
  heldRun,
  row = null,
}: {
  online?: boolean;
  runBound?: boolean;
  detailStored?: boolean;
  nullRun?: boolean;
  /** A complete held run.get; the default is a minimal run with one publish gate. */
  heldRun?: Run;
  /** The run.list row useRunDetailRun hands over beside the detail. */
  row?: RunListRow | null;
} = {}) {
  const run =
    heldRun ?? ({ id: params.runId, slotId: 's1', decisions: [gateDecision('pkg-1')] } as Run);
  // useRunDetailRun's detail: a held run.get under a newer row carries the row's own fields.
  const detail = heldRun && row ? heldDetailWithNewerRow(heldRun, row) : run;
  const sent: Request[] = [];
  const feedback = testFeedback();
  let haptics = 0;
  let held: { resolve(value: unknown): void; reject(error: Error): void } | undefined;
  const client = {
    connectionGeneration: 1,
    connectionState: online ? 'connected' : 'disconnected',
    workspaceAccess: 'farm',
    authenticatedPrincipal: { id: 'operator', subjectKind: 'person' },
    hold: false,
    request(method: string, requestParams: Record<string, unknown>) {
      sent.push({ method, params: requestParams });
      if (method === Methods.RUN_ADOPT_PUBLISHED_PR) return world.adoptReply();
      if (method === Methods.RUN_OVERRIDE_CLAIM) {
        const next = gateDecision('pkg-2');
        return Promise.resolve({
          run: { ...run, decisions: [next] },
          receipt: { claimId: requestParams.claimId, reason: requestParams.reason },
        });
      }
      if (!client.hold) return Promise.resolve({ ok: true });
      return new Promise((resolve, reject) => {
        held = { resolve, reject };
      });
    },
  };
  const state = {
    client,
    status: online ? 'connected' : 'disconnected',
    activeProfileId: 'profile-a',
    authorityEpoch: 0,
    gatewayUrl: 'ws://gate.invalid',
    activeProfileHttpAuthHeaders: {},
  };
  const store = Object.assign((select: (value: typeof state) => unknown) => select(state), {
    getState: () => state,
  });
  // Device-local draft storage, as AsyncStorage holds it; no gateway read is involved.
  const saved = new Map<string, string>();
  const drafts = new reviewDispatch.CriterionDraftModel({
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => {
      saved.set(key, value);
    },
  });
  const world = {
    run,
    client,
    sent,
    feedback,
    get toasts() {
      return feedback.toasts.getSnapshot();
    },
    drafts,
    decisionsCurrent: online,
    /** False while run.get alone waits for its reread. */
    runCurrent: true,
    /** True once a reread brought another run than the one on screen. */
    runChanged: false,
    /** Replaces the status of both held reads, as a live reread or a failed one does. */
    reads: null as Omit<ResourceQueryState<unknown>, 'data' | 'observedAt'> | null,
    reread: async (): Promise<void> => {},
    adoptReply: async (): Promise<unknown> => ({
      target: { repository: 'acme/app', prNumber: 12 },
      continuation: 'resumed',
      refusals: [],
    }),
    get haptics() {
      return haptics;
    },
    get held() {
      return held;
    },
  };
  const evidenceModel = { claimOverrideCandidate: () => ({ recipeRunId: 'recipe-1' }) };
  const gate = {
    acceptance: { evidenceModel, loading: false, recipeRunId: 'recipe-1', commandsReady: online },
    reviews: [],
    guard: {},
    actions: [{ id: APPROVE_PUBLISH_ACTION, label: 'Approve', disabledReason: null }],
  };
  const draftsHook = mountHook<[unknown]>(
    new URL('../../hooks/useGateCriterionDrafts.ts', import.meta.url),
    'useGateCriterionDrafts',
    {
      '../lib/feedback': feedback.module,
      '@farmslot/protocol': protocol,
      '@farmslot/review-dispatch': reviewDispatch,
      '../store/connection': { useConnectionStore: store },
      './useCriterionDrafts': {
        useCriterionDrafts: (scope: string, snapshot: string) => {
          drafts.setScope(scope, snapshot);
          return drafts;
        },
      },
    },
  );
  const runCollections = {
    assertNativeDecisionReady: () => {
      if (!world.decisionsCurrent) throw new Error('Wait for current decisions before acting.');
    },
    assertNativeRunReady: () => {
      if (!world.runCurrent) throw new Error('Wait for the current run before acting.');
      if (world.runChanged) throw new Error('The run changed. Review it again before acting.');
    },
  };
  const decisionsRead = () => ({
    status: world.decisionsCurrent ? 'ready' : 'stale',
    data: { decisions: [] },
    observedAt: 1,
    ...world.reads,
  });
  // The real freshness helper over a cache whose reread `world.reread` settles.
  const freshness = <Name extends 'onCurrentGate' | 'requireCurrentGate'>(name: Name) =>
    mountHook<unknown[]>(
      new URL('../../lib/decision-resolve-freshness.ts', import.meta.url),
      name,
      {
        '@farmslot/protocol/client-cache': { canActOn, resourceQuery },
        '../store/connection': { useConnectionStore: store },
        './gateway-run-sync': { nativeDecisionsQuery: {} },
        './resource-cache': {
          getResourceCache: () => ({
            read: ({ method }: { method?: string }) =>
              method === 'run.get'
                ? { ...decisionsRead(), status: world.runCurrent ? 'ready' : 'stale' }
                : decisionsRead(),
            retry: () => world.reread(),
          }),
        },
        './run-collections': runCollections,
      },
    );
  const currentDecisions = {
    onCurrentGate: (runId: unknown, submit: unknown) =>
      freshness('onCurrentGate').render(runId, submit),
    requireCurrentGate: (run: unknown, decisionId: unknown) =>
      freshness('requireCurrentGate').render(run, decisionId),
  };
  const adoptHook = mountHook<[unknown]>(
    new URL('./use-adopt-published-pr.ts', import.meta.url),
    'useAdoptPublishedPr',
    {
      '@farmslot/protocol': protocol,
      '../../lib/connection-authority': connectionAuthority,
      '../../lib/decision-resolve-freshness': currentDecisions,
      '../../lib/feedback': feedback.module,
      '../../lib/gate-review-adoption': adoption,
      '../../store/connection': { useConnectionStore: store },
    },
  );
  const controller = mountHook<[typeof params]>(
    new URL('./use-gate-review-controller.ts', import.meta.url),
    'useGateReviewController',
    {
      'expo-haptics': {
        notificationAsync: async () => {
          haptics++;
        },
        NotificationFeedbackType: { Success: 'success' },
      },
      'expo-router': { useRouter: () => ({ push() {}, back() {} }) },
      '../../lib/feedback': feedback.module,
      '@farmslot/protocol': protocol,
      '@farmslot/protocol/client-cache': { canActOn, resourceQuery },
      './use-adopt-published-pr': {
        useAdoptPublishedPr: (input: unknown) => adoptHook.render(input),
      },
      '@farmslot/review-dispatch': {
        ...reviewDispatch,
        gateReviewLineageOptions: () => undefined,
        reviewLineagesForRun: () => [],
        reviewRequestContextForRun: () => undefined,
      },
      '../../hooks/useConnectedTransport': { useConnectedTransport: () => (online ? 1 : null) },
      '../../hooks/useGateCriterionDrafts': {
        useGateCriterionDrafts: (input: unknown) => draftsHook.render(input),
      },
      '../../hooks/useHumanGateGuard': {
        useHumanGateGuard: (_client: unknown, current: unknown, decision: unknown) =>
          current && decision ? gate : null,
      },
      '../../hooks/useResourceQuery': {
        useResourceQuery: () => ({
          status: online ? 'ready' : 'stale',
          data: { run },
          observedAt: 1,
        }),
      },
      '../run-detail/use-run-detail-run': {
        useRunDetailRun: () => ({
          runQuery: resourceQuery('run.get', { runId: params.runId }),
          runObservation: {
            status: nullRun ? 'loading' : online && detailStored ? 'ready' : 'stale',
            ...(detailStored && !nullRun ? { data: { run } } : {}),
            observedAt: 1,
            ...world.reads,
          },
          row,
          run: nullRun ? null : detail,
        }),
      },
      '../../lib/acceptance-evidence': { acceptanceEvidenceHref: () => '/' },
      '../../lib/artifact-url': { groupVisualArtifactPairs: () => ({ pairs: [] }) },
      '../../lib/claim-overrides': {
        requestClaimUntestableOverride: async () => assert.fail('Skips go through drafts'),
      },
      '../../lib/connection-authority': connectionAuthority,
      '../../lib/decision-resolve-freshness': currentDecisions,
      '../../lib/decision-resolve': decisionResolve,
      '../../lib/evidence-media-items': {
        evidenceMediaItems: () => [],
        recordedEvidenceArtifactUrl: () => '',
        selectedEvidenceMediaItem: () => ({}),
      },
      '../../lib/gate-review': { gateReviewSummary: () => ({}), HUMAN_GATE_DECISION_TYPE },
      '../../lib/resource-cache': { getResourceCache: () => undefined },
      '../../lib/review-budget': { requestAnotherReviewRound: async () => undefined },
      '../../lib/run-collections': runCollections,
      '../../store/connection': { useConnectionStore: store },
      '../../store/held-connection': { heldConnectionCurrent: () => true },
      '../../lib/resource-read-status': { readErrorMessage },
      '../../store/decisions': {
        useDecisionStore: (select: (value: { observation: unknown }) => unknown) =>
          select({ observation: decisionsRead() }),
      },
      '../decision-workspace/components/decision-workspace-panels': {
        decisionDetailFromRun: (current: Run, decision: RunDecision) => ({
          id: decision.id,
          type: decision.type,
          payload: decision.payload,
          ...(runBound ? { runMeta: { runId: current.id } } : {}),
        }),
      },
    },
  );
  const render = () => controller.render(params) as Controller;
  const viewModel = (): ReadyViewModel => {
    const current = render().state;
    assert.equal(current.status, 'ready');
    return (current as Extract<GateReviewScreenState, { status: 'ready' }>).viewModel;
  };
  /** Press the approve action, then Send on its confirmation. */
  const approve = () => {
    const action = viewModel().actions.find(({ id }) => id === APPROVE_PUBLISH_ACTION)!;
    render().actions.resolve(action);
    assert.equal(
      world.feedback.confirms.getSnapshot()?.title,
      'Confirm action',
      'the approval asks for confirmation',
    );
    return () => world.feedback.press('Send');
  };
  return { world, render, viewModel, approve, cleanup: () => controller.cleanup() };
}

// Pins the Send path's draft branch: `isPublishApprovalAction(...) && drafts ? draftState.submit`.
test('approving with confirm and skip drafts on a cached gate sends the skips, then the resolve', async () => {
  const { world, viewModel, approve, cleanup } = gateWorld();
  try {
    viewModel();
    await settle();
    viewModel().draftActions.choose(confirmId, 'confirm');
    viewModel().draftActions.choose(skipId, 'skip');
    assert.equal(world.drafts.entries.length, 2);
    await world.drafts.settled();

    const send = approve();
    send();
    await settle();
    assert.deepEqual(
      world.sent.map(({ method }) => method),
      [Methods.RUN_OVERRIDE_CLAIM, Methods.RUN_RESOLVE_DECISION],
    );
    assert.equal(world.sent[0].params.claimId, skipId);
    assert.equal(world.sent[0].params.recipeRunId, 'recipe-1');
    assert.equal(world.sent[1].params.decisionId, params.decisionId);
    assert.equal(world.sent[1].params.actionId, APPROVE_PUBLISH_ACTION);
    assert.equal(
      (world.sent[1].params.selectionData as { packageHash?: string }).packageHash,
      'pkg-2',
      'the approval binds to the package the skip returned',
    );
    assert.equal(world.drafts.entries.length, 0, 'an accepted approval clears its drafts');
    assert.equal(world.haptics, 1);
    assert.deepEqual(world.toasts, []);
    assert.equal(world.feedback.confirms.getSnapshot(), null, 'the confirmation has closed');
  } finally {
    cleanup();
  }
});

// Pins the Send-time `assertNativeDecisionReady` / `assertNativeRunReady` re-check.
test('Send refuses a decision that is no longer current', async () => {
  const { world, approve, cleanup } = gateWorld();
  try {
    const send = approve();
    world.decisionsCurrent = false;
    send();
    await settle();
    assert.deepEqual(world.sent, []);
    assert.equal(world.toasts[0]?.title, 'Decision is not current');
    assert.equal(world.haptics, 0);
  } finally {
    cleanup();
  }
});

// Pins `currentConnection()` on the reply: haptics in `then`, the toast in `catch`.
test('an owner switch mid-request suppresses the reply toast and haptics', async () => {
  const { world, approve, cleanup } = gateWorld();
  world.client.hold = true;
  try {
    approve()();
    await settle();
    assert.equal(world.sent.length, 1);
    world.client.authenticatedPrincipal = { id: 'another-operator', subjectKind: 'person' };
    world.held!.resolve({ ok: true });
    await settle();
    assert.equal(world.haptics, 0, 'no success haptics for another owner');

    world.client.authenticatedPrincipal = { id: 'operator', subjectKind: 'person' };
    approve()();
    await settle();
    assert.equal(world.sent.length, 2);
    world.client.authenticatedPrincipal = { id: 'another-operator', subjectKind: 'person' };
    world.held!.reject(new Error('Gate already resolved'));
    await settle();
    assert.deepEqual(
      world.toasts.map(({ title }) => title),
      [],
      'no failure toast for another owner',
    );
  } finally {
    cleanup();
  }
});

// Pins `actionsCurrent` disabling actions while the drafts stay usable on held data.
test('gate review renders its stored list row before run.get is stored, with writes disabled', () => {
  const { world, viewModel, cleanup } = gateWorld({ online: false, detailStored: false });
  try {
    const view = viewModel();
    assert.equal(view.run.id, params.runId);
    assert.equal(view.observation.data, undefined);
    assert.equal(view.commandsReady, false);
    assert.deepEqual(world.sent, []);
  } finally {
    cleanup();
  }
});

test('choosing and undoing a draft work offline while approve stays disabled', async () => {
  const { world, viewModel, render, cleanup } = gateWorld({ online: false });
  try {
    viewModel();
    await settle();
    const offline = viewModel();
    assert.equal(offline.commandsReady, false);
    const approveAction = offline.actions.find(({ id }) => id === APPROVE_PUBLISH_ACTION)!;
    assert.equal(approveAction.disabledReason, 'Wait for current decisions before acting.');

    offline.draftActions.choose(confirmId, 'confirm');
    assert.equal(world.drafts.entries.length, 1, 'a draft is chosen on held data');
    offline.draftActions.model.undo(confirmId);
    assert.equal(world.drafts.entries.length, 0, 'and undone');

    render().actions.resolve(approveAction);
    await settle();
    assert.deepEqual(world.sent, []);
    assert.equal(world.toasts[0]?.title, 'Decision is not current');
  } finally {
    cleanup();
  }
});

// Pins the gate's literal transport: only run.resolveDecision is sent, any other confirmed method is refused.
test('a gate Send refuses any confirmed transport other than run.resolveDecision', async () => {
  const { world, approve, cleanup } = gateWorld({ runBound: false });
  try {
    approve()();
    await settle();
    assert.deepEqual(world.sent, [], 'decision.resolve is not sent from the gate');
    assert.equal(world.toasts[0]?.title, 'Failed to resolve');
    assert.match(world.toasts[0]?.message ?? '', /does not send decision\.resolve/);
    assert.equal(world.haptics, 0);
  } finally {
    cleanup();
  }
});

// With no run.get yet, the screen loads even when the run's list row is held.
test('no run detail yet gives the loading state even with a list row', () => {
  const { render, cleanup } = gateWorld({ nullRun: true, row: newerSlimRow(heldGateRun()) });
  try {
    assert.equal(render().state.status, 'loading');
  } finally {
    cleanup();
  }
});

// A run write lands in run.list before run.get's reread: the row's status shows, the package
// and its evidence stay the held detail's, and Refresh package still has a package to refresh.
test('a newer slim row over a held gate keeps its package, evidence and refresh action', async () => {
  const held = heldGateRun();
  const { world, render, viewModel, cleanup } = gateWorld({
    heldRun: held,
    row: newerSlimRow(held),
  });
  try {
    const vm = viewModel();
    assert.equal(vm.run.status, 'needs-decision');
    assert.deepEqual(vm.artifacts, HELD_EVIDENCE_MANIFEST);
    const payload = vm.decision.payload;
    assert.equal(
      payload?.kind === 'ready' ? payload.prPackage?.packageHash : null,
      HELD_PACKAGE_HASH,
    );
    await render().actions.refreshPackage();
    assert.deepEqual(
      world.sent.map(({ method, params: sentParams }) => [method, sentParams.decisionId]),
      [[Methods.RUN_REFRESH_PUBLISH_PACKAGE, params.decisionId]],
    );
  } finally {
    cleanup();
  }
});

// A live fleet update marks both reads stale for one reread; the dock must not flash on it.
test('a live stale reread keeps the dock ready, a saved or failed one does not', () => {
  const { world, viewModel, cleanup } = gateWorld();
  const approveReason = () =>
    viewModel().actions.find(({ id }) => id === APPROVE_PUBLISH_ACTION)!.disabledReason;
  try {
    assert.equal(viewModel().commandsReady, true);
    world.reads = { status: 'stale' };
    assert.equal(viewModel().commandsReady, true);
    assert.equal(approveReason(), null);

    world.reads = { status: 'stale', error: { code: 'READ_FAILED', message: 'read failed' } };
    assert.equal(viewModel().commandsReady, false);
    assert.equal(approveReason(), 'Wait for current decisions before acting.');

    world.reads = { status: 'error', error: { code: 'READ_FAILED', message: 'read failed' } };
    assert.equal(viewModel().commandsReady, false);

    world.reads = null;
    assert.equal(viewModel().commandsReady, true);
  } finally {
    cleanup();
  }
});

const ADOPTION = {
  prUrl: ' https://github.com/acme/app/pull/12 ',
  headSha: 'a'.repeat(40),
  reason: ' Reviewed and merged by hand ',
};

// Buttons stay enabled through a live reread, so pressing one then must wait for it, not fail.
test('approving and adopting during a live reread wait for current decisions, then send', async () => {
  const { world, viewModel, render, cleanup } = gateWorld();
  let rereads = 0;
  world.reread = async () => {
    rereads++;
    world.decisionsCurrent = true;
  };
  try {
    world.decisionsCurrent = false;
    const action = viewModel().actions.find(({ id }) => id === APPROVE_PUBLISH_ACTION)!;
    assert.equal(action.disabledReason, null);
    render().actions.resolve(action);
    await settle();
    render();
    world.decisionsCurrent = false;
    world.feedback.press('Send');
    await settle();
    assert.equal(rereads, 2, 'both the press and Send waited');

    world.decisionsCurrent = false;
    assert.equal(await render().actions.adoptPublishedPr(ADOPTION), null);
    assert.deepEqual(
      world.sent.map(({ method }) => method),
      [Methods.RUN_RESOLVE_DECISION, Methods.RUN_ADOPT_PUBLISHED_PR],
    );
    assert.equal(rereads, 3);
  } finally {
    cleanup();
  }
});

// Decisions can be current while run.get still waits: no gate action may send on the older run.
test('gate actions wait for the run too, and refuse one that changed under them', async () => {
  const { world, render, cleanup } = gateWorld({ heldRun: heldGateRun() });
  const press = {
    adopt: () => render().actions.adoptPublishedPr(ADOPTION),
    refresh: () => render().actions.refreshPackage(),
  };
  try {
    for (const [name, send] of Object.entries(press)) {
      let rereads = 0;
      world.sent.length = 0;
      world.runChanged = false;
      world.reread = async () => {
        rereads++;
        world.runCurrent = true;
      };
      world.runCurrent = false;
      await send();
      assert.equal(rereads, 1, `${name} waited for the run`);
      assert.equal(world.sent.length, 1, name);

      world.reread = async () => {
        world.runCurrent = true;
        world.runChanged = true;
      };
      world.runCurrent = false;
      await send();
      assert.equal(world.sent.length, 1, `${name} sent nothing for the changed run`);
    }
  } finally {
    cleanup();
  }
});

test('adopting a published PR sends the attested request and reports how the run continues', async () => {
  const { world, render, cleanup } = gateWorld();
  try {
    assert.equal(await render().actions.adoptPublishedPr(ADOPTION), null);
    assert.deepEqual(world.sent, [
      {
        method: Methods.RUN_ADOPT_PUBLISHED_PR,
        params: {
          runId: params.runId,
          prRef: 'https://github.com/acme/app/pull/12',
          headSha: 'a'.repeat(40),
          reason: 'Reviewed and merged by hand',
          attestReviewedPublication: true,
        },
      },
    ]);
    assert.equal(world.toasts[0]?.title, 'Adopted PR #12');
    assert.equal(world.toasts[0]?.tone, 'success');
    assert.equal((render().state as { viewModel: ReadyViewModel }).viewModel.sendingActionId, null);
  } finally {
    cleanup();
  }
});

test('a refused adoption returns the gateway error to the form and frees the dock', async () => {
  const { world, render, viewModel, cleanup } = gateWorld();
  try {
    world.adoptReply = async () => {
      throw new Error('The attested head is not in this PR history');
    };
    const pending = render().actions.adoptPublishedPr(ADOPTION);
    assert.equal(viewModel().sendingActionId, adoption.ADOPT_PUBLISHED_PR_ACTION);
    assert.equal(await pending, 'The attested head is not in this PR history');
    assert.equal(viewModel().sendingActionId, null);
    assert.deepEqual(world.toasts, []);
  } finally {
    cleanup();
  }
});

test('adoption re-checks freshness and the form before it sends anything', async () => {
  const { world, render, cleanup } = gateWorld();
  try {
    assert.match(
      (await render().actions.adoptPublishedPr({ ...ADOPTION, headSha: 'abc' })) ?? '',
      /40-character/,
    );
    world.decisionsCurrent = false;
    assert.equal(
      await render().actions.adoptPublishedPr(ADOPTION),
      'Wait for current decisions before acting.',
    );
    assert.deepEqual(world.sent, []);
  } finally {
    cleanup();
  }
});
