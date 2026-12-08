import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  NODE_LINK_ADMISSION_GRACE_MIN_TIMEOUT_MS,
  NODE_LINK_ADMISSION_GRACE_MS,
  resolveNodeLinkAdmissionTimeoutMs,
} from './node-link-process.js';

test('resolveNodeLinkAdmissionTimeoutMs preserves short slot.check budgets and grants grace to long ops', () => {
  assert.equal(NODE_LINK_ADMISSION_GRACE_MIN_TIMEOUT_MS, 30_000);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(15_000), 15_000);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(20_000), 20_000);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(30_000), 30_000);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(45_000), 45_000 + NODE_LINK_ADMISSION_GRACE_MS);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(600_000), 600_000 + NODE_LINK_ADMISSION_GRACE_MS);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(20_000, 10_000), 30_000);
  assert.equal(resolveNodeLinkAdmissionTimeoutMs(600_000, 0), 600_000);
});
