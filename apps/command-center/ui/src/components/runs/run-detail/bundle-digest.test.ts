import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import type { RunDecision } from '@farmslot/protocol';

import { pinsCurrentEvidence } from './bundle-digest.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

const bundlePin = (bundleDigest: string) => ({ status: 'run-output' as const, bundleDigest });
const decision: RunDecision = {
  id: 'review',
  type: 'engine_review_gate',
  title: 'Review',
  description: '',
  createdAt: '2026-01-01',
  actions: [],
};

test("a pin names the current evidence by the run's own bundle, before its output's", () => {
  const output = { artifactBundle: { bundleDigest: A } };
  const replayed = { artifactBundle: { bundleDigest: `sha256:${B}` }, output };
  assert.equal(pinsCurrentEvidence(replayed, bundlePin(A), A), false);
  assert.equal(pinsCurrentEvidence(replayed, bundlePin(B), B), true);
  assert.equal(pinsCurrentEvidence({ output }, bundlePin(A), A), true);
  assert.equal(pinsCurrentEvidence({ output }, bundlePin(B), B), false);
});

test('a settled decision keeps its own evidence', () => {
  const run = { artifactBundle: { bundleDigest: A } };
  const pin = (resolvedAt?: string) => ({
    status: 'review' as const,
    decision: { ...decision, resolvedAt },
    bundleDigest: A,
  });
  assert.equal(pinsCurrentEvidence(run, pin(), A), true);
  assert.equal(pinsCurrentEvidence(run, pin('2026-01-02'), A), false);
});
