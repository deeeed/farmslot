import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAcStoryStripModel,
  formatAcMediaBadge,
  formatAcShortLabel,
  mapClaimToneToStripStatus,
} from './evidence-ac-strip-model';

test('mapClaimToneToStripStatus maps acceptance claim tones to strip tones', () => {
  assert.equal(mapClaimToneToStripStatus('proven'), 'ok');
  assert.equal(mapClaimToneToStripStatus('verified'), 'ok');
  assert.equal(mapClaimToneToStripStatus('checked'), 'ok');
  assert.equal(mapClaimToneToStripStatus('pending'), 'warn');
  assert.equal(mapClaimToneToStripStatus('issue'), 'fail');
  assert.equal(mapClaimToneToStripStatus('untestable'), 'muted');
  assert.equal(mapClaimToneToStripStatus(undefined), 'muted');
});

test('formatAcShortLabel preserves short IDs and truncates long IDs cleanly', () => {
  assert.equal(formatAcShortLabel('AC-1'), 'AC-1');
  assert.equal(formatAcShortLabel('  AC-12  '), 'AC-12');
  assert.equal(formatAcShortLabel('ACCEPTANCE-CRITERION-99'), 'ACCEPTANC…');
});

test('formatAcMediaBadge prioritizes B/A pairs, then video clips, then counts', () => {
  assert.equal(
    formatAcMediaBadge({ hasBeforeAfterPair: true, hasVideoClip: true, mediaCount: 4 }),
    'B/A',
  );
  assert.equal(
    formatAcMediaBadge({ hasBeforeAfterPair: false, hasVideoClip: true, mediaCount: 3 }),
    '▶',
  );
  assert.equal(
    formatAcMediaBadge({ hasBeforeAfterPair: false, hasVideoClip: false, mediaCount: 2 }),
    '2',
  );
  assert.equal(
    formatAcMediaBadge({ hasBeforeAfterPair: false, hasVideoClip: false, mediaCount: 0 }),
    null,
  );
});

test('buildAcStoryStripModel computes verified progress, tones, and accessibility labels', () => {
  const allVerified = buildAcStoryStripModel([
    {
      claimId: 'AC-1',
      claimText: 'Renders banner',
      claimTone: 'verified',
      hasBeforeAfterPair: true,
      hasVideoClip: false,
      mediaCount: 2,
    },
    {
      claimId: 'AC-2',
      claimText: 'Saves form',
      claimTone: 'proven',
      hasBeforeAfterPair: false,
      hasVideoClip: true,
      mediaCount: 1,
    },
  ]);
  assert.equal(allVerified.progressLabel, '2/2 verified');
  assert.equal(allVerified.progressTone, 'ok');
  assert.equal(allVerified.pills[0]?.mediaBadge, 'B/A');
  assert.equal(allVerified.pills[1]?.mediaBadge, '▶');
  assert.equal(allVerified.pills[0]?.accessibilityLabel, 'AC-1, verified, B/A');

  const pendingMix = buildAcStoryStripModel([
    {
      claimId: 'AC-1',
      claimText: 'One',
      claimTone: 'checked',
      hasBeforeAfterPair: false,
      hasVideoClip: false,
      mediaCount: 1,
    },
    {
      claimId: 'AC-2',
      claimText: 'Two',
      claimTone: 'pending',
      hasBeforeAfterPair: false,
      hasVideoClip: false,
      mediaCount: 0,
    },
  ]);
  assert.equal(pendingMix.progressLabel, '1/2 verified');
  assert.equal(pendingMix.progressTone, 'warn');
  assert.equal(pendingMix.pendingCount, 1);

  const rejectedMix = buildAcStoryStripModel([
    {
      claimId: 'AC-1',
      claimText: 'One',
      claimTone: 'verified',
      hasBeforeAfterPair: false,
      hasVideoClip: false,
      mediaCount: 1,
    },
    {
      claimId: 'AC-2',
      claimText: 'Two',
      claimTone: 'issue',
      hasBeforeAfterPair: true,
      hasVideoClip: false,
      mediaCount: 2,
    },
    {
      claimId: 'AC-3',
      claimText: 'Three',
      claimTone: 'pending',
      hasBeforeAfterPair: false,
      hasVideoClip: false,
      mediaCount: 0,
    },
  ]);
  assert.equal(rejectedMix.progressLabel, '1/3 verified');
  assert.equal(rejectedMix.progressTone, 'fail');
  assert.equal(rejectedMix.issueCount, 1);

  const empty = buildAcStoryStripModel([]);
  assert.equal(empty.progressLabel, '0/0 verified');
  assert.equal(empty.progressTone, 'muted');
});
