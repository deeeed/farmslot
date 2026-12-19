import assert from 'node:assert/strict';
import test from 'node:test';

import { parseDeviceInputEvent } from './device-input-event.js';
import {
  requireAppId,
  requireCoordinates,
  requireDeepLink,
  shellQuote,
} from './device-tool-values.js';

const refusal = { code: 'INPUT_INVALID' };

test('values that reach adb shell match a strict grammar and are quoted', () => {
  assert.equal(shellQuote("a'b $(id)"), `'a'\\''b $(id)'`);
  assert.equal(requireAppId('android', 'com.example.app_1'), 'com.example.app_1');
  assert.equal(requireAppId('ios', 'com.example.app-dev'), 'com.example.app-dev');
  for (const bad of ['com', 'com.a;id', '-r.a', 'com.a b', 'com.a\n']) {
    assert.throws(() => requireAppId('android', bad), refusal, bad);
    assert.throws(() => requireAppId('ios', bad), refusal, bad);
  }
});

test('a refused deep link is never echoed', () => {
  assert.equal(requireDeepLink('android', 'app://open/x?t=1'), 'app://open/x?t=1');
  assert.equal(requireDeepLink('ios', 'app://open?a=1&b=2'), 'app://open?a=1&b=2');
  for (const tail of ['&b', ';id', '$x', '`id`', '|x', '<x', '>x', "'", '"', ' x', '\nx']) {
    const url = `app://secret-host/${tail}`;
    assert.throws(
      () => requireDeepLink('android', url),
      (error: Error) => /^INPUT_INVALID/.test(error.message) && !error.message.includes('secret'),
      tail,
    );
  }
  assert.throws(() => requireDeepLink('ios', '-flag'), refusal);
});

test('coordinates are bounded and never use an exponent', () => {
  assert.deepEqual(requireCoordinates(48.85, -0.0000001), { lat: '48.850000', lon: '-0.000000' });
  assert.throws(() => requireCoordinates(90.1, 0), refusal);
  assert.throws(() => requireCoordinates(0, Number.NaN), refusal);
});

test('input events are validated before they reach a device', () => {
  const touch = { type: 'touch', phase: 'down', pointerId: 0, u: 0, v: 0.999 };
  assert.deepEqual(parseDeviceInputEvent({ ...touch, extra: 1 }), touch);
  const bad: unknown[] = [
    null,
    { ...touch, u: 1 },
    { ...touch, v: -0.1 },
    { ...touch, u: '0' },
    { ...touch, phase: 'hover' },
    { ...touch, pointerId: 10 },
    { ...touch, pointerId: 0.5 },
    { type: 'scroll', u: 0, v: 0, dx: Number.POSITIVE_INFINITY, dy: 0 },
    { type: 'key', key: 'power' },
    { type: 'text', text: '' },
    { type: 'text', text: 'x'.repeat(301) },
    { type: 'shell' },
  ];
  for (const event of bad) assert.throws(() => parseDeviceInputEvent(event), refusal);
});
