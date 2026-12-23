import assert from 'node:assert/strict';
import test from 'node:test';

import { modelsMatch } from '../../src/contracts/runs/runner-models.js';

const cases: [dispatched: string | null, actual: string | null, expected: boolean][] = [
  // A provider on one side only is ignored.
  ['localsparks/DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash-1214-s1234', true],
  ['litellm/deepseek-v4p1-flash-1214', 'deepseek-v4p1-flash-1214', true],
  ['deepseek-v4p1-flash-1214', 'litellm/deepseek-v4p1-flash-1214', true],
  ['anthropic/sonnet', 'claude-sonnet-4-6', true],
  ['localsparks/DeepSeek-V4.1-Flash-1214', 'claude-opus-4-6', false],
  // Two providers must agree.
  ['litellm/deepseek-v4p1-flash-1214', 'litellm/deepseek-v4p1-flash-1214', true],
  ['localsparks/DeepSeek-V4.1-Flash-1214', 'localsparks/DeepSeek-V4.1-Flash-1214-s12', true],
  ['localsparks/DeepSeek-V4.1-Flash-1214', 'litellm/DeepSeek-V4.1-Flash-1214', false],
  // Only the first segment is a provider, so a router in front of it is a different one.
  ['openrouter/anthropic/claude-opus-4-6', 'anthropic/claude-opus-4-6', false],
  // A provider without a model matches nothing.
  ['localsparks/', 'DeepSeek-V4.1-Flash-1214', false],
  ['localsparks/', 'localsparks/DeepSeek-V4.1-Flash-1214', false],
  ['DeepSeek-V4.1-Flash-1214', 'localsparks/', false],
  // Bare names and Claude aliases.
  ['sonnet', 'claude-sonnet-4-6', true],
  ['opus', 'claude-opus-4-6', true],
  ['haiku', 'claude-haiku-4-5', true],
  ['sonnet', 'claude-opus-4-6', false],
  ['gpt-6.2-sol', 'gpt-6.2-sol', true],
  // Nothing to compare is not drift.
  [null, 'claude-opus-4-6', true],
  ['opus', null, true],
];

for (const [dispatched, actual, expected] of cases)
  test(`modelsMatch(${dispatched}, ${actual}) is ${expected}`, () => {
    assert.equal(modelsMatch(dispatched, actual), expected);
  });
