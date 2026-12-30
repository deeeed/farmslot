import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { NativeInteractiveCard } from '@farmslot/protocol';

import { litBinding } from '../../../testing/lit-text.js';

mock.module('../../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('../../shared/sleek-select.js', { namedExports: {} });
mock.module('../client-setting-card.js', { namedExports: {} });

const { NativeInteractiveCardElement } = await import('../native-interactive-card.js');

const CHOICE: NativeInteractiveCard = {
  kind: 'choice',
  title: 'Track',
  questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }] }],
};
const DISPATCH: NativeInteractiveCard = {
  kind: 'dispatch',
  title: 'Run it',
  project: 'demo-web',
  task: 'BUG-1',
  flow: 'fix-bug',
};
const GATE: NativeInteractiveCard = {
  kind: 'review-gate',
  title: 'Review',
  runId: 'run-1',
  actions: [
    { id: 'reject', label: 'Reject', tone: 'danger' },
    { id: 'approve', label: 'Approve', tone: 'primary' },
  ],
};
const CONFIRM: NativeInteractiveCard = {
  kind: 'confirm',
  title: 'Restart',
  allowEdit: true,
  confirmLabel: 'Restart now',
};

function mount(card: NativeInteractiveCard) {
  const sent: string[] = [];
  const dispatched: unknown[] = [];
  const el = new NativeInteractiveCardElement();
  el.card = card;
  el.discoverModels = false;
  el.onSubmitReply = (detail) => {
    sent.push(detail.summary);
    return { status: 'submitted' };
  };
  el.onDispatch = async (params) => {
    dispatched.push(params);
    return { runId: 'run-9' };
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));
  const press = (init: Partial<KeyboardEvent> = {}): boolean => {
    let prevented = false;
    const onKeydown = litBinding(el.render(), '@keydown=');
    if (typeof onKeydown === 'function') {
      onKeydown({ key: 'Enter', preventDefault: () => (prevented = true), ...init });
    }
    return prevented;
  };
  const answer = (value: string) => {
    assert.ok(card.kind === 'choice');
    el.updateCustomInput(card.questions[0]!, value);
  };
  return { el, sent, dispatched, press, answer };
}

for (const [name, init] of [
  ['Enter', {}],
  ['Cmd+Enter', { metaKey: true }],
  ['Ctrl+Enter', { ctrlKey: true }],
] as const) {
  test(`${name} in a card input runs the primary action once`, () => {
    const choice = mount(CHOICE);
    choice.answer('Beta ring');
    assert.equal(choice.press(init), true);
    assert.equal(choice.press(init), false, 'a second press while sending is ignored');
    assert.equal(choice.sent.length, 1);
    assert.match(choice.sent[0]!, /Beta ring/);

    const dispatch = mount(DISPATCH);
    assert.equal(dispatch.press(init), true);
    assert.equal(dispatch.sent.length, 1);
    assert.equal(
      dispatch.dispatched.length,
      0,
      'Enter confirms in chat, never dispatches directly',
    );

    const gate = mount(GATE);
    gate.el.gateNote = 'looks good';
    assert.equal(gate.press(init), true);
    assert.deepEqual(gate.sent, ['Approve · looks good']);

    const confirm = mount(CONFIRM);
    confirm.el.confirmNote = 'after lunch';
    assert.equal(confirm.press(init), true);
    assert.deepEqual(confirm.sent, ['Confirm · Restart now · after lunch']);
  });
}

test('other keys, Shift/Alt+Enter and IME commits do not submit', () => {
  for (const card of [CHOICE, DISPATCH, GATE, CONFIRM]) {
    const mounted = mount(card);
    if (card.kind === 'choice') mounted.answer('Beta');
    for (const init of [
      { key: 'a' },
      { shiftKey: true },
      { altKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      assert.equal(mounted.press(init), false, `${card.kind} ${JSON.stringify(init)}`);
    }
    assert.deepEqual(mounted.sent, []);
  }
});

test('a card whose primary action is disabled ignores Enter', () => {
  const unanswered = mount(CHOICE);
  assert.equal(unanswered.press(), false);
  unanswered.answer('   ');
  assert.equal(unanswered.press(), false);
  assert.deepEqual(unanswered.sent, []);

  for (const card of [CHOICE, DISPATCH, GATE, CONFIRM]) {
    for (const flag of ['disabled', 'submitting', 'dispatching'] as const) {
      const mounted = mount(card);
      if (card.kind === 'choice') mounted.answer('Beta');
      mounted.el[flag] = true;
      assert.equal(mounted.press({ metaKey: true }), false, `${card.kind} ${flag}`);
      assert.deepEqual(mounted.sent, []);
    }
  }
});

test('a review gate without a primary action never picks one on Enter', () => {
  assert.ok(GATE.kind === 'review-gate');
  const gate = mount({ ...GATE, actions: [GATE.actions[0]!] });
  assert.equal(gate.press(), false);
  assert.deepEqual(gate.sent, []);
});
