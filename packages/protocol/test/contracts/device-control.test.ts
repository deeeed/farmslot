import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DeviceControlRefusal,
  deviceControlRefusalDetails,
  fractionToIndex,
  pointerToVideoFraction,
  redactDeepLink,
} from '../../src/contracts/device-control.js';

test('refusal details survive a socket, and anything else is not a reason', () => {
  const details = { untrustedReason: 'ax_frame_mismatch' };
  const sent = new DeviceControlRefusal('GEOMETRY_UNTRUSTED', 'x', details);
  const wire: unknown = JSON.parse(JSON.stringify({ details: sent.details }));
  assert.deepEqual(deviceControlRefusalDetails(Object.assign(new Error('x'), wire)), details);
  for (const other of [
    undefined,
    null,
    'text',
    {},
    { untrustedReason: 3 },
    { untrustedReason: '' },
  ])
    assert.equal(
      deviceControlRefusalDetails(Object.assign(new Error('x'), { details: other })),
      undefined,
    );
  assert.equal(deviceControlRefusalDetails(details), undefined);
});

const portrait = { videoWidth: 500, videoHeight: 1000 };
const landscape = { videoWidth: 1000, videoHeight: 500 };
const box = { left: 10, top: 20, width: 400, height: 400 };

test('corners map to the first and last index in both orientations, bars are rejected', () => {
  // Portrait in a square box: 200 px wide video with 100 px bars on each side.
  const at = (clientX: number, clientY: number, video = portrait) =>
    pointerToVideoFraction({ clientX, clientY, box, ...video });
  const index = (point: { u: number; v: number } | null, w: number, h: number) =>
    point && [fractionToIndex(point.u, w), fractionToIndex(point.v, h)];
  assert.deepEqual(index(at(110, 20), 500, 1000), [0, 0]);
  assert.deepEqual(index(at(309.99, 20), 500, 1000), [499, 0]);
  assert.deepEqual(index(at(110, 419.99), 500, 1000), [0, 999]);
  assert.deepEqual(index(at(309.99, 419.99), 500, 1000), [499, 999]);
  assert.equal(at(109.9, 200), null);
  assert.equal(at(310, 200), null);
  assert.deepEqual(index(at(10, 120, landscape), 1000, 500), [0, 0]);
  assert.deepEqual(index(at(409.99, 319.99, landscape), 1000, 500), [999, 499]);
  assert.equal(at(200, 119.9, landscape), null);
  assert.equal(at(200, 320, landscape), null);
  assert.equal(at(200, 200, { videoWidth: 0, videoHeight: 0 }), null);
});

test('an index never reaches the size, whatever fraction arrives', () => {
  assert.equal(fractionToIndex(1, 1080), 1079);
  assert.equal(fractionToIndex(0.9999999, 1080), 1079);
  assert.equal(fractionToIndex(-0.1, 1080), 0);
});

test('deep links are echoed without path, query or credentials', () => {
  assert.equal(redactDeepLink('myapp://open/seed?token=abc'), 'myapp://open…');
  assert.equal(redactDeepLink('myapp://open'), 'myapp://open…');
  assert.equal(redactDeepLink('https://user:pw@host.test/a'), 'https:…');
  assert.equal(redactDeepLink('myapp:secret-value'), 'myapp:…');
  assert.equal(redactDeepLink('not a link'), '<redacted link>');
});
