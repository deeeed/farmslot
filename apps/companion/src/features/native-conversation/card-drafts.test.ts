import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, type Ref, useImperativeHandle, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import type {
  InteractiveCardReceipt,
  NativeInteractiveCard as InteractiveCard,
  NativeSessionEvent,
} from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  value?: string;
  accessibilityState?: { selected?: boolean };
  onPress?: () => void;
  onChangeText?: (text: string) => void;
}

/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
function Primitive({ children, ...rest }: PrimitiveProps) {
  const { testID } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, rest);
    return () => void shown.delete(testID);
  });
  return React.createElement('div', {}, children);
}
const primitives = {
  Modal: Primitive,
  Pressable: Primitive,
  ScrollView: Primitive,
  StyleSheet: { create: (styles: unknown) => styles },
  Text: Primitive,
  TextInput: Primitive,
  View: Primitive,
};
mock.module('react-native', { namedExports: primitives });
let postToCard: ((data: string) => void) | undefined;
/** The last script the card on screen ran in its page. */
let injected = '';
interface WebViewProps {
  ref?: Ref<{ injectJavaScript: (script: string) => void }>;
  onMessage: (event: unknown) => void;
}
mock.module('react-native-webview', {
  namedExports: {
    WebView: ({ ref, onMessage }: WebViewProps) => {
      useImperativeHandle(ref, () => ({ injectJavaScript: (script) => (injected = script) }));
      postToCard = (data) => onMessage({ nativeEvent: { data } });
      return null;
    },
  },
});
mock.module('../../components/VoiceTextInput', { namedExports: { VoiceTextInput: Primitive } });
mock.module('../../components/ArtifactImage', { namedExports: { ArtifactImage: () => null } });
mock.module('./components/ClientSettingCard', { namedExports: { ClientSettingCard: () => null } });
let picker: { model: ReviewDispatchViewModel; onChange: () => void } | undefined;
mock.module('../review-dispatch/ReviewDispatchPicker', {
  namedExports: {
    ReviewDispatchPicker: (props: NonNullable<typeof picker>) => {
      picker = props;
      return null;
    },
  },
});

const element = (testID: string) => {
  const found = shown.get(testID);
  assert.ok(found, `${testID} is on screen`);
  return found;
};
const press = (testID: string) =>
  act(async () => {
    if (!element(testID).disabled) element(testID).onPress?.();
    await setImmediate();
  });
const type = (testID: string, text: string) =>
  act(async () => element(testID).onChangeText?.(text));

type Outcome =
  | { status: 'submitted' | 'failed' }
  | {
      status: 'queued';
      commandId: string;
      delivered: Promise<boolean>;
    };
type Submit = (reply: string, summary: string) => Promise<Outcome>;

/** One card in a transcript whose list can take its cell away and bring it back. */
async function mountCard(t: TestContext, card: InteractiveCard, submit?: Submit) {
  const { NativeInteractiveCard } = await import('./components/NativeInteractiveCard');
  const { CardDraftsProvider, useCardDrafts } = await import('./card-drafts');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });
  let receipt: InteractiveCardReceipt | undefined;
  const Transcript = ({ scope, visible }: { scope: string; visible: boolean }) =>
    React.createElement(
      CardDraftsProvider,
      { value: useCardDrafts(scope) },
      visible
        ? React.createElement(NativeInteractiveCard, {
            key: 'k',
            card,
            cardKey: 'k',
            onSubmitReply: submit,
            receipt,
          })
        : null,
    );
  const render = (visible: boolean, scope = 'node:session') =>
    act(async () => root.render(React.createElement(Transcript, { scope, visible })));
  await render(true);
  return {
    container,
    render,
    settle: (next: InteractiveCardReceipt) => {
      receipt = next;
      return render(true);
    },
    /** Scrolls the card far away, so its cell is recycled, and back. */
    recycle: async () => {
      await render(false);
      assert.equal(shown.size, 0);
      await render(true);
    },
  };
}

const choice: InteractiveCard = {
  kind: 'choice',
  title: 'Release',
  questions: [
    { id: 'track', prompt: 'Track', options: [{ label: 'Canary' }, { label: 'Fleet' }] },
    {
      id: 'hosts',
      prompt: 'Hosts',
      multiSelect: true,
      options: [{ label: 'mini' }, { label: 'macpro' }],
    },
    { id: 'when', prompt: 'When', options: [{ label: 'Now' }] },
  ],
};
const option = (question: number, label: string) =>
  `companion-interactive-option-k-${question}-${label}`;
const selected = (question: number, label: string) =>
  element(option(question, label)).accessibilityState?.selected;

async function answerChoice() {
  await press(option(0, 'Fleet'));
  await press(option(1, 'mini'));
  await press(option(1, 'macpro'));
  await type('companion-interactive-custom-k-2', 'Tonight');
}

test('choice answers survive a recycled cell and a briefly unknown session', async (t) => {
  const card = await mountCard(t, choice);
  await answerChoice();
  await card.recycle();
  await card.render(true, ':');
  await card.render(true);
  assert.equal(selected(0, 'Fleet'), true);
  assert.equal(selected(1, 'mini'), true);
  assert.equal(selected(1, 'macpro'), true);
  assert.equal(element('companion-interactive-custom-k-2').value, 'Tonight');
  assert.equal(element('companion-interactive-submit-k').disabled, false);
});

test('another session starts with no answers', async (t) => {
  const card = await mountCard(t, choice);
  await answerChoice();
  await card.render(true, 'node:other');
  assert.equal(selected(0, 'Fleet'), false);
  assert.equal(element('companion-interactive-custom-k-2').value, '');
});

test('a send stays locked across a recycled cell, and clears the answers once sent', async (t) => {
  const sends: Array<{ reply: string; settle: (status: 'submitted' | 'failed') => void }> = [];
  const card = await mountCard(
    t,
    choice,
    (reply) =>
      new Promise((resolve) => sends.push({ reply, settle: (status) => resolve({ status }) })),
  );
  await answerChoice();
  await press('companion-interactive-submit-k');
  await card.recycle();
  assert.equal(element('companion-interactive-submit-k').disabled, true, 'still sending');

  await act(async () => sends[0]!.settle('failed'));
  assert.equal(selected(0, 'Fleet'), true, 'a failed send keeps the answers');
  await press('companion-interactive-submit-k');
  assert.equal(sends.length, 2);
  assert.match(sends[1]!.reply, /Fleet/);

  await card.render(false);
  await act(async () => sends[1]!.settle('submitted'));
  await card.render(true);
  assert.equal(selected(0, 'Fleet'), false);
});

test('two presses before a render send once', async (t) => {
  let sends = 0;
  await mountCard(t, choice, () => {
    sends += 1;
    return new Promise(() => {});
  });
  await answerChoice();
  const submit = element('companion-interactive-submit-k');
  await act(async () => {
    submit.onPress?.();
    submit.onPress?.();
  });
  assert.equal(sends, 1);
});

test('dismissing a card clears its answers', async (t) => {
  const card = await mountCard(t, choice);
  await answerChoice();
  await press('companion-interactive-dismiss-k');
  await card.recycle();
  assert.equal(selected(0, 'Fleet'), false);
});

test('a dispatch card keeps its edited fields and its picked model', async (t) => {
  const card = await mountCard(t, {
    kind: 'dispatch',
    title: 'Run it',
    project: 'farm',
    task: 'T-1',
    flow: 'dev',
  });
  await type('companion-interactive-project-k', '');
  await type('companion-interactive-task-k', 'T-2');
  await type('companion-interactive-machine-k', 'mini');
  await type('companion-interactive-slot-k', 's1');
  await press('companion-interactive-flow-k-qa');
  assert.ok(picker);
  const { model, onChange } = picker;
  const row = model.rows[0]!.id;
  const runner = model.catalog.runners.find(({ id }) => id !== model.rows[0]!.selection.runner)!.id;
  await act(async () => {
    model.setRunner(row, runner);
    onChange();
  });
  await card.recycle();
  assert.equal(element('companion-interactive-project-k').value, '');
  assert.equal(element('companion-interactive-task-k').value, 'T-2');
  assert.equal(element('companion-interactive-machine-k').value, 'mini');
  assert.equal(element('companion-interactive-slot-k').value, 's1');
  assert.equal(element('companion-interactive-flow-k-qa').accessibilityState?.selected, true);
  assert.equal(picker.model.rows[0]!.selection.runner, runner);
});

test('a review-gate note survives a recycled cell', async (t) => {
  const gate = await mountCard(t, {
    kind: 'review-gate',
    title: 'Gate',
    runId: 'run-1',
    actions: [{ id: 'approve', label: 'Approve', tone: 'primary' }],
  });
  await type('companion-interactive-gate-note-k', 'Looks right');
  await gate.recycle();
  assert.equal(element('companion-interactive-gate-note-k').value, 'Looks right');
});

test('a confirm note survives a recycled cell', async (t) => {
  const confirm = await mountCard(t, { kind: 'confirm', title: 'Sure?', allowEdit: true });
  await type('companion-interactive-confirm-note-k', 'After lunch');
  await confirm.recycle();
  assert.equal(element('companion-interactive-confirm-note-k').value, 'After lunch');
});

const visual: InteractiveCard = {
  kind: 'visual',
  id: 'v',
  title: 'Mock',
  html: '<p>Hi</p>',
  annotatable: true,
};
const selectElement = (selector: string) =>
  act(async () =>
    postToCard?.(
      JSON.stringify({
        type: 'farmslot-visual:select',
        cardId: 'v',
        selector,
        tagName: 'P',
        textSnippet: 'Hi',
      }),
    ),
  );
async function pin(selector: string, note: string) {
  await selectElement(selector);
  await type('companion-visual-note-input-inline-k', note);
  await press('companion-visual-pin-inline-k');
}

test('a visual card keeps its pins, and drops only the sent ones', async (t) => {
  let settle: ((outcome: Outcome) => void) | undefined;
  const card = await mountCard(t, visual, () => new Promise((resolve) => (settle = resolve)));
  const text = () => card.container.textContent ?? '';
  await press('companion-visual-annotate-k');
  await selectElement('#a');
  await type('companion-visual-note-input-inline-k', 'Bigger');
  await card.recycle();
  assert.equal(element('companion-visual-note-input-inline-k').value, 'Bigger');
  await press('companion-visual-pin-inline-k');
  await press('companion-visual-send-inline-k');
  await card.recycle();
  await pin('#b', 'Bolder');
  assert.match(injected, /#a.*#b/);
  await act(async () => settle?.({ status: 'submitted' }));
  assert.match(text(), /Bolder/);
  assert.doesNotMatch(text(), /Bigger/);
  assert.match(injected, /#b/);
  assert.doesNotMatch(injected, /#a/, 'the page on screen drops the sent pin too');
});

test('queued pins stay until their own reply is delivered', async (t) => {
  let settle!: (delivered: boolean) => void;
  const card = await mountCard(t, visual, async () => ({
    status: 'queued',
    commandId: 'c',
    delivered: new Promise((resolve) => (settle = resolve)),
  }));
  const text = () => card.container.textContent ?? '';
  await press('companion-visual-annotate-k');
  await pin('#a', 'Bigger');
  await press('companion-visual-send-inline-k');
  // The receipt of an older reply says nothing about this one, on a new cell either.
  await card.settle({ phase: 'submitted', summary: 'older' });
  await card.recycle();
  assert.match(text(), /Bigger/);
  await act(async () => settle(false));
  assert.match(text(), /Bigger/, 'an undelivered reply gives its pins back');

  await press('companion-visual-send-inline-k');
  await card.render(false);
  await act(async () => settle(true));
  await card.render(true);
  assert.doesNotMatch(text(), /Bigger/, 'delivered while the card was away');
});

test('answers to a runner question survive a recycled cell', async (t) => {
  const { NativeRequestCard } = await import('./components/NativeRequestCard');
  const { CardDrafts, CardDraftsProvider } = await import('./card-drafts');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });
  const event: NativeSessionEvent = {
    sessionId: 's',
    generation: 'g',
    sequence: 1,
    at: '2026-12-31T00:00:00Z',
    type: 'question.requested',
    request: {
      id: 'q',
      title: 'Question',
      questions: [{ id: 'a', prompt: 'Which?', options: [{ label: 'One' }], multiSelect: false }],
    },
  };
  const drafts = new CardDrafts();
  const render = (visible: boolean) =>
    act(async () =>
      root.render(
        React.createElement(
          CardDraftsProvider,
          { value: drafts },
          visible
            ? React.createElement(NativeRequestCard, {
                event,
                disabled: false,
                attempted: false,
                respond: () => {},
              })
            : null,
        ),
      ),
    );
  await render(true);
  await type('companion-native-custom-answer-0', 'Neither');
  await render(false);
  await render(true);
  assert.equal(element('companion-native-custom-answer-0').value, 'Neither');
});
