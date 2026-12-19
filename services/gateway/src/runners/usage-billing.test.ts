import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RUNNER_BILLING } from './registry/billing.js';
import { KNOWN_RUNNERS } from './registry/definitions.js';
import { resolveUsageBilling } from './usage-billing.js';

test('every registered runner declares its billing, and only registered runners do', () => {
  assert.deepEqual(Object.keys(RUNNER_BILLING).sort(), Object.keys(KNOWN_RUNNERS).sort());
});

test('billing resolves from the declared profile and the structured provider route', () => {
  assert.equal(resolveUsageBilling('claude', 'claude-opus-5'), 'subscription');
  assert.equal(resolveUsageBilling('pi', 'litellm/gpt-5.4'), 'metered');
  assert.equal(resolveUsageBilling('pi', 'localsparks/deepseek-v4-flash'), 'local');
  assert.equal(resolveUsageBilling('scripted', null), 'unknown');
  assert.equal(resolveUsageBilling('api:codex-lb', 'gpt-6-luna'), 'unknown');
});
