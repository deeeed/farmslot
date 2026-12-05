import assert from 'node:assert/strict';
import test from 'node:test';

import type { ArtifactManifestEntry } from '../../lib/artifact-url';
import { CAPTURED_FREED } from '../../lib/run-gate-park.fixtures';

import {
  decideCaptureTriggerAction,
  extractRecentRecipeFrames,
  resolveActiveLiveCaptureSlotId,
  toUniversalTargetFromRecipeFrame,
} from './live-capture-sources-model';

test('extractRecentRecipeFrames filters images, deduplicates newest-first, and respects limit', () => {
  const artifacts: ArtifactManifestEntry[] = [
    { path: 'logs/build.log', purpose: 'log', type: 'log' },
    {
      path: 'screenshots/01-home.png',
      purpose: 'capture',
      type: 'screenshot',
      label: 'Home v1',
      sha256: 'old-sha',
    },
    {
      path: 'screenshots/02-detail.png',
      purpose: 'capture',
      label: 'Detail',
    },
    {
      path: 'screenshots/01-home.png',
      purpose: 'capture',
      type: 'screenshot',
      label: 'Home v2',
      sha256: 'new-sha',
      recipeRunId: 'rec-2',
    },
    {
      path: 'video/walkthrough.mp4',
      purpose: 'video',
      type: 'video',
    },
    {
      path: 'screenshots/03-modal.webp',
      purpose: 'capture',
      mimeType: 'image/webp',
    },
  ];

  const frames = extractRecentRecipeFrames(artifacts, 'ws://gateway.test:4000', 'run-88', 2);
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.artifactPath, 'screenshots/03-modal.webp');
  assert.equal(frames[0]!.label, '03-modal.webp');
  assert.equal(frames[1]!.artifactPath, 'screenshots/01-home.png');
  assert.equal(frames[1]!.label, 'Home v2');
  assert.equal(frames[1]!.sha256, 'new-sha');
  assert.equal(frames[1]!.recipeRunId, 'rec-2');
  assert.match(frames[1]!.uri, /https?:\/\/gateway\.test:4000\/api\/run-artifact\?/);

  const allFrames = extractRecentRecipeFrames(artifacts, 'ws://gateway.test:4000', 'run-88', 6);
  assert.deepEqual(
    allFrames.map((f) => f.artifactPath),
    ['screenshots/03-modal.webp', 'screenshots/01-home.png', 'screenshots/02-detail.png'],
  );

  assert.deepEqual(extractRecentRecipeFrames(artifacts, '', 'run-88'), []);
  assert.deepEqual(extractRecentRecipeFrames(artifacts, 'ws://gw', ''), []);
});

test('decideCaptureTriggerAction chooses live-direct, picker-sheet, or unavailable cleanly', () => {
  const sampleFrames = extractRecentRecipeFrames(
    [{ path: 'shot.png', purpose: 'capture', type: 'screenshot' }],
    'ws://gw.test',
    'run-1',
  );

  assert.equal(decideCaptureTriggerAction({ hasLiveSlot: false, recentFrames: [] }), 'unavailable');
  assert.equal(decideCaptureTriggerAction({ hasLiveSlot: true, recentFrames: [] }), 'live-direct');
  assert.equal(
    decideCaptureTriggerAction({ hasLiveSlot: true, recentFrames: sampleFrames }),
    'picker-sheet',
  );
  assert.equal(
    decideCaptureTriggerAction({ hasLiveSlot: false, recentFrames: sampleFrames }),
    'picker-sheet',
  );
});

test('toUniversalTargetFromRecipeFrame preserves run, recipeRunId, sha256, and auth headers', () => {
  const [frame] = extractRecentRecipeFrames(
    [
      {
        path: 'shots/after.png',
        purpose: 'after',
        label: 'After fix',
        recipeRunId: 'rec-9',
        bundleDigest: 'digest-1',
        sha256: 'abc123',
      },
    ],
    'wss://gw.test',
    'run-42',
  );
  assert.ok(frame);
  const target = toUniversalTargetFromRecipeFrame(frame, { Authorization: 'Bearer tok' });
  assert.equal(target.label, 'After fix');
  assert.equal(target.artifactPath, 'shots/after.png');
  assert.equal(target.runId, 'run-42');
  assert.equal(target.recipeRunId, 'rec-9');
  assert.equal(target.bundleDigest, 'digest-1');
  assert.equal(target.sha256, 'abc123');
  assert.deepEqual(target.headers, { Authorization: 'Bearer tok' });
});

test('resolveActiveLiveCaptureSlotId guards against terminal, parked, and reassigned slots', () => {
  assert.equal(resolveActiveLiveCaptureSlotId({ run: null }), '');
  assert.equal(
    resolveActiveLiveCaptureSlotId({
      run: { id: 'run-1', slotId: 'slot-1', status: 'done' },
    }),
    '',
  );
  assert.equal(
    resolveActiveLiveCaptureSlotId({
      run: { id: 'run-1', slotId: 'slot-1', status: 'failed' },
    }),
    '',
  );
  assert.equal(
    resolveActiveLiveCaptureSlotId({
      run: {
        id: 'run-1',
        slotId: 'slot-1',
        status: 'human-gating',
        park: CAPTURED_FREED,
      },
    }),
    '',
  );
  // Reassigned slot owned by a newer run must not be captured under old run
  assert.equal(
    resolveActiveLiveCaptureSlotId({
      run: { id: 'run-1', slotId: 'slot-1', status: 'monitoring' },
      fleetSlots: [{ slot: 'slot-1', currentRunId: 'run-2' }],
    }),
    '',
  );
  // Active run still owning the slot resolves cleanly
  assert.equal(
    resolveActiveLiveCaptureSlotId({
      run: { id: 'run-1', slotId: 'slot-1', status: 'monitoring' },
      fleetSlots: [{ slot: 'slot-1', currentRunId: 'run-1' }],
    }),
    'slot-1',
  );
});
