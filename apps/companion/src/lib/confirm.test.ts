import assert from 'node:assert/strict';
import test from 'node:test';

import { type ConfirmButton, confirmController, createConfirmController } from './confirm';
import { confirmAction } from './feedback';

test('a destructive choice runs its callback once and resolves with its button', async () => {
  const confirms = createConfirmController();
  const pressed: string[] = [];
  const archive: ConfirmButton = {
    text: 'Archive',
    style: 'destructive',
    onPress: () => pressed.push('archive'),
  };
  const result = confirms.request({
    title: 'Archive run?',
    buttons: [{ text: 'Cancel', style: 'cancel', onPress: () => pressed.push('cancel') }, archive],
  });
  const open = confirms.getSnapshot();
  assert.equal(open?.title, 'Archive run?');
  assert.equal(open?.dismissible, true);
  confirms.choose(open.id, 1);
  confirms.choose(open.id, 1);
  confirms.cancel(open.id);
  assert.equal(confirms.getSnapshot()?.closing, true, 'the sheet slides out before the next one');
  assert.equal(await result, archive);
  assert.deepEqual(pressed, ['archive'], 'a second tap while closing does nothing');
  confirms.finish(open.id);
  assert.equal(confirms.getSnapshot(), null);
});

test('a backdrop or Back dismissal counts as the cancel button', async () => {
  const confirms = createConfirmController();
  const pressed: string[] = [];
  const result = confirms.request({
    title: 'Pair with this gateway?',
    buttons: [
      { text: 'Pair', onPress: () => pressed.push('pair') },
      { text: 'Cancel', style: 'cancel', onPress: () => pressed.push('cancel') },
    ],
  });
  confirms.cancel(confirms.getSnapshot()!.id);
  assert.equal((await result)?.text, 'Cancel');
  assert.deepEqual(pressed, ['cancel']);
});

test('a choice without a cancel button cannot be dismissed', () => {
  const confirms = createConfirmController();
  let pressed = 0;
  void confirms.request({
    title: 'Choose',
    buttons: [
      { text: 'Keep', onPress: () => pressed++ },
      { text: 'Discard', onPress: () => pressed++ },
    ],
  });
  const open = confirms.getSnapshot()!;
  assert.equal(open.dismissible, false);
  confirms.cancel(open.id);
  assert.equal(confirms.getSnapshot()?.closing, false);
  assert.equal(pressed, 0);
});

test('a lone-button notice defaults to OK and a dismissal closes it without a pick', async () => {
  const confirms = createConfirmController();
  const result = confirms.request({ title: 'Voice unavailable', message: 'Pending instruction' });
  const open = confirms.getSnapshot()!;
  assert.deepEqual(open.buttons, [{ text: 'OK' }]);
  assert.equal(open.dismissible, true);
  confirms.cancel(open.id);
  assert.equal(await result, null);
});

test('a lone button that acts needs an explicit press', () => {
  const confirms = createConfirmController();
  let deleted = 0;
  void confirms.request({
    title: 'Delete?',
    buttons: [{ text: 'Delete', style: 'destructive', onPress: () => deleted++ }],
  });
  const open = confirms.getSnapshot()!;
  assert.equal(open.dismissible, false);
  confirms.cancel(open.id);
  assert.equal(confirms.back(), true, 'Back is spent on the open sheet');
  assert.equal(confirms.getSnapshot()?.closing, false);
  assert.equal(deleted, 0);
});

test('an explicit dismissible: false keeps a prompt with a cancel button up', () => {
  const confirms = createConfirmController();
  let cancelled = 0;
  void confirms.request({
    title: 'Pair with this gateway?',
    buttons: [{ text: 'Cancel', style: 'cancel', onPress: () => cancelled++ }, { text: 'Pair' }],
    dismissible: false,
  });
  const open = confirms.getSnapshot()!;
  assert.equal(open.dismissible, false);
  confirms.cancel(open.id);
  confirms.back();
  assert.equal(cancelled, 0);
  confirms.choose(open.id, 0);
  assert.equal(cancelled, 1, 'the button itself still answers');
});

test('Android Back dismisses an open confirmation, and passes through when none is up', async () => {
  const confirms = createConfirmController();
  assert.equal(confirms.back(), false);
  const result = confirms.request({
    title: 'Archive?',
    buttons: [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Archive', style: 'destructive' },
    ],
  });
  assert.equal(confirms.back(), true);
  assert.equal((await result)?.text, 'Cancel');
  assert.equal(confirms.back(), true, 'still spent while the sheet slides out');
});

test('concurrent requests wait their turn instead of replacing the open one', async () => {
  const confirms = createConfirmController();
  const first = confirms.request({ title: 'First', buttons: [{ text: 'A' }, { text: 'B' }] });
  const second = confirms.request({ title: 'Second', buttons: [{ text: 'C' }, { text: 'D' }] });
  const open = confirms.getSnapshot()!;
  assert.equal(open.title, 'First');
  confirms.choose(open.id + 1, 0);
  assert.equal(confirms.getSnapshot()?.closing, false, 'a queued request cannot be answered early');
  confirms.choose(open.id, 1);
  assert.equal(confirms.getSnapshot()?.title, 'First', 'the next waits for the sheet to leave');
  confirms.finish(open.id);
  const next = confirms.getSnapshot()!;
  assert.equal(next.title, 'Second');
  confirms.choose(next.id, 0);
  confirms.finish(next.id);
  assert.equal((await first)?.text, 'B');
  assert.equal((await second)?.text, 'C');
  assert.equal(confirms.getSnapshot(), null);
});

test('reset drops every request without running a button', async () => {
  const confirms = createConfirmController();
  let pressed = 0;
  const button = { text: 'Go', onPress: () => pressed++ };
  const first = confirms.request({ title: 'One', buttons: [button] });
  const second = confirms.request({ title: 'Two', buttons: [button] });
  confirms.reset();
  assert.equal(confirms.getSnapshot(), null);
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(pressed, 0);
});

test('confirmAction resolves true only for the confirm button', async () => {
  const confirmed = confirmAction({ title: 'Delete?', confirmText: 'Delete', destructive: true });
  const open = confirmController.getSnapshot()!;
  assert.deepEqual(
    open.buttons.map(({ text, style }) => [text, style]),
    [
      ['Cancel', 'cancel'],
      ['Delete', 'destructive'],
    ],
  );
  confirmController.choose(open.id, 1);
  confirmController.finish(open.id);
  assert.equal(await confirmed, true);

  const declined = confirmAction({ title: 'Delete?', confirmText: 'Delete' });
  const again = confirmController.getSnapshot()!;
  confirmController.cancel(again.id);
  confirmController.finish(again.id);
  assert.equal(await declined, false);
});
