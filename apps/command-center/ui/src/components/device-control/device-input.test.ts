import assert from 'node:assert/strict';
import test from 'node:test';

import { DEVICE_INPUT_TEXT_MAX, type DeviceInputEvent } from '@farmslot/protocol';

import {
  DeviceGestures,
  DeviceInputPump,
  deviceKeyEvent,
  splitDeviceText,
  wheelPixels,
} from './device-input.js';

const move = (u: number, pointerId = 0): DeviceInputEvent => ({
  type: 'touch',
  phase: 'move',
  pointerId,
  u,
  v: 0.5,
});
const touch = (phase: 'down' | 'up', u: number): DeviceInputEvent => ({
  type: 'touch',
  phase,
  pointerId: 0,
  u,
  v: 0.5,
});

/** A slow device: each packet is answered only when the test says so. */
function slowDevice() {
  const sent: DeviceInputEvent[] = [];
  const errors: unknown[] = [];
  const answers: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const pump = new DeviceInputPump(
    (event) => {
      sent.push(event);
      return new Promise<void>((resolve, reject) => answers.push({ resolve, reject }));
    },
    (error) => errors.push(error),
  );
  const settle = async (error?: Error) => {
    for (const answer of answers.splice(0)) {
      if (error) answer.reject(error);
      else answer.resolve();
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { pump, sent, errors, settle };
}

test('moves coalesce to the latest while a packet is in flight; down and up are never dropped', async () => {
  const { pump, sent, settle } = slowDevice();
  pump.push(touch('down', 0.1));
  for (const u of [0.2, 0.3, 0.4]) pump.push(move(u));
  assert.deepEqual(sent, [touch('down', 0.1)]);
  await settle();
  assert.deepEqual(sent.at(-1), move(0.4));
  pump.push(move(0.5));
  pump.push(touch('up', 0.6));
  assert.deepEqual(sent, [touch('down', 0.1), move(0.4), touch('up', 0.6)]);
});

test('a waiting move of another finger is sent before the next event, in order', () => {
  const { pump, sent } = slowDevice();
  pump.push(touch('down', 0.1));
  pump.push(move(0.2, 0));
  pump.push(move(0.9, 1));
  pump.push({ type: 'key', key: 'enter' });
  assert.deepEqual(sent, [
    touch('down', 0.1),
    move(0.2, 0),
    move(0.9, 1),
    { type: 'key', key: 'enter' },
  ]);
});

test('waiting scrolls add up, and clearing drops what was not sent', async () => {
  const { pump, sent, settle } = slowDevice();
  const scroll = (dy: number): DeviceInputEvent => ({ type: 'scroll', u: 0.5, v: 0.5, dx: 0, dy });
  for (const dy of [10, 20, 30]) pump.push(scroll(dy));
  await settle();
  assert.deepEqual(sent, [scroll(10), scroll(50)]);
  pump.push(scroll(5));
  pump.clear();
  await settle();
  assert.equal(sent.length, 2);
});

test('a refused packet reports once and does not stop later input', async () => {
  const { pump, sent, errors, settle } = slowDevice();
  pump.push(touch('down', 0.1));
  await settle(new Error('no'));
  assert.equal(errors.length, 1);
  pump.push(touch('up', 0.1));
  assert.equal(sent.length, 2);
});

test('gestures ignore the letterbox, keep the last point and lift every finger', () => {
  const gestures = new DeviceGestures();
  assert.equal(gestures.down(70, null), null);
  assert.deepEqual(gestures.down(71, { u: 0.2, v: 0.3 }), {
    type: 'touch',
    phase: 'down',
    pointerId: 0,
    u: 0.2,
    v: 0.3,
  });
  assert.equal(gestures.down(72, { u: 0.6, v: 0.6 })?.pointerId, 1);
  assert.equal(gestures.move(71, null), null);
  assert.deepEqual(gestures.up(71, null), {
    type: 'touch',
    phase: 'up',
    pointerId: 0,
    u: 0.2,
    v: 0.3,
  });
  assert.deepEqual(
    gestures.cancelAll().map((event) => [event.phase, event.pointerId]),
    [['cancel', 1]],
  );
  assert.equal(gestures.pressed, false);
  assert.equal(gestures.up(72, { u: 0, v: 0 }), null);
});

test('iOS takes one finger', () => {
  const gestures = new DeviceGestures(1);
  assert.ok(gestures.down(1, { u: 0, v: 0 }));
  assert.equal(gestures.down(2, { u: 1, v: 1 }), null);
});

test('keys: text, named keys, and the ones that stay with the browser', () => {
  const press = (key: string, extra = {}) =>
    deviceKeyEvent({
      key,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      ...extra,
    });
  assert.deepEqual(press('A', { shiftKey: true }), { type: 'text', text: 'A' });
  assert.deepEqual(press('ArrowLeft'), { type: 'key', key: 'left' });
  assert.deepEqual(press('Tab'), { type: 'key', key: 'tab' });
  assert.equal(press('Tab', { shiftKey: true }), null);
  assert.equal(press('r', { metaKey: true }), null);
  assert.equal(press('a', { isComposing: true }), null);
  assert.equal(press('F5'), null);
});

test('long text splits on whole characters', () => {
  const text = `${'a'.repeat(DEVICE_INPUT_TEXT_MAX - 1)}🙂b`;
  const parts = splitDeviceText(text);
  assert.equal(parts.join(''), text);
  assert.deepEqual(
    parts.map((part) => part.length),
    [DEVICE_INPUT_TEXT_MAX - 1, 3],
  );
});

test('wheel distance is in pixels for every delta mode', () => {
  assert.deepEqual(wheelPixels({ deltaX: 1, deltaY: 3, deltaMode: 0 }, 800), { dx: 1, dy: 3 });
  assert.deepEqual(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 800), { dx: 0, dy: 48 });
  assert.deepEqual(wheelPixels({ deltaX: 0, deltaY: -1, deltaMode: 2 }, 800), { dx: 0, dy: -800 });
});
