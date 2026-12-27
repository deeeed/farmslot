import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  InteractiveChoiceCard,
  InteractiveConfirmCard,
  InteractiveDiffCard,
  InteractiveDispatchCard,
  InteractiveMediaCard,
  InteractiveNavigateCard,
  InteractiveReviewGateCard,
  InteractiveVisualCard,
  RunCreateParams,
} from '@farmslot/protocol';
import { createReviewDispatchCatalog } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

mock.module('../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('../shared/sleek-select.js', { namedExports: {} });
mock.module('./client-setting-card.js', { namedExports: {} });

const {
  buildCommandCenterMediaArtifactUrl,
  buildDispatchCardRunCreateParams,
  evaluateDispatchCardRunCreate,
  NativeInteractiveCardElement,
} = await import('./native-interactive-card.js');

const TEST_CATALOG = createReviewDispatchCatalog();

test('choice card renders options, submits selection once, and enters compact Sent state', async () => {
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Pick rollout strategy',
    detail: 'Choose how to roll out the change.',
    submitLabel: 'Apply choice',
    questions: [
      {
        id: 'track',
        prompt: 'Track',
        options: [
          {
            label: 'Canary first',
            description: 'Test on macpro before fleet',
            badge: 'Safe',
            recommended: true,
          },
          { label: 'Immediate fleet' },
        ],
      },
    ],
  };

  const replies: Array<{ replyText: string; summary: string }> = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.discoverModels = false;
  el.onSubmitReply = async (detail) => {
    replies.push({ replyText: detail.replyText, summary: detail.summary });
    return { status: 'submitted' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const openMarkup = litText(el.render());
  assert.match(openMarkup, /Pick rollout strategy/);
  assert.match(openMarkup, /Canary first/);
  assert.match(openMarkup, /Recommended/);
  assert.match(openMarkup, /Apply choice/);
  assert.match(openMarkup, /Dismiss/);
  assert.doesNotMatch(openMarkup, /<select\b/i);

  // Select an option and submit.
  Reflect.get(el, 'toggleOption').call(el, card.questions[0], 'Canary first');
  await Reflect.get(el, 'submitChoice').call(el, card);
  // Second submit attempt must be ignored (no double-submit).
  await Reflect.get(el, 'submitChoice').call(el, card);

  assert.equal(replies.length, 1);
  assert.match(replies[0]!.replyText, /Selection — Pick rollout strategy/);
  assert.match(replies[0]!.replyText, /- Track: Canary first/);

  const sentMarkup = litText(el.render());
  assert.match(sentMarkup, /Sent/);
  assert.match(sentMarkup, /Canary first/);
  assert.doesNotMatch(sentMarkup, /Apply choice/);
});

test('choice card says which questions still block submit, and never masks a session reason', () => {
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Plan rollout',
    questions: [
      { id: 'q1', prompt: 'Track', options: [{ label: 'Canary' }] },
      { id: 'q2', prompt: 'Window', options: [{ label: 'Tonight' }] },
      { id: 'q3', prompt: 'Checks', multiSelect: true, options: [{ label: 'Lint' }] },
    ],
  };
  const mount = (mounted: InteractiveChoiceCard) => {
    const el = new NativeInteractiveCardElement();
    el.card = mounted;
    Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));
    return el;
  };
  const hint = /Select an option|Answer (question )?\d/;

  const single = mount({ ...card, questions: card.questions.slice(0, 1) });
  assert.match(litText(single.render()), /Select an option or type a custom answer/);
  Reflect.get(single, 'updateCustomInput').call(single, card.questions[0], 'Beta');
  assert.doesNotMatch(litText(single.render()), hint);

  const el = mount(card);
  assert.match(litText(el.render()), /Answer 3 remaining questions/);
  Reflect.get(el, 'toggleOption').call(el, card.questions[1], 'Tonight');
  assert.match(litText(el.render()), /Answer 2 remaining questions/);
  Reflect.get(el, 'toggleOption').call(el, card.questions[2], 'Lint');
  assert.match(litText(el.render()), /Answer question 1 to submit/);

  el.disabled = true;
  el.disabledReason = 'Session is disconnected';
  const disabledMarkup = litText(el.render());
  assert.match(disabledMarkup, /Session is disconnected/);
  assert.doesNotMatch(disabledMarkup, hint);

  el.disabled = false;
  Reflect.get(el, 'toggleOption').call(el, card.questions[0], 'Canary');
  const answeredMarkup = litText(el.render());
  assert.doesNotMatch(answeredMarkup, hint);
  assert.match(answeredMarkup, /Send selection/);
});

test('queued card replies show Queued pill and unlock cleanly when cancelled/dropped', async () => {
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Queued reply test',
    questions: [{ id: 'q1', prompt: 'Pick', options: [{ label: 'Alpha' }] }],
  };

  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.onSubmitReply = async () => ({ status: 'queued', commandId: 'cmd-q-1' });
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  Reflect.get(el, 'toggleOption').call(el, card.questions[0], 'Alpha');
  await Reflect.get(el, 'submitChoice').call(el, card);

  const queuedReceipt = { phase: 'queued' as const, commandId: 'cmd-q-1', summary: 'Alpha' };
  el.receipt = queuedReceipt;
  Reflect.get(el, 'willUpdate').call(el, new Map([['receipt', undefined]]));
  const queuedMarkup = litText(el.render());
  assert.match(queuedMarkup, /Queued/);
  assert.doesNotMatch(queuedMarkup, />Sent</);

  // Reconciler clears queued receipt after cancellation -> card unlocks back to open.
  el.receipt = undefined;
  Reflect.get(el, 'willUpdate').call(el, new Map([['receipt', queuedReceipt]]));
  const reopenedMarkup = litText(el.render());
  assert.match(reopenedMarkup, /Send selection/);
});

test('dismiss action marks card dismissed locally without sending a reply or dispatching', () => {
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Optional follow-up',
    questions: [{ id: 'q1', prompt: 'Run cleanup?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  };

  let submitted = false;
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.onSubmitReply = () => {
    submitted = true;
    return true;
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  Reflect.get(el, 'dismiss').call(el, card);
  assert.equal(submitted, false);
  const dismissedMarkup = litText(el.render());
  assert.match(dismissedMarkup, /Dismissed/);
  assert.match(dismissedMarkup, /Optional follow-up/);
});

test('superseded unsubmitted card renders compact Replaced phase', () => {
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Old dispatch proposal',
    project: 'farmslot-farm',
    task: 'FS-10',
  };
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.superseded = true;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const markup = litText(el.render());
  assert.match(markup, /Replaced/);
  assert.match(markup, /Superseded by a newer turn/);
  assert.doesNotMatch(markup, /Dispatch now/);
});

test('dispatch card pre-fills settings, never auto-dispatches, and creates run with link on click', async () => {
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Launch PR review',
    project: 'farmslot-farm',
    task: 'PR #2658',
    flow: 'review-pr',
    machine: 'macpro',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    allowDirectDispatch: true,
  };

  const dispatched: RunCreateParams[] = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.modelCatalog = TEST_CATALOG;
  el.discoverModels = false;
  el.onDispatch = async (params) => {
    dispatched.push(params);
    return { runId: 'run-2658' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  // Render must never auto-dispatch.
  const openMarkup = litText(el.render());
  assert.equal(dispatched.length, 0);
  assert.match(openMarkup, /Launch PR review/);
  assert.match(openMarkup, /Confirm in chat/);
  assert.match(openMarkup, /Dispatch now/);
  assert.match(openMarkup, /<review-dispatch-picker/);
  assert.match(openMarkup, /<sleek-select/);
  assert.doesNotMatch(openMarkup, /<select\b/i);

  // Explicit operator click invokes onDispatch with exact RunCreateParams contract.
  await Reflect.get(el, 'triggerDirectDispatch').call(el, card);
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0], {
    flowType: 'review-pr',
    project: 'farmslot-farm',
    ticketOrPr: 'PR #2658',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    reviewWorkspaceTarget: { machine: 'macpro' },
  });

  const dispatchedMarkup = litText(el.render());
  assert.match(dispatchedMarkup, /Dispatched/);
  assert.match(dispatchedMarkup, /#sessions\?kind=run&run=run-2658/);
  assert.match(dispatchedMarkup, /Run run-2658/);
});

test('evaluateDispatchCardRunCreate never silently drops machine or coerces unknown flows', () => {
  assert.equal(buildDispatchCardRunCreateParams({ project: 'farmslot-farm' }), null);
  assert.equal(buildDispatchCardRunCreateParams({ task: 'FS-1' }), null);

  // Unknown or omitted flow must NOT silently become 'dev'.
  const unknownFlow = evaluateDispatchCardRunCreate({
    project: 'farmslot-farm',
    task: 'FS-1',
    flow: 'custom-pipeline',
  });
  assert.equal(unknownFlow.ok, false);
  const missingFlow = evaluateDispatchCardRunCreate({
    project: 'farmslot-farm',
    task: 'FS-1',
  });
  assert.equal(missingFlow.ok, false);

  // Non-review flow with machine must NOT silently drop machine.
  const nonReviewWithMachine = evaluateDispatchCardRunCreate({
    project: 'farmslot-farm',
    task: 'FS-99',
    flow: 'fix-bug',
    machine: 'macpro',
  });
  assert.equal(nonReviewWithMachine.ok, false);

  // review-pr with slot or without machine must be refused for direct dispatch.
  const reviewWithSlot = evaluateDispatchCardRunCreate({
    project: 'farmslot-farm',
    task: 'PR #12',
    flow: 'review-pr',
    machine: 'macpro',
    slot: 'macpro-ff-1',
    runner: 'codex',
    model: 'gpt-5.4',
  });
  assert.equal(reviewWithSlot.ok, false);
  const reviewWithoutMachine = evaluateDispatchCardRunCreate({
    project: 'farmslot-farm',
    task: 'PR #12',
    flow: 'review-pr',
    runner: 'codex',
    model: 'gpt-5.4',
  });
  assert.equal(reviewWithoutMachine.ok, false);

  // Valid fix-bug with slot (no machine) succeeds cleanly.
  assert.deepEqual(
    buildDispatchCardRunCreateParams({
      project: 'farmslot-farm',
      task: 'FS-99',
      flow: 'fix-bug',
      slot: 'macpro-ff-1',
      runner: 'claude',
      model: 'sonnet',
    }),
    {
      flowType: 'fix-bug',
      project: 'farmslot-farm',
      ticketOrPr: 'FS-99',
      runner: 'claude',
      model: 'sonnet',
      slotId: 'macpro-ff-1',
    },
  );
});

test('navigate card resolves real semantic targets to Command Center hash routes', () => {
  const card: InteractiveNavigateCard = {
    kind: 'navigate',
    title: 'Inspect run evidence & device wall',
    detail: 'Jump straight into the relevant Command Center views.',
    links: [
      {
        label: 'Open run evidence',
        description: 'Recorded screenshots and video',
        target: { view: 'run', runId: 'run-2658', tab: 'evidence' },
      },
      {
        label: 'Open devices wall',
        target: { view: 'devices', panes: ['macwork-1:ios-sim-1'] },
      },
    ],
  };

  const el = new NativeInteractiveCardElement();
  el.card = card;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const markup = litText(el.render());
  assert.match(markup, /Inspect run evidence & device wall/);
  assert.match(markup, /#run\/run-2658\?panel=evidence&tab=evidence/);
  assert.match(markup, /#devices\?devicePanes=macwork-1%3Aios-sim-1/);
  assert.match(markup, /Dismiss/);
});

test('fresh cloned card object with identical content preserves user edits and in-flight submit', async () => {
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Streaming prose after closed fence',
    questions: [
      {
        id: 'mode',
        prompt: 'Mode',
        options: [{ label: 'Fast' }, { label: 'Thorough' }],
      },
    ],
  };

  let resolveSubmit!: (value: { status: 'submitted' }) => void;
  const el = new NativeInteractiveCardElement();
  el.cardKey = 'local:session-a:12:0';
  el.card = card;
  el.onSubmitReply = () =>
    new Promise((resolve) => {
      resolveSubmit = resolve;
    });
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  // User selects an option and edits custom input.
  Reflect.get(el, 'toggleOption').call(el, card.questions[0], 'Thorough');

  // Assistant streams more prose after the closed fence -> reparsing produces a new object with identical content.
  const clonedCard: InteractiveChoiceCard = structuredClone(card);
  el.card = clonedCard;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', card]]));

  // Selection must remain intact.
  const selectedAfterStream: Map<string, string[]> = Reflect.get(el, 'selectedOptions');
  assert.deepEqual(selectedAfterStream.get('mode'), ['Thorough']);

  // Start submitting, then stream another prose delta (another fresh clone) while submit is in flight.
  const pending = Reflect.get(el, 'submitChoice').call(el, clonedCard);
  const clonedCard2: InteractiveChoiceCard = structuredClone(card);
  el.card = clonedCard2;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', clonedCard]]));

  resolveSubmit({ status: 'submitted' });
  await pending;

  const sentMarkup = litText(el.render());
  assert.match(sentMarkup, /Sent/);
  assert.match(sentMarkup, /Thorough/);
});

test('dispatch card renders locked dispatching and dispatch-uncertain receipts with Runs link', async () => {
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Run PR review',
    project: 'farmslot-farm',
    task: 'deeeed/farmslot#2661',
    flow: 'review-pr',
    machine: 'macpro',
    runner: 'codex',
    model: 'gpt-5.4',
    allowDirectDispatch: true,
  };

  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.cardKey = 'local:s1:20:0';
  el.modelCatalog = TEST_CATALOG;
  el.discoverModels = false;
  el.receipt = { phase: 'dispatching', summary: 'farmslot-farm · deeeed/farmslot#2661' };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const dispatchingMarkup = litText(el.render());
  assert.match(dispatchingMarkup, /Dispatching…/);
  assert.doesNotMatch(dispatchingMarkup, /Dispatch now/);

  el.receipt = undefined;
  el.onDispatch = async () => ({
    status: 'uncertain',
    message: 'Dispatch status unknown — check Runs before retrying',
  });
  Reflect.get(el, 'willUpdate').call(
    el,
    new Map([['receipt', { phase: 'dispatching', summary: 'farmslot-farm' }]]),
  );
  await Reflect.get(el, 'triggerDirectDispatch').call(el, card);

  const uncertainMarkup = litText(el.render());
  assert.match(uncertainMarkup, /Status unknown/);
  assert.match(uncertainMarkup, /Check Runs/);
  assert.match(uncertainMarkup, /href="#sessions\?kind=run"/);
  assert.match(uncertainMarkup, /Dispatch status unknown — check Runs before retrying/);
  assert.doesNotMatch(uncertainMarkup, /Dispatch now/);
});

test('media card defers video loading until lightbox click, forwards bundle/decision pin, and restores focus on close', () => {
  const pinnedDigest = 'a'.repeat(64);
  const pinnedSha = 'b'.repeat(64);
  const card: InteractiveMediaCard = {
    kind: 'media',
    title: 'Captured visual proof',
    detail: 'Before and after screenshots from run-2658.',
    items: [
      {
        kind: 'image',
        label: 'After screenshot',
        caption: 'Layout fixed on iOS',
        runId: 'run-2658',
        artifactPath: 'artifacts/after.png',
        bundleDigest: pinnedDigest,
        decisionId: 'dec-2658',
        sha256: pinnedSha,
      },
      {
        kind: 'video',
        label: 'Walkthrough clip',
        runId: 'run-2658',
        artifactPath: 'artifacts/walkthrough.mp4',
        bundleDigest: pinnedDigest,
      },
    ],
    openTarget: { view: 'run', runId: 'run-2658', tab: 'evidence' },
  };

  // Live artifact URL helper forwards task-relative recipeRunId=current-artifacts, bundleDigest, decisionId, and sha256.
  const pinnedUrl = buildCommandCenterMediaArtifactUrl(card.items[0]!);
  assert.match(pinnedUrl, /\/api\/run-artifact\?runId=run-2658/);
  assert.match(pinnedUrl, /recipeRunId=current-artifacts/);
  assert.match(pinnedUrl, new RegExp(`bundleDigest=${pinnedDigest}`));
  assert.match(pinnedUrl, /decisionId=dec-2658/);
  assert.match(pinnedUrl, new RegExp(`v=${pinnedSha}`));

  // Even without bundleDigest/decisionId pins, card media URLs explicitly select task-relative current-artifacts.
  const unpinnedUrl = buildCommandCenterMediaArtifactUrl({
    kind: 'image',
    label: 'Unpinned shot',
    runId: 'run-2658',
    artifactPath: 'artifacts/after.png',
  });
  assert.match(unpinnedUrl, /recipeRunId=current-artifacts/);

  const resolvedUrls: string[] = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.resolveArtifactUrl = (item) => {
    const url = `/fixture/${item.runId}/${item.artifactPath}?bundleDigest=${item.bundleDigest ?? ''}`;
    resolvedUrls.push(url);
    return url;
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  // Initial mount must NOT render <video> or resolve video URLs (deferred playback grant).
  const markup = litText(el.render());
  assert.match(markup, /Captured visual proof/);
  assert.match(markup, /After screenshot/);
  assert.match(markup, /Walkthrough clip/);
  assert.match(markup, /interactive-media-video-poster/);
  assert.doesNotMatch(markup, /<video\b/);
  assert.equal(
    resolvedUrls.some((url) => url.includes('walkthrough.mp4')),
    false,
  );
  assert.match(markup, /#run\/run-2658\?panel=evidence&tab=evidence/);
  assert.doesNotMatch(markup, /interactive-media-lightbox/);

  // Opening lightbox for the video tile renders <video> on demand and tracks focus trigger.
  let triggerFocused = false;
  const fakeTrigger = {
    focus() {
      triggerFocused = true;
    },
  };
  Reflect.get(el, 'openLightbox').call(el, card.items[1], undefined, fakeTrigger);
  const lightboxMarkup = litText(el.render());
  assert.match(lightboxMarkup, /interactive-media-lightbox/);
  assert.match(lightboxMarkup, /<video\b/);
  assert.match(lightboxMarkup, /artifacts\/walkthrough\.mp4/);
  assert.match(lightboxMarkup, new RegExp(`bundleDigest=${pinnedDigest}`));

  // Closing lightbox restores focus to the triggering element.
  Reflect.get(el, 'closeLightbox').call(el);
  assert.equal(triggerFocused, true);
  assert.doesNotMatch(litText(el.render()), /interactive-media-lightbox/);
});

test('diff card renders summary pill, toggles unified snippet, and links to diff tab', () => {
  const card: InteractiveDiffCard = {
    kind: 'diff',
    title: 'Protocol updates',
    summary: { filesChanged: 2, additions: 48, deletions: 6 },
    files: [
      {
        path: 'packages/protocol/src/interactive-cards.ts',
        additions: 40,
        deletions: 4,
        status: 'modified',
        snippet: '@@ -1,2 +1,3 @@\n+export type InteractiveDiffCard = {};',
      },
      {
        path: 'packages/protocol/test/interactive-cards.test.ts',
        additions: 8,
        deletions: 2,
        status: 'added',
      },
    ],
    openTarget: { view: 'run', runId: 'run-2658', tab: 'diff' },
  };

  const el = new NativeInteractiveCardElement();
  el.card = card;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const collapsedMarkup = litText(el.render());
  assert.match(collapsedMarkup, /2 files/);
  assert.match(collapsedMarkup, /\+48/);
  assert.match(collapsedMarkup, /-6/);
  assert.match(collapsedMarkup, /packages\/protocol\/src\/interactive-cards\.ts/);
  assert.match(collapsedMarkup, /#run\/run-2658\?tab=diff/);
  assert.doesNotMatch(collapsedMarkup, /export type InteractiveDiffCard/);

  Reflect.get(el, 'toggleDiffPath').call(el, 'packages/protocol/src/interactive-cards.ts');
  const expandedMarkup = litText(el.render());
  assert.match(expandedMarkup, /export type InteractiveDiffCard/);
});

test('review-gate card displays claims/cost/media and submits reply without calling dispatch or merge', async () => {
  const bundleDigest = 'd'.repeat(64);
  const card: InteractiveReviewGateCard = {
    kind: 'review-gate',
    title: 'Publish gate — PR #2658',
    runId: 'run-2658',
    decisionId: 'dec-2658',
    bundleDigest,
    ticket: 'FS-73',
    costLabel: '$0.53',
    statusBadge: 'human-gating',
    claims: [
      { id: 'c1', label: 'Unit tests green', verdict: 'proven' },
      { id: 'c2', label: 'Mobile proof reviewed', verdict: 'awaiting-review' },
      { id: 'c3', label: 'Legacy regression check', verdict: 'failed' },
    ],
    media: [
      {
        kind: 'image',
        label: 'Proof shot',
        runId: 'run-2658',
        artifactPath: 'artifacts/after.png',
        bundleDigest,
      },
    ],
    actions: [
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'request-fix', label: 'Request fix', tone: 'danger' },
      { id: 'hold', label: 'Hold', tone: 'neutral' },
    ],
  };

  const replies: Array<{ replyText: string; summary: string }> = [];
  let dispatchCalled = false;
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.resolveArtifactUrl = (item) => `/fixture/${item.artifactPath}`;
  el.onSubmitReply = async (detail) => {
    replies.push({ replyText: detail.replyText, summary: detail.summary });
    return { status: 'submitted' };
  };
  el.onDispatch = async () => {
    dispatchCalled = true;
    return { runId: 'unexpected' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const openMarkup = litText(el.render());
  assert.match(openMarkup, /\$0\.53/);
  assert.match(openMarkup, /human-gating/);
  assert.match(openMarkup, /Unit tests green/);
  assert.match(openMarkup, /claim-chip--proven/);
  assert.match(openMarkup, /claim-chip--awaiting-review/);
  assert.match(openMarkup, /claim-chip--failed/);
  assert.match(
    openMarkup,
    new RegExp(
      `#run/run-2658\\?panel=evidence&tab=evidence&snapshotDecision=dec-2658&snapshotBundle=${bundleDigest}`,
    ),
  );

  Reflect.set(el, 'gateNote', 'Looks solid after mobile check');
  await Reflect.get(el, 'submitReviewGateAction').call(el, card, card.actions[0]);
  // Second click must be ignored once submitted.
  await Reflect.get(el, 'submitReviewGateAction').call(el, card, card.actions[1]);

  assert.equal(dispatchCalled, false);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.replyText, /Review gate — Publish gate — PR #2658 \(run-2658\)/);
  assert.match(replies[0]!.replyText, /- Decision: Approve \(approve\)/);
  assert.match(replies[0]!.replyText, /- Note: Looks solid after mobile check/);
  assert.match(litText(el.render()), /Sent/);
});

test('confirm card renders severity, steps, editable note, and locks after confirm or cancel', async () => {
  const card: InteractiveConfirmCard = {
    kind: 'confirm',
    title: 'Prune stale worktrees',
    detail: 'Removes merged worktrees from disk.',
    severity: 'destructive',
    steps: ['List merged worktrees', 'Delete unreferenced folders'],
    confirmLabel: 'Prune now',
    cancelLabel: 'Keep all',
    allowEdit: true,
  };

  const replies: Array<{ replyText: string; summary: string }> = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.onSubmitReply = async (detail) => {
    replies.push({ replyText: detail.replyText, summary: detail.summary });
    return { status: 'submitted' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const openMarkup = litText(el.render());
  assert.match(openMarkup, /card--confirm-destructive/);
  assert.match(openMarkup, /List merged worktrees/);
  assert.match(openMarkup, /Confirm · Prune now/);
  assert.match(openMarkup, /Cancel · Keep all/);
  assert.match(openMarkup, /interactive-confirm-note/);

  Reflect.set(el, 'confirmNote', 'Skip macpro-ff-2');
  await Reflect.get(el, 'submitConfirm').call(el, card, 'confirm');
  await Reflect.get(el, 'submitConfirm').call(el, card, 'cancel');

  assert.equal(replies.length, 1);
  assert.match(replies[0]!.replyText, /Confirmation — Prune stale worktrees/);
  assert.match(replies[0]!.replyText, /- Decision: Confirmed \(Confirm · Prune now\)/);
  assert.match(replies[0]!.replyText, /- Note: Skip macpro-ff-2/);
  assert.match(litText(el.render()), /Sent/);

  // Swapped confirm/cancel labels cannot disguise Confirm as Cancel.
  const swappedEl = new NativeInteractiveCardElement();
  swappedEl.card = {
    kind: 'confirm',
    title: 'Swapped attempt',
    confirmLabel: 'Cancel',
    cancelLabel: 'Confirm',
  };
  Reflect.get(swappedEl, 'willUpdate').call(swappedEl, new Map([['card', undefined]]));
  const swappedMarkup = litText(swappedEl.render());
  assert.match(swappedMarkup, /interactive-confirm-accept[\s\S]*?>\s*Confirm\s*<\/button>/);
  assert.match(swappedMarkup, /interactive-confirm-cancel[\s\S]*?>\s*Cancel\s*<\/button>/);
});

test('media card renders explicit unavailable indicators when thumbnail or lightbox media fails to load', () => {
  const card: InteractiveMediaCard = {
    kind: 'media',
    title: 'Broken proof check',
    items: [
      {
        kind: 'image',
        label: 'Missing screenshot',
        runId: 'run-2658',
        artifactPath: 'artifacts/missing.png',
      },
      {
        kind: 'video',
        label: 'Missing clip',
        runId: 'run-2658',
        artifactPath: 'artifacts/missing.mp4',
      },
    ],
  };

  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.resolveArtifactUrl = (item) => `/fixture/${item.artifactPath}`;
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  assert.doesNotMatch(litText(el.render()), /interactive-media-unavailable/);
  Reflect.get(el, 'markMediaFailed').call(el, 'run-2658:artifacts/missing.png:0');
  const failedStripMarkup = litText(el.render());
  assert.match(failedStripMarkup, /interactive-media-unavailable/);
  assert.match(failedStripMarkup, /Media unavailable/);
  // Image element stays mounted under the overlay so reconnect retries can recover it.
  assert.match(failedStripMarkup, /<img\b/);
  Reflect.get(el, 'clearMediaFailed').call(el, 'run-2658:artifacts/missing.png:0');
  assert.doesNotMatch(litText(el.render()), /interactive-media-unavailable/);

  Reflect.get(el, 'openLightbox').call(el, card.items[1], undefined, null);
  assert.doesNotMatch(litText(el.render()), /interactive-media-lightbox-error/);
  Reflect.set(el, 'lightboxMediaFailed', true);
  const failedLightboxMarkup = litText(el.render());
  assert.match(failedLightboxMarkup, /interactive-media-lightbox-error/);
  assert.match(failedLightboxMarkup, /Media artifact unavailable/);
  assert.match(failedLightboxMarkup, /<video\b/);
  Reflect.set(el, 'lightboxMediaFailed', false);
  assert.doesNotMatch(litText(el.render()), /interactive-media-lightbox-error/);

  // Without a custom resolver, gatewayMediaSrc / gatewayVideoSrc receive explicit onError callbacks
  // so fetch/grant failures flip the UI into the unavailable state even when DOM `error` never fires,
  // while keeping the underlying element mounted so reconnect recovery still runs.
  const authEl = new NativeInteractiveCardElement();
  authEl.card = card;
  Reflect.get(authEl, 'willUpdate').call(authEl, new Map([['card', undefined]]));
  const findDirectiveErrorCallbacks = (
    value: unknown,
    out: Array<() => void> = [],
  ): Array<() => void> => {
    if (!value || typeof value !== 'object') return out;
    if (Array.isArray(value)) {
      for (const entry of value) findDirectiveErrorCallbacks(entry, out);
      return out;
    }
    const record = value as Record<string, unknown>;
    if ('_$litDirective$' in record && Array.isArray(record.values)) {
      const maybeCb = record.values[2];
      if (typeof maybeCb === 'function') out.push(maybeCb as () => void);
      return out;
    }
    if ('values' in record && Array.isArray(record.values)) {
      for (const entry of record.values) findDirectiveErrorCallbacks(entry, out);
    }
    return out;
  };
  const stripCallbacks = findDirectiveErrorCallbacks(authEl.render());
  assert.equal(stripCallbacks.length, 1);
  stripCallbacks[0]!();
  assert.match(litText(authEl.render()), /interactive-media-unavailable/);
  // Strip directive remains mounted after failure so reconnect retries can fire.
  assert.equal(findDirectiveErrorCallbacks(authEl.render()).length, 1);

  Reflect.get(authEl, 'openLightbox').call(authEl, card.items[1], undefined, null);
  const lightboxCallbacks = findDirectiveErrorCallbacks(authEl.render());
  assert.equal(lightboxCallbacks.length, 2);
  lightboxCallbacks[1]!();
  assert.match(litText(authEl.render()), /interactive-media-lightbox-error/);
  assert.equal(findDirectiveErrorCallbacks(authEl.render()).length, 2);
});

test('visual card renders visual-card-viewer, stays visible after supersede/send, and collapses on dismiss', async () => {
  const card: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-1',
    title: 'Pipeline Diagram',
    summary: 'Interactive visual architecture explainer.',
    html: '<div id="root"><p>Hello</p></div>',
    height: 360,
    annotatable: true,
  };

  const replies: Array<{ replyText: string; summary: string }> = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.cardKey = 'local:s1:99:0';
  el.onSubmitReply = async (detail) => {
    replies.push({ replyText: detail.replyText, summary: detail.summary });
    return { status: 'submitted' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  assert.match(litText(el.render()), /<visual-card-viewer/);

  // Visual card stays visible even when a later turn supersedes it.
  el.superseded = true;
  assert.match(litText(el.render()), /<visual-card-viewer/);

  // Submitting annotations routes through onSubmitReply and keeps the visual viewer mounted.
  const ok = await Reflect.get(el, 'emitSubmit').call(el, {
    card,
    replyText: 'Visual feedback — Pipeline Diagram\n\n1. `#root` (div)\n   Note: Clarify step 2',
    summary: '1 annotation',
  });
  assert.equal(ok, true);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.replyText, /Visual feedback — Pipeline Diagram/);
  assert.match(litText(el.render()), /<visual-card-viewer/);

  // Queued visual feedback cannot be dismissed until reconciled.
  el.receipt = { phase: 'queued', commandId: 'cmd-q-vis', summary: '1 annotation' };
  Reflect.get(el, 'dismiss').call(el, card);
  assert.match(litText(el.render()), /<visual-card-viewer/);

  // Explicit Dismiss once reconciled collapses to compact dismissed state.
  el.receipt = { phase: 'submitted', summary: '1 annotation' };
  Reflect.get(el, 'dismiss').call(el, card);
  assert.match(litText(el.render()), /Dismissed/);
  assert.doesNotMatch(litText(el.render()), /<visual-card-viewer/);
});
