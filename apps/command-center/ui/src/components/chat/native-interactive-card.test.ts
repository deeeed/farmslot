import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  InteractiveChoiceCard,
  InteractiveDispatchCard,
  InteractiveNavigateCard,
  RunCreateParams,
} from '@farmslot/protocol';
import { createReviewDispatchCatalog } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

mock.module('../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('../shared/sleek-select.js', { namedExports: {} });

const {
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
  assert.match(dispatchedMarkup, /#runs\?run=run-2658/);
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
  assert.match(uncertainMarkup, /href="#runs"/);
  assert.match(uncertainMarkup, /Dispatch status unknown — check Runs before retrying/);
  assert.doesNotMatch(uncertainMarkup, /Dispatch now/);
});
