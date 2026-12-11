import assert from 'node:assert/strict';
import test from 'node:test';

import { discoverCaptureCapabilities } from './capture-capabilities.js';

test('overlapping connection attempts share one capture discovery, and a later one starts afresh', async () => {
  const first = discoverCaptureCapabilities();
  assert.equal(discoverCaptureCapabilities(), first);
  const capabilities = await first;
  assert.ok(capabilities.some((entry) => entry.capability === 'capture.screenshot'));

  const next = discoverCaptureCapabilities();
  assert.notEqual(next, first);
  await next;
});
