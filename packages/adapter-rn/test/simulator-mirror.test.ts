// The PNGs are captures of real Device Hub windows and of the simulator behind them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import { PNG } from 'pngjs';

import { mirrorState, type RgbaImage } from '../src/simulator-mirror.js';

const image = (name: string): RgbaImage =>
  PNG.sync.read(
    fs.readFileSync(new URL(`./fixtures/simulator-mirror/${name}.png`, import.meta.url)),
  );
const screen = image('screen-text');

test('recognizes a window that shows the simulator screen', () => {
  assert.equal(mirrorState(image('window-live-text'), screen), 'live');
});

for (const name of ['window-connecting', 'window-black', 'window-stopped'])
  test(`rejects ${name}`, () => {
    assert.equal(mirrorState(image(name), screen), 'dead');
  });

test('rejects a window that shows another screen', () => {
  const { width, height, data } = screen;
  const flipped = new Uint8ClampedArray(data.length);
  for (let y = 0; y < height; y += 1)
    flipped.set(data.subarray(y * width * 4, (y + 1) * width * 4), (height - 1 - y) * width * 4);
  assert.equal(mirrorState(image('window-live-text'), { width, height, data: flipped }), 'dead');
});

for (const [name, bottom] of [
  ['the whole list', 434],
  ['one part of the list', 290],
] as const)
  test(`does not trust a frozen window that lacks ${name}`, () => {
    const window = image('window-live-text');
    for (let y = 240; y < bottom; y += 1)
      for (let x = 48; x < 219; x += 1)
        window.data.set([242, 242, 248, 255], (y * window.width + x) * 4);
    assert.equal(mirrorState(window, screen), 'unclear');
  });

test('does not trust a frozen window that still shows a list the simulator no longer has', () => {
  const { width, height, data } = image('screen-text');
  data.fill(242, 217 * width * 4, 455 * width * 4);
  assert.equal(mirrorState(image('window-live-text'), { width, height, data }), 'unclear');
});

for (const [name, [left, top, across, down]] of [
  ['footer block', [0, 325, 1206, 2297]],
  ['full-height panel', [52, 0, 1102, 2622]],
  ['centered panel', [303, 711, 600, 1200]],
] as const)
  test(`does not judge a full-size screen with only a plain ${name}`, () => {
    const [width, height] = [1206, 2622];
    const data = new Uint8ClampedArray(width * height * 4).fill(20);
    for (let y = top; y < top + down; y += 1)
      data.fill(245, (y * width + left) * 4, (y * width + left + across) * 4);
    for (let at = 3; at < data.length; at += 4) data[at] = 255;
    for (const window of ['window-connecting', 'window-stopped', 'window-live-text'])
      assert.equal(mirrorState(image(window), { data, width, height }), 'unclear');
  });

test('does not judge a rotated screen', () => {
  const rotated = { ...screen, width: screen.height, height: screen.width };
  assert.equal(mirrorState(image('window-live-text'), rotated), 'unclear');
});
