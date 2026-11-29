import assert from 'node:assert/strict';
import test from 'node:test';

import { geminiReferenceCostUsd, geminiReferenceRates } from '../src/runs/session-usage-price.js';

const million = { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 };

test('Antigravity model IDs price at their Gemini family reference rate', () => {
  assert.deepEqual(geminiReferenceRates('gemini-4-neon-high', '2026-11-29T00:00:00Z'), {
    input: 3,
    output: 15,
    cacheRead: 0.15,
  });
  assert.equal(
    geminiReferenceCostUsd('gemini-4-hydrogen-xhigh', million, '2026-11-29T00:00:00Z'),
    9,
  );
  // The longest family wins: Flash-Lite is not billed as Flash.
  assert.equal(geminiReferenceRates('gemini-2.5-flash-lite', '2026-11-29T00:00:00Z')?.input, 0.1);
  assert.equal(geminiReferenceRates('gemini-2.5-flash', '2026-11-29T00:00:00Z')?.input, 0.3);
  // Cached reads bill at the cache rate, outside input.
  const cached = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 1_000_000,
    totalTokens: 1_000_000,
  };
  assert.equal(
    geminiReferenceCostUsd('gemini-4-neon-medium', cached, '2026-11-29T00:00:00Z'),
    0.15,
  );
  // Cache-write semantics are unverified on the wire, so a turn reporting writes is unpriced.
  assert.equal(
    geminiReferenceCostUsd(
      'gemini-4-neon-medium',
      { ...cached, cachedWriteTokens: 1 },
      '2026-11-29T00:00:00Z',
    ),
    null,
  );
});

test('a turn is priced at the rate in force when it completed', () => {
  assert.equal(geminiReferenceCostUsd('gemini-4-carbon-high', million, '2026-11-30T23:59:59Z'), 12);
  assert.equal(geminiReferenceCostUsd('gemini-4-carbon-high', million, '2026-12-01T00:00:00Z'), 24);
  assert.equal(geminiReferenceRates('gemini-3.8-flash-low', '2027-01-01T00:00:00Z')?.output, 7.5);
});

test('unknown, prompt-tiered or undated models stay unpriced', () => {
  for (const model of [
    'gemini-pro-orchestrator',
    'gemini-3.1-pro-preview',
    'gemini-4',
    'claude-opus-5-5-high',
    // A listed family with a suffix `agy models` does not list is an unverified model.
    'gemini-4-neon-preview-v2',
    'gemini-4-neon-lite',
    'gemini-3.8-flash-high-preview',
  ])
    assert.equal(geminiReferenceCostUsd(model, million, '2026-11-29T00:00:00Z'), null, model);
  assert.equal(geminiReferenceRates('gemini-4-neon-high', 'not a time'), null);
});
