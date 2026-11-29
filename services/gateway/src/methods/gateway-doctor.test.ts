import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewayDoctorParams } from '@farmslot/protocol';

import { gatewayDoctor, runBundleSpoolCheck } from './gateway-doctor.js';

test('gatewayDoctor returns a gateway-owned catalog without running checks', async () => {
  const result = await gatewayDoctor({ run: false });

  assert.deepEqual(
    result.availableSections.map((section) => section.id),
    ['gateway', 'workspace', 'capture', 'browser', 'simulator', 'android'],
  );
  assert.deepEqual(result.requestedSectionIds, [
    'gateway',
    'workspace',
    'capture',
    'browser',
    'simulator',
    'android',
  ]);
  assert.equal(result.sections.length, 0);
  assert.deepEqual(result.summary, { ok: 0, warn: 0, fail: 0 });
  assert.ok(result.availableSections.every((section) => section.label && section.description));
});

test('gatewayDoctor validates requested sections and preserves gateway catalog order', async () => {
  const result = await gatewayDoctor({ run: false, sectionIds: ['android', 'gateway', 'android'] });

  assert.deepEqual(result.requestedSectionIds, ['gateway', 'android']);
});

test('gatewayDoctor rejects unknown section ids with a clear API error', async () => {
  const params = { run: false, sectionId: 'not-a-section' } as unknown as GatewayDoctorParams;

  await assert.rejects(() => gatewayDoctor(params), /Unknown gateway\.doctor sectionId/);
});

test('the run-bundle spool check warns while bundles wait or the cold store is offline and fails at its cap', () => {
  const idle = runBundleSpoolCheck({ root: '/spool', bundles: 0, bytes: 0, maxBytes: 1024 ** 2 });
  assert.equal(idle.ok, true);
  assert.equal(idle.warn, undefined);
  const offline = runBundleSpoolCheck({
    root: '/spool',
    bundles: 2,
    bytes: 512 * 1024,
    maxBytes: 1024 ** 2,
    coldOffline: 'Storage unavailable: /Volumes/archive is not mounted.',
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.warn, true);
  assert.match(offline.detail ?? '', /2 bundle\(s\) pending archive, 0\.5 MiB of 1\.0 MiB/);
  assert.match(offline.detail ?? '', /Cold store offline: .*not mounted/);
  assert.match(offline.hint ?? '', /Reconnect/);
  const full = runBundleSpoolCheck({
    root: '/spool',
    bundles: 3,
    bytes: 1024 ** 2,
    maxBytes: 1024 ** 2,
  });
  assert.equal(full.ok, false);
  const corrupt = runBundleSpoolCheck({
    root: '/spool',
    bundles: 0,
    bytes: 0,
    maxBytes: 1024 ** 2,
    error: 'Run bundle spool belongs to a different Run store.',
  });
  assert.equal(corrupt.ok, false);
  assert.match(corrupt.detail ?? '', /Spool unreadable: .*different Run store/);
});
