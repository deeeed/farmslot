import assert from 'node:assert/strict';
import test from 'node:test';

import { DARWIN_CHOKIDAR_POLL_INTERVAL_MS, gatewayChokidarOptions } from './chokidar-options.js';

test('gatewayChokidarOptions enables stat polling on darwin by default', () => {
  const opts = gatewayChokidarOptions({ persistent: false, ignoreInitial: true }, 'darwin');
  assert.deepEqual(opts, {
    persistent: false,
    ignoreInitial: true,
    usePolling: true,
    interval: DARWIN_CHOKIDAR_POLL_INTERVAL_MS,
  });
});

test('gatewayChokidarOptions preserves explicit interval and usePolling overrides on darwin', () => {
  assert.deepEqual(gatewayChokidarOptions({ interval: 250 }, 'darwin'), {
    usePolling: true,
    interval: 250,
  });
  const explicitNative = { persistent: false, usePolling: false };
  assert.equal(gatewayChokidarOptions(explicitNative, 'darwin'), explicitNative);
});

test('gatewayChokidarOptions leaves non-darwin options unchanged', () => {
  const opts = { persistent: false, ignoreInitial: true, depth: 0 };
  assert.equal(gatewayChokidarOptions(opts, 'linux'), opts);
});
