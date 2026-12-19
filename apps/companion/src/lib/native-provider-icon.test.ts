import assert from 'node:assert/strict';
import test from 'node:test';

import { compactModelName, nativeProviderIcon } from './native-provider-icon';

test('single-vendor runners show their own mark whatever the model', () => {
  assert.equal(nativeProviderIcon('claude', 'opus'), 'claude');
  assert.equal(nativeProviderIcon('codex', 'gpt-6.2-sol'), 'openai');
  assert.equal(nativeProviderIcon('cursor', 'claude-opus-5-5-high'), 'cursor');
  assert.equal(nativeProviderIcon('antigravity', undefined), 'gemini');
  assert.equal(nativeProviderIcon('Claude', undefined), 'claude');
});

test('model-picking runners show the model vendor, else their own mark', () => {
  assert.equal(nativeProviderIcon('pi', 'litellm/deepseek-v4p1-flash-1214'), 'deepseek');
  assert.equal(nativeProviderIcon('pi', 'litellm/claude-sonnet-5-5'), 'claude');
  assert.equal(nativeProviderIcon('opencode', 'openai/gpt-6.3'), 'openai');
  assert.equal(nativeProviderIcon('pi', 'localsparks/glm-5.3-flash'), 'pi');
  assert.equal(nativeProviderIcon('opencode', 'qwen3'), undefined);
  assert.equal(nativeProviderIcon(undefined, undefined), undefined);
});

test('compact model names drop gateway prefixes', () => {
  assert.equal(compactModelName('litellm/deepseek-v4p1-flash-1214'), 'deepseek-v4p1-flash-1214');
  assert.equal(compactModelName('opus'), 'opus');
  assert.equal(compactModelName('  '), undefined);
  assert.equal(compactModelName(undefined), undefined);
});
