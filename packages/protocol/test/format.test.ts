import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compareSemver,
  formatBytes,
  formatDuration,
  formatDurationBetween,
  formatPreciseDuration,
  isVersionNewer,
} from '../src/format.js';

test('formatBytes supports GB default, MB cap, compact precision, and fallback options', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(1024 ** 3), '1.0 GB');
  assert.equal(formatBytes(2 * 1024 ** 3, { maxUnit: 'MB' }), '2048.0 MB');
  assert.equal(formatBytes(undefined, { invalidFallback: '' }), '');
  assert.equal(formatBytes(0, { zeroFallback: '' }), '');
  assert.equal(formatBytes(-5, { invalidFallback: '-' }), '-');
  assert.equal(formatBytes(Number.NaN, { invalidFallback: '-' }), '-');
  assert.equal(formatBytes(12 * 1024, { compactPrecision: true }), '12 KB');
  assert.equal(formatBytes(2.5 * 1024, { compactPrecision: true }), '2.5 KB');
  assert.equal(formatBytes(512.5, { compactPrecision: true }), '513 B');
  assert.equal(formatBytes(15 * 1024 ** 3, { compactPrecision: true }), '15 GB');
});

test('formatDuration supports short, precise, minutes, seconds, and rounded-minutes styles', () => {
  // short (default)
  assert.equal(formatDuration(undefined), '');
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(450), '450ms');
  assert.equal(formatDuration(12_000), '12s');
  assert.equal(formatDuration(125_000), '2m 5s');
  assert.equal(formatDuration(120_000), '2m 0s');

  // precise
  assert.equal(formatPreciseDuration(0), '—');
  assert.equal(formatPreciseDuration(-10), '—');
  assert.equal(formatPreciseDuration(500), '500ms');
  assert.equal(formatPreciseDuration(1500), '1.5s');
  assert.equal(formatPreciseDuration(90_000), '1.5m');
  assert.equal(formatPreciseDuration(7_200_000), '2.0h');

  // minutes
  assert.equal(formatDuration(undefined, { style: 'minutes' }), '-');
  assert.equal(formatDuration(10_000, { style: 'minutes' }), '<1m');
  assert.equal(formatDuration(15 * 60_000, { style: 'minutes' }), '15m');
  assert.equal(formatDuration(95 * 60_000, { style: 'minutes' }), '1h 35m');

  // seconds
  assert.equal(formatDuration(0, { style: 'seconds' }), '0s');
  assert.equal(formatDuration(59_400, { style: 'seconds' }), '59s');
  assert.equal(formatDuration(120_000, { style: 'seconds' }), '2m');
  assert.equal(formatDuration(125_000, { style: 'seconds' }), '2m 5s');

  // rounded-minutes
  assert.equal(formatDuration(undefined, { style: 'rounded-minutes' }), '?');
  assert.equal(formatDuration(90_000, { style: 'rounded-minutes' }), '2m');

  // formatDurationBetween
  assert.equal(
    formatDurationBetween('2026-01-01T00:00:00.000Z', '2026-01-01T00:02:05.000Z'),
    '2m 5s',
  );
  assert.equal(formatDurationBetween('2026-01-01T00:02:05.000Z', '2026-01-01T00:00:00.000Z'), '');
  assert.equal(
    formatDurationBetween('2026-01-01T00:00:00.000Z', '2026-01-01T00:02:00.000Z', {
      emptyFallback: '-',
    }),
    '2m',
  );
});

test('compareSemver and isVersionNewer compare numeric segments accurately', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
  assert.ok(compareSemver('1.10.0', '1.2.0') > 0);
  assert.ok(compareSemver('0.9.9', '1.0.0') < 0);
  assert.equal(compareSemver('1.2', '1.2.0'), 0);

  assert.equal(isVersionNewer('1.0.0', null), true);
  assert.equal(isVersionNewer('1.0.0', undefined), true);
  assert.equal(isVersionNewer('1.0.1', '1.0.0'), true);
  assert.equal(isVersionNewer('1.0.0', '1.0.0'), false);
  assert.equal(isVersionNewer('0.9.9', '1.0.0'), false);
});
