import assert from 'node:assert/strict';
import test, { after, mock, type TestContext } from 'node:test';

import {
  type PendingDecision,
  type ReadyGatePayload,
  type ReadyGatePrPackage,
  type ReviewGatePayload,
  reviewPostingFingerprint,
  runClaimOverrideSnapshotIdentity,
  type RunDecisionPayload,
} from '@farmslot/protocol';

// Loads before the fake gateway installs its partial `document`, which Lit cannot use.
import 'lit';

import { DECISION_RESOLVE_TIMEOUT_MS } from '../../gateway-request-timeout.js';
import { installFakeGateway } from '../../testing/fake-gateway.js';
import { litText } from '../../testing/lit-text.js';
import type { CopilotPromptRequestDetail } from '../chat/copilot-handoff-prompts.js';

mock.module('../diff-viewer/diff-review.js', { namedExports: {} });
/** The gateway side of the inbox; `hold*` leaves that kind of request unanswered. */
const server = {
  decisions: [] as PendingDecision[],
  revision: 0,
  holdReads: false,
  holdAnswers: false,
};
// The client keeps one sign-in per process, so every test here shares this gateway.
const fake = installFakeGateway({ after });
fake.resourceEpoch = 'inbox-command-epoch';
const stamp = (family: string) => ({
  epoch: fake.resourceEpoch,
  dependencies: [
    { key: { family, scope: 'farm' }, revision: family === 'decisions' ? server.revision : 0 },
  ],
});
fake.responseForRequest = ({ method }) => {
  if (method === 'decision.list')
    return server.holdReads
      ? undefined
      : { payload: { decisions: server.decisions }, resourceState: stamp('decisions') };
  if (method === 'run.list')
    return { payload: { runs: [], totalCount: 0 }, resourceState: stamp('runs') };
  return server.holdAnswers && method === 'decision.resolve' ? undefined : { payload: {} };
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

async function connect() {
  const { gateway } = await import('../../gateway-client.js');
  const { initState } = await import('../../state.js');
  const { disposeResourceCache } = await import('../../resource-cache.js');
  fake.beforeRestore = async () => {
    gateway.disconnect();
    await disposeResourceCache();
  };
  initState();
  await gateway.setAuthCredentials({ token: 'test-secret' });
  gateway.connect();
  await flush();
}
let connection: Promise<void> | undefined;

/** A connected inbox that has read `decisions`. */
async function connectInbox(t: TestContext, decisions: PendingDecision[]) {
  Object.assign(server, { decisions, holdReads: false, holdAnswers: false });
  await (connection ??= connect());
  const { gateway } = await import('../../gateway-client.js');
  const { decisionsQuery } = await import('../../state.js');
  const { getResourceCache } = await import('../../resource-cache.js');
  const { resolveInboxDecision } = await import('./decision-inbox-actions.js');
  const cache = getResourceCache()!;
  await cache.retry(decisionsQuery);
  assert.equal(cache.read(decisionsQuery).status, 'ready');
  assert.deepEqual(cache.read(decisionsQuery).data?.decisions, decisions);
  const request = t.mock.method(gateway, 'request');
  return {
    gateway,
    cache,
    decisionsQuery,
    resolveInboxDecision,
    socket: fake.sockets.at(-1)!,
    /** A run write within 30 s of the last read: the cache keeps the old list, stale. */
    async change(next = server.decisions) {
      server.decisions = next;
      server.revision++;
      fake.sockets.at(-1)!.event('resource.changed', {
        version: 1,
        epoch: fake.resourceEpoch,
        changes: [
          {
            key: { family: 'decisions', scope: 'farm' },
            revision: server.revision,
            kind: 'updated',
          },
        ],
      });
      await flush();
      assert.equal(cache.read(decisionsQuery).status, 'stale');
    },
    /** Arguments of every request that answers a decision. */
    answers: () =>
      request.mock.calls
        .map((call) => call.arguments)
        .filter(([method]) => /^(decision\.resolve|run\.resolveDecision)$/.test(method)),
  };
}

test('an answer rereads a paced inbox first, refuses outdated replies, never replays, and propagates refusals', async (t) => {
  const decision: PendingDecision = {
    id: 'decision',
    type: 'blocked_alert',
    title: 'Worker decision',
    description: '',
    slotId: null,
    context: {},
    createdAt: new Date().toISOString(),
    actions: [{ id: 'acknowledge', label: 'Acknowledge', style: 'primary' }],
  };
  const { gateway, cache, decisionsQuery, resolveInboxDecision, socket, change, answers } =
    await connectInbox(t, [decision]);
  server.holdAnswers = true;
  const sends = () => socket.sent.filter(({ method }) => method === 'decision.resolve');
  const decisionReads = () => socket.sent.filter(({ method }) => method === 'decision.list');
  const reads = () => decisionReads().length;
  // A run write within 30 s of the last read leaves the inbox stale until its paced reread.
  let before = reads();
  await change();
  assert.equal(gateway.connectionState, 'connected');
  assert.equal(cache.read(decisionsQuery).status, 'stale');
  assert.equal(reads(), before, 'The change waits for the reread floor');
  // An answer reads the inbox first; replies that never cover the change refuse it.
  server.holdReads = true;
  const outdated = resolveInboxDecision('decision', 'acknowledge');
  for (let reply = 1; reply <= 3; reply++) {
    await flush();
    assert.equal(reads(), before + reply);
    socket.response(
      decisionReads().at(-1)!.id,
      { decisions: [decision] },
      {
        epoch: fake.resourceEpoch,
        dependencies: [
          { key: { family: 'decisions', scope: 'farm' }, revision: server.revision - 1 },
        ],
      },
    );
  }
  await assert.rejects(outdated, /Wait for current decisions/);
  assert.equal(sends().length, 0);
  server.holdReads = false;
  await cache.retry(decisionsQuery);
  await flush();
  assert.equal(cache.read(decisionsQuery).status, 'ready');
  assert.equal(sends().length, 0, 'A current read must not replay an earlier refused command');
  await assert.rejects(
    resolveInboxDecision('missing', 'acknowledge'),
    /Wait for current decisions/,
  );
  await assert.rejects(resolveInboxDecision('decision', 'removed-action'), /decision changed/);
  assert.equal(sends().length, 0);
  const refused = resolveInboxDecision('decision', 'acknowledge');
  await flush();
  assert.equal(sends().length, 1);
  socket.failure(sends()[0].id, { code: 'METHOD_ERROR', message: 'Backend refused the write' });
  await assert.rejects(refused, /Backend refused the write/);
  assert.equal(cache.read(decisionsQuery).data?.decisions[0]?.id, 'decision');
  await flush();
  await change();
  assert.equal(cache.read(decisionsQuery).status, 'stale');
  before = reads();
  const resolved = resolveInboxDecision('decision', 'acknowledge');
  await flush();
  assert.equal(reads(), before + 1, 'A paced inbox is read before the answer');
  assert.equal(sends().length, 2, 'and the answer is sent once the read is current');
  socket.response(sends()[1].id, {});
  await resolved;
  await flush();
  assert.equal(reads(), before + 2, 'An answered decision rereads the inbox at once');
  const legacy = ['decision.resolve', { decisionId: 'decision', actionId: 'acknowledge' }];
  assert.deepEqual(answers(), [legacy, legacy], 'A decision without a run sends only its ids');
});

test('decision-inbox renders Ask Co-Pilot under farm access and dispatches copilot-prompt-request', async () => {
  const { gateway } = await import('../../gateway-client.js');
  const { DecisionInbox } = await import('./decision-inbox.js');
  const decision: PendingDecision = {
    id: 'dec-ask-1',
    type: 'blocked_alert',
    title: 'Blocked waiting on build',
    description: 'Metro bundler hung during smoke check',
    slotId: 'macwork-slot-1',
    context: {},
    createdAt: new Date().toISOString(),
    actions: [
      { id: 'retry', label: 'Retry', style: 'primary' },
      { id: 'abort', label: 'Abort', style: 'danger' },
    ],
    runMeta: {
      runId: 'run-xyz999',
      flowType: 'fix-bug',
      ticketOrPr: 'org/repo#77',
    },
  };

  const inbox = new DecisionInbox();
  // The list is a keyed `repeat`, which a node test cannot expand, so read the card itself.
  const card = () => litText(Reflect.get(inbox, '_renderActions').call(inbox, decision));

  const origDescriptor = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(gateway),
    'workspaceAccess',
  );
  Object.defineProperty(gateway, 'workspaceAccess', {
    configurable: true,
    get: () => 'readonly',
  });
  try {
    assert.doesNotMatch(card(), /decision-ask-copilot/);

    Object.defineProperty(gateway, 'workspaceAccess', {
      configurable: true,
      get: () => 'farm',
    });
    const rendered = card();
    assert.match(rendered, /decision-ask-copilot/);
    assert.match(rendered, /Ask Co-Pilot/);

    const events: Array<CustomEvent<CopilotPromptRequestDetail>> = [];
    inbox.addEventListener('copilot-prompt-request', (event) => {
      events.push(event as CustomEvent<CopilotPromptRequestDetail>);
    });
    Reflect.get(inbox, '_askCopilot').call(inbox, decision);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.detail.submit, false);
    assert.equal(events[0]?.detail.sourceSurface, 'decisions');
    assert.equal(events[0]?.detail.runId, 'run-xyz999');
    assert.match(events[0]?.detail.prompt ?? '', /dec-ask-1/);
    assert.match(events[0]?.detail.prompt ?? '', /retry, abort/);
  } finally {
    if (origDescriptor) {
      Object.defineProperty(gateway, 'workspaceAccess', origDescriptor);
    } else {
      Reflect.deleteProperty(gateway, 'workspaceAccess');
    }
  }
});

const RUN_ID = 'run-133';

function runDecision(
  payload: RunDecisionPayload,
  actionId: string,
  overrides: Partial<PendingDecision> = {},
): PendingDecision {
  return {
    id: 'gate',
    type: 'engine_human_gate',
    title: 'Gate',
    description: '',
    slotId: null,
    context: {},
    createdAt: '2026-12-21T00:00:00.000Z',
    actions: [{ id: actionId, label: 'Approve', style: 'primary' }],
    payload,
    runMeta: { runId: RUN_ID, flowType: 'fix-bug', ticketOrPr: 'org/repo#133' },
    ...overrides,
  };
}

function readyDecision(suffix: string): PendingDecision {
  const diffStat = { files: 1, additions: 1, deletions: 0 };
  const prPackage: ReadyGatePrPackage = {
    id: `pkg-${suffix}`,
    packageHash: `hash-${suffix}`,
    headSha: `head-${suffix}`,
    artifactPath: 'pr-package.json',
    branch: 'fix/133',
    diffStat,
    draftTitle: 'fix: title',
    draftBody: 'body',
    selectedEvidenceKeys: [`evidence-${suffix}.png`],
    reviewArtifactIds: [],
    gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'Operator review' },
    publicationTarget: 'draft',
    publicationStatus: 'not_published',
    createdAt: '2026-12-21T00:00:00.000Z',
  };
  const payload: ReadyGatePayload = {
    kind: 'ready',
    prNumber: null,
    repo: 'org/repo',
    diffStat,
    workerReport: '',
    branch: 'fix/133',
    prPackage,
  };
  return runDecision(payload, 'approve-publish');
}

const readySelection = (suffix: string) => ({
  publicationTarget: 'draft',
  selectedEvidenceKeys: [`evidence-${suffix}.png`],
  packageId: `pkg-${suffix}`,
  packageHash: `hash-${suffix}`,
  packageHeadSha: `head-${suffix}`,
});

test('the list only links to the screen that answers; an opened decision answers there', async (t) => {
  const output = runDecision(
    { kind: 'output-review', manifestDigest: 'manifest', reportPath: 'report.md' },
    'close-run',
    { id: 'output', type: 'engine_output_review' },
  );
  const { payload: _payload, runMeta: _runMeta, ...standalone } = output;
  const alert: PendingDecision = {
    ...standalone,
    id: 'alert',
    type: 'blocked_alert',
    actions: [{ id: 'dismiss', label: 'Dismiss', style: 'primary' }],
  };
  const roadmap: PendingDecision = {
    ...alert,
    id: 'idea',
    context: { kind: 'roadmap-promotion', route: '#roadmap?item=ri_1' },
  };
  const { answers } = await connectInbox(t, [output, alert, roadmap]);
  const { DecisionInbox } = await import('./decision-inbox.js');
  const inbox = new DecisionInbox();
  const card = (decision: PendingDecision) =>
    litText([
      Reflect.get(inbox, '_renderLinks').call(inbox, { kind: 'decision', decision }),
      Reflect.get(inbox, '_renderActions').call(inbox, decision),
    ]);
  const press = async (decision: PendingDecision) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: '1' });
    Reflect.get(inbox, '_handleDecisionKeydown').call(inbox, event, decision);
    await flush();
    return event.defaultPrevented;
  };
  for (const decision of [output, alert, roadmap]) {
    assert.doesNotMatch(card(decision), /data-action-id/, decision.id);
    assert.equal(await press(decision), false, `1 does nothing on ${decision.id}`);
  }
  assert.deepEqual(answers(), []);
  assert.match(card(output), /href=#run\/run-133\s*>Open run to review →/);
  assert.match(card(alert), /href=#decisions\?gate=alert\s*>Open decision →/);
  assert.match(card(roadmap), /href=#roadmap\?item=ri_1\s*>Open roadmap item →/);
  assert.match(card(roadmap), /href=#decisions\?gate=idea\s*>Open decision →/);

  inbox.selectedDecisionId = 'alert';
  assert.match(card(alert), /data-action-id=dismiss/);
  assert.doesNotMatch(card(alert), /Open decision/, 'it does not link to itself');
  assert.equal(await press(alert), true);
  assert.equal(answers().length, 1);
});

test('Enter opens the screen that answers the row', async () => {
  const { needsYouLinks } = await import('./needs-you-renderers.js');
  const { DecisionInbox } = await import('./decision-inbox.js');
  const decision = runDecision(
    { kind: 'output-review', manifestDigest: 'manifest', reportPath: 'report.md' },
    'close-run',
  );
  const item = { kind: 'decision', key: 'decision:gate', decision, title: '', kindLabel: '' };
  const inbox = new DecisionInbox();
  Reflect.set(inbox, '_shownItems', [item]);
  const before = location.hash;
  try {
    inbox.openRow('decision:gate');
    assert.equal(location.hash, `#run/${RUN_ID}`);
    assert.equal(
      needsYouLinks({ ...item, kind: 'decision', source: 'run_gate' })[0].href,
      location.hash,
    );
  } finally {
    location.hash = before;
  }
});

test('Home cards link to the same screens and offer no answer', async () => {
  const { NeedsCallList } = await import('../front-door/needs-call-list.js');
  const list = new NeedsCallList();
  const decision = runDecision(
    { kind: 'output-review', manifestDigest: 'manifest', reportPath: 'report.md' },
    'mark-reviewed',
  );
  const roadmap: PendingDecision = {
    ...decision,
    id: 'idea',
    context: { kind: 'roadmap-promotion', route: '#roadmap?item=ri_1' },
  };
  list.items = [
    { kind: 'decision', key: 'd', source: 'run_gate', decision, title: 'Out', kindLabel: 'Review' },
    {
      kind: 'decision',
      key: 'i',
      source: 'run_gate',
      decision: roadmap,
      title: 'Idea',
      kindLabel: '',
    },
  ];
  const text = litText(list.render());
  assert.match(text, /href=#roadmap\?item=ri_1\s*>Open roadmap item →/);
  assert.match(text, /href=#decisions\?gate=idea\s*>Open decision →/, 'where it is dismissed');
  assert.match(text, /href=#run\/run-133\s*>Open run to review →/);
  assert.doesNotMatch(text, /<button/);
});

test('approve-publish on a ready gate sends the displayed package through run.resolveDecision', async (t) => {
  const decision = readyDecision('old');
  const inbox = await connectInbox(t, [decision]);
  const expected = [
    'run.resolveDecision',
    {
      runId: RUN_ID,
      decisionId: 'gate',
      actionId: 'approve-publish',
      selectionData: readySelection('old'),
    },
    DECISION_RESOLVE_TIMEOUT_MS,
  ];
  await inbox.resolveInboxDecision('gate', 'approve-publish', decision);
  // The chat panel names only the ids; the cached decision it rendered stands in.
  await inbox.resolveInboxDecision('gate', 'approve-publish');
  assert.deepEqual(inbox.answers(), [expected, expected]);
});

test('a reread never replaces the package the operator approved', async (t) => {
  const displayed = readyDecision('old');
  const inbox = await connectInbox(t, [displayed]);
  await inbox.change([readyDecision('new')]);
  // Without a displayed decision, the package cached before the reread is bound.
  await inbox.resolveInboxDecision('gate', 'approve-publish');
  assert.deepEqual(
    inbox.cache.read(inbox.decisionsQuery).data?.decisions,
    [readyDecision('new')],
    'The reread did return the new package',
  );
  // A card still showing the old package binds it although the cache already moved on.
  const { DecisionInbox } = await import('./decision-inbox.js');
  const card = new DecisionInbox();
  await Reflect.get(card, '_resolve').call(card, displayed, 'approve-publish');
  assert.deepEqual(
    inbox.answers().map(([, params]) => Reflect.get(Object(params), 'selectionData')),
    [readySelection('old'), readySelection('old')],
  );
});

test('approve-publish refuses a decision first seen by the reread; other answers may use it', async (t) => {
  const inbox = await connectInbox(t, []);
  await inbox.change([readyDecision('new')]);
  await assert.rejects(
    inbox.resolveInboxDecision('gate', 'approve-publish'),
    /Refresh and inspect its package before approving/,
  );
  assert.deepEqual(inbox.answers(), []);

  const outputReview: RunDecisionPayload = {
    kind: 'output-review',
    manifestDigest: 'manifest',
    reportPath: 'report.md',
  };
  const other = runDecision(outputReview, 'mark-reviewed', {
    id: 'output',
    type: 'engine_output_review',
  });
  await inbox.change([other]);
  await inbox.resolveInboxDecision('output', 'mark-reviewed');
  assert.equal(inbox.answers()[0]?.[0], 'run.resolveDecision');
});

test('review and output-review answers carry the identity of the version shown', async (t) => {
  const reviewPayload: ReviewGatePayload = {
    kind: 'review',
    prNumber: 133,
    repo: 'org/repo',
    recommendation: 'COMMENT',
    reviewMd: 'Displayed review',
    lineComments: [],
  };
  const review = runDecision(reviewPayload, 'post', {
    id: 'review',
    type: 'engine_review_posting',
  });
  const output = runDecision(
    { kind: 'output-review', manifestDigest: 'manifest', reportPath: 'report.md' },
    'mark-reviewed',
    { id: 'output', type: 'engine_output_review' },
  );
  const inbox = await connectInbox(t, [review, output]);
  await inbox.change([
    { ...review, payload: { ...reviewPayload, reviewMd: 'Newer review' } },
    {
      ...output,
      payload: { kind: 'output-review', manifestDigest: 'newer', reportPath: 'report.md' },
    },
  ]);
  await inbox.resolveInboxDecision('review', 'post', review);
  await inbox.resolveInboxDecision('output', 'mark-reviewed', output);
  assert.deepEqual(inbox.answers(), [
    [
      'run.resolveDecision',
      {
        runId: RUN_ID,
        decisionId: 'review',
        actionId: 'post',
        selectionData: { reviewFingerprint: reviewPostingFingerprint(reviewPayload) },
      },
      DECISION_RESOLVE_TIMEOUT_MS,
    ],
    [
      'run.resolveDecision',
      {
        runId: RUN_ID,
        decisionId: 'output',
        actionId: 'mark-reviewed',
        selectionData: { claimOverrideSnapshot: runClaimOverrideSnapshotIdentity(output) },
      },
      DECISION_RESOLVE_TIMEOUT_MS,
    ],
  ]);
});
