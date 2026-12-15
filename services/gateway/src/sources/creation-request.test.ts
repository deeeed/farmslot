import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunCreateParams } from '@farmslot/protocol';

import { assertReplannedQa, captureRunCreationRequest } from './creation-request.js';

test('replanning retains caller intent and optional-field presence without retaining unknown fields', () => {
  const params: RunCreateParams = {
    flowType: 'dev',
    project: 'demo',
    ticketOrPr: 'PLAN-1',
    allowedSlots: ['slot-1'],
    reviewMode: 'warm',
    taskNote: 'This is an evaluation.',
    pressureOverride: { machine: 'node-1', pressureGeneration: 'generation-1', reason: 'fixture' },
    startRefSkipPrepareVerified: true,
  };
  const request = captureRunCreationRequest(Object.assign(params, { unknownField: 'ignored' }));
  assert.equal('unknownField' in request, false);
  assert.equal('startRefSkipPrepareVerified' in request, false);
  assert.equal('mode' in request, false);
  assert.equal(request.reviewMode, 'warm');
  assert.equal(request.taskNote, 'This is an evaluation.');
  request.allowedSlots!.push('slot-2');
  assert.deepEqual(params.allowedSlots, ['slot-1']);
  assert.deepEqual(request.pressureOverride, params.pressureOverride);
  assert.notEqual(request.pressureOverride, params.pressureOverride);
});

test('source revalidation keeps warm QA identity across slot release and status changes', () => {
  const priorQa = {
    version: 1 as const,
    runId: 'prior',
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    stagedDir: 'inputs/prior-qa' as const,
    draftsDigest: 'sha256:' + 'd'.repeat(64),
    priorStatus: 'blocked',
  };
  const admitted = { priorQa: { ...priorQa, priorSlotId: 'a' } };
  assert.doesNotThrow(() =>
    assertReplannedQa(admitted, { priorQa: { ...priorQa, priorStatus: 'failed' } }),
  );
  assert.throws(
    () => assertReplannedQa(admitted, { priorQa: { ...priorQa, headSha: 'c'.repeat(40) } }),
    /Prior QA changed/,
  );
});
