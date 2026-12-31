import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecipeRecordingMarker } from '@farmslot/protocol';

import { activeLightboxStep, recordedLightboxSteps } from './media-lightbox-steps.js';

const marker = (traceIndex: number, start: number, end: number): RecipeRecordingMarker => ({
  traceIndex,
  nodeId: `step-${traceIndex}`,
  action: 'ui.press',
  ok: true,
  startRangeMs: [start, start],
  endRangeMs: [end, end],
});
/** A recording of 10 s: moments outside it cannot be shown. */
const seek = (step: RecipeRecordingMarker, phase: 'start' | 'end') => {
  const [ms] = phase === 'start' ? step.startRangeMs : step.endRangeMs;
  return ms >= 0 && ms < 10_000 ? ms : null;
};

test('steps outside the footage are left out, and one already running starts at zero', () => {
  const steps = recordedLightboxSteps(
    [
      marker(3, 5_000, 6_000),
      marker(0, -9_000, -8_000),
      marker(1, -500, 900),
      marker(4, 11_000, 12_000),
    ],
    seek,
  );
  assert.deepEqual(
    steps.map(({ marker: { traceIndex }, phase, seekMs, startMs }) => [
      traceIndex,
      phase,
      seekMs,
      startMs,
    ]),
    [
      [1, 'end', 900, 0],
      [3, 'start', 5_000, 5_000],
    ],
  );
});

test('the last started step stays active until the next one starts', () => {
  const steps = recordedLightboxSteps([marker(0, 1_000, 1_500), marker(1, 4_000, 4_100)], seek);
  assert.deepEqual(
    [0, 1_000, 3_000, 3_999.5, 9_000].map((ms) => activeLightboxStep(steps, ms)),
    [-1, 0, 0, 1, 1],
  );
});
