import assert from 'node:assert/strict';
import test from 'node:test';

import type { AcceptanceClaimTone } from '@farmslot/review-dispatch';

import {
  buildEvidenceReviewerStrip,
  isEditableShortcutTarget,
  mapEvidenceReviewerTone,
  shouldIgnoreReviewerKeyEvent,
  stepAdjacentClaimId,
} from './evidence-reviewer-strip-model.js';

test('mapEvidenceReviewerTone normalizes claim tones', () => {
  assert.equal(mapEvidenceReviewerTone('proven'), 'ok');
  assert.equal(mapEvidenceReviewerTone('verified'), 'ok');
  assert.equal(mapEvidenceReviewerTone('checked'), 'ok');
  assert.equal(mapEvidenceReviewerTone('pending'), 'warn');
  assert.equal(mapEvidenceReviewerTone('issue'), 'fail');
  assert.equal(mapEvidenceReviewerTone('untestable'), 'muted');
  assert.equal(mapEvidenceReviewerTone(undefined), 'muted');
});

test('buildEvidenceReviewerStrip computes progress count, tone, and short labels', () => {
  const claims = [
    { id: 'AC-1', text: 'First criterion' },
    { id: 'AC-2', text: 'Second criterion' },
    { id: 'VERY-LONG-CRITERION-ID', text: 'Third criterion' },
  ];
  const tones = new Map<string, AcceptanceClaimTone>([
    ['AC-1', 'verified'],
    ['AC-2', 'pending'],
    ['VERY-LONG-CRITERION-ID', 'proven'],
  ]);
  const summary = buildEvidenceReviewerStrip(claims, tones);
  assert.equal(summary.progressLabel, '2/3 verified');
  assert.equal(summary.progressTone, 'warn');
  assert.equal(summary.items[2]?.shortLabel, 'VERY-LONG…');

  const withIssue = buildEvidenceReviewerStrip(
    claims,
    new Map<string, AcceptanceClaimTone>([
      ['AC-1', 'verified'],
      ['AC-2', 'issue'],
      ['VERY-LONG-CRITERION-ID', 'verified'],
    ]),
  );
  assert.equal(withIssue.progressLabel, '2/3 verified');
  assert.equal(withIssue.progressTone, 'fail');

  const allOk = buildEvidenceReviewerStrip(
    claims.slice(0, 2),
    new Map<string, AcceptanceClaimTone>([
      ['AC-1', 'verified'],
      ['AC-2', 'checked'],
    ]),
  );
  assert.equal(allOk.progressLabel, '2/2 verified');
  assert.equal(allOk.progressTone, 'ok');
});

test('stepAdjacentClaimId steps previous and next without wrapping out of bounds', () => {
  const ids = ['AC-1', 'AC-2', 'AC-3'];
  assert.equal(stepAdjacentClaimId(ids, 'AC-1', -1), null);
  assert.equal(stepAdjacentClaimId(ids, 'AC-1', 1), 'AC-2');
  assert.equal(stepAdjacentClaimId(ids, 'AC-2', 1), 'AC-3');
  assert.equal(stepAdjacentClaimId(ids, 'AC-2', -1), 'AC-1');
  assert.equal(stepAdjacentClaimId(ids, 'AC-3', 1), null);
  assert.equal(stepAdjacentClaimId(ids, 'missing', 1), 'AC-1');
  assert.equal(stepAdjacentClaimId(ids, 'missing', -1), 'AC-3');
  assert.equal(stepAdjacentClaimId([], 'AC-1', 1), null);
});

test('shouldIgnoreReviewerKeyEvent ignores editable form controls and modifier chords', () => {
  assert.equal(isEditableShortcutTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'BUTTON', isContentEditable: false }), false);

  assert.equal(shouldIgnoreReviewerKeyEvent({ ctrlKey: true }), true);
  assert.equal(shouldIgnoreReviewerKeyEvent({ metaKey: true }), true);
  assert.equal(shouldIgnoreReviewerKeyEvent({ altKey: true }), true);
  assert.equal(
    shouldIgnoreReviewerKeyEvent({
      composedPath: () => [{ tagName: 'TEXTAREA' }],
    }),
    true,
  );
  assert.equal(
    shouldIgnoreReviewerKeyEvent({
      composedPath: () => [{ tagName: 'BUTTON' }],
    }),
    false,
  );
});
