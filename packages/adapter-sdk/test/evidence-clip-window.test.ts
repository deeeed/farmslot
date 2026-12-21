import assert from 'node:assert/strict';
import test from 'node:test';

import {
  confineEvidenceClipTime,
  evidenceClaimHeading,
  evidenceClipIndex,
  evidenceClipPlayFromSec,
  evidenceClipWindow,
  evidenceInlineClipForRow,
} from '../src/evidence-clip-window.js';

test('evidenceClipWindow cues the moment inside a formatted window', () => {
  assert.deepEqual(evidenceClipWindow({ startMs: 41_200, momentMs: 44_000, endMs: 48_000 }), {
    startSec: 41.2,
    endSec: 48,
    cueSec: 44,
    label: '41.2s-48.0s',
    playable: true,
  });
});

test('evidenceClipWindow cues the start when the moment is missing or outside the window', () => {
  assert.equal(evidenceClipWindow({ startMs: 1000, endMs: 3000 })?.cueSec, 1);
  assert.equal(evidenceClipWindow({ startMs: 1000, momentMs: 500, endMs: 3000 })?.cueSec, 1);
  assert.equal(evidenceClipWindow({ startMs: 1000, momentMs: 9000, endMs: 3000 })?.cueSec, 3);
});

test('evidenceClipWindow collapses missing or inverted ends to one non-playable moment', () => {
  for (const endMs of [undefined, 41_200, 40_000, Number.NaN]) {
    const window = evidenceClipWindow({ startMs: 41_200, endMs });
    assert.deepEqual(window, {
      startSec: 41.2,
      endSec: 41.2,
      cueSec: 41.2,
      label: '41.2s',
      playable: false,
    });
  }
});

test('evidenceClipWindow rejects a missing start and clamps to zero and the media duration', () => {
  assert.equal(evidenceClipWindow(undefined), null);
  assert.equal(evidenceClipWindow(null), null);
  assert.equal(evidenceClipWindow({ endMs: 2000 }), null);
  assert.equal(evidenceClipWindow({ startMs: Number.NaN, endMs: 2000 }), null);
  assert.equal(evidenceClipWindow({ startMs: -500, endMs: 2000 })?.startSec, 0);
  const clamped = evidenceClipWindow({ startMs: 8000, endMs: 20_000 }, 10);
  assert.equal(clamped?.endSec, 10);
  assert.equal(clamped?.label, '8.0s-10.0s');
  const pastEnd = evidenceClipWindow({ startMs: 12_000, endMs: 20_000 }, 10);
  assert.equal(pastEnd?.startSec, 10);
  assert.equal(pastEnd?.playable, false);
  assert.equal(evidenceClipWindow({ startMs: 1000, endMs: 2000 }, 0)?.endSec, 2);
});

test('evidenceClipWindow labels sub-decisecond windows as one moment but keeps them playable', () => {
  const window = evidenceClipWindow({ startMs: 1000, endMs: 1020 });
  assert.equal(window?.label, '1.0s');
  assert.equal(window?.playable, true);
});

test('confineEvidenceClipTime pulls early playback to the start and stops at the end', () => {
  const window = evidenceClipWindow({ startMs: 41_200, endMs: 48_000 })!;
  assert.deepEqual(confineEvidenceClipTime(window, 0), { action: 'seek', toSec: 41.2 });
  assert.deepEqual(confineEvidenceClipTime(window, 41.16), { action: 'none' });
  assert.deepEqual(confineEvidenceClipTime(window, 45), { action: 'none' });
  assert.deepEqual(confineEvidenceClipTime(window, 47.98), { action: 'none' });
  assert.deepEqual(confineEvidenceClipTime(window, 48), { action: 'stop', toSec: 41.2 });
  assert.deepEqual(confineEvidenceClipTime(window, 90), { action: 'stop', toSec: 41.2 });
  assert.deepEqual(confineEvidenceClipTime(window, Number.NaN), { action: 'seek', toSec: 41.2 });
});

test('confineEvidenceClipTime stops at an EOF position just below a duration-clamped end', () => {
  const window = evidenceClipWindow({ startMs: 40_000, endMs: 60_000 }, 42.504001617)!;
  assert.deepEqual(confineEvidenceClipTime(window, 42.504), { action: 'stop', toSec: 40 });
  assert.deepEqual(confineEvidenceClipTime(window, 42.4), { action: 'none' });
});

test('confineEvidenceClipTime keeps a very short window playable from its start', () => {
  const window = evidenceClipWindow({ startMs: 1000, endMs: 2000 }, 1.005)!;
  assert.equal(window.playable, true);
  assert.deepEqual(confineEvidenceClipTime(window, 1), { action: 'none' });
  assert.deepEqual(confineEvidenceClipTime(window, 1.005), { action: 'stop', toSec: 1 });
});

test('evidenceClipIndex finds the displayed clip by recording, step and path', () => {
  const clip = { videoDigest: 'a', traceIndex: 2, videoPath: 'v.mp4' };
  const clips = [{ ...clip, traceIndex: 1 }, { ...clip, videoDigest: 'b' }, { ...clip }];
  assert.equal(evidenceClipIndex(clips, clip), 2);
  assert.equal(evidenceClipIndex(clips.slice(0, 2), clip), -1);
});

test('confineEvidenceClipTime holds a single moment on its cue frame', () => {
  const window = evidenceClipWindow({ startMs: 5000, endMs: 5000 })!;
  assert.deepEqual(confineEvidenceClipTime(window, 5), { action: 'none' });
  assert.deepEqual(confineEvidenceClipTime(window, 5.5), { action: 'stop', toSec: 5 });
  assert.deepEqual(confineEvidenceClipTime(window, 1), { action: 'stop', toSec: 5 });
});

test('evidenceClipPlayFromSec resumes inside the window and restarts outside it', () => {
  const window = evidenceClipWindow({ startMs: 2000, endMs: 6000 })!;
  assert.equal(evidenceClipPlayFromSec(window, 3.5), 3.5);
  assert.equal(evidenceClipPlayFromSec(window, 6), 2);
  assert.equal(evidenceClipPlayFromSec(window, 0), 2);
});

test('evidenceClaimHeading drops an id the claim text already repeats', () => {
  assert.equal(
    evidenceClaimHeading({ id: 'AC-1', text: 'AC-1: Toast shows' }),
    'AC-1: Toast shows',
  );
  assert.equal(
    evidenceClaimHeading({ id: 'AC-1', text: '  ac-1 :  Toast shows' }),
    'AC-1: Toast shows',
  );
  assert.equal(evidenceClaimHeading({ id: 'AC-1', text: 'Toast shows' }), 'AC-1: Toast shows');
  assert.equal(
    evidenceClaimHeading({ id: 'AC-1', text: 'AC-10: other claim' }),
    'AC-1: AC-10: other claim',
  );
  assert.equal(
    evidenceClaimHeading({ id: 'AC.1', text: 'AC-1: dot is literal' }),
    'AC.1: AC-1: dot is literal',
  );
  assert.equal(evidenceClaimHeading({ id: 'AC-1', text: 'AC-1:' }), 'AC-1');
  assert.equal(evidenceClaimHeading({ id: 'AC-1', text: '' }), 'AC-1');
});

test('evidenceInlineClipForRow previews a clip only when no capture is selected', () => {
  const primary = { startMs: 1 };
  const first = { startMs: 2 };
  assert.equal(
    evidenceInlineClipForRow({ primaryClip: primary, claim: { clips: [first] } }),
    primary,
  );
  assert.equal(evidenceInlineClipForRow({ primaryClip: null, claim: { clips: [first] } }), first);
  assert.equal(evidenceInlineClipForRow({ primaryClip: null, claim: { clips: [] } }), undefined);
  assert.equal(
    evidenceInlineClipForRow({ selectedBefore: {}, primaryClip: primary, claim: { clips: [] } }),
    undefined,
  );
  assert.equal(
    evidenceInlineClipForRow({ selectedAfter: {}, primaryClip: primary, claim: { clips: [] } }),
    undefined,
  );
});
