import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeSegmentIndicatorGeometry,
  resolveSelectedSegmentIndex,
  SEGMENTED_TRACK_PADDING,
  type SegmentedControlOption,
} from './segmented-control-model';

const OPTIONS: readonly SegmentedControlOption<'queue' | 'graph' | 'ideas'>[] = [
  { value: 'queue', label: 'Queue', testID: 'companion-plan-segment-queue' },
  { value: 'graph', label: 'Graph', testID: 'companion-plan-segment-graph' },
  { value: 'ideas', label: 'Ideas', testID: 'companion-plan-segment-ideas' },
];

test('resolveSelectedSegmentIndex locates the matching option or returns -1', () => {
  assert.equal(resolveSelectedSegmentIndex(OPTIONS, 'queue'), 0);
  assert.equal(resolveSelectedSegmentIndex(OPTIONS, 'graph'), 1);
  assert.equal(resolveSelectedSegmentIndex(OPTIONS, 'ideas'), 2);
  assert.equal(resolveSelectedSegmentIndex([], 'queue'), -1);
});

test('computeSegmentIndicatorGeometry divides inner track width evenly across segments', () => {
  const trackWidth = 306; // 300 inner width with default 3px padding on each side
  assert.equal(SEGMENTED_TRACK_PADDING, 3);

  assert.deepEqual(computeSegmentIndicatorGeometry({ trackWidth, count: 3, selectedIndex: 0 }), {
    width: 100,
    translateX: 0,
    visible: true,
  });
  assert.deepEqual(computeSegmentIndicatorGeometry({ trackWidth, count: 3, selectedIndex: 1 }), {
    width: 100,
    translateX: 100,
    visible: true,
  });
  assert.deepEqual(computeSegmentIndicatorGeometry({ trackWidth, count: 3, selectedIndex: 2 }), {
    width: 100,
    translateX: 200,
    visible: true,
  });
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: 208, count: 2, selectedIndex: 1, padding: 4 }),
    { width: 100, translateX: 100, visible: true },
  );
});

test('computeSegmentIndicatorGeometry hides indicator for unmeasured, empty, or out-of-range inputs', () => {
  const hidden = { width: 0, translateX: 0, visible: false };
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: 0, count: 3, selectedIndex: 0 }),
    hidden,
  );
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: 4, count: 3, selectedIndex: 0, padding: 3 }),
    hidden,
  );
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: 300, count: 0, selectedIndex: 0 }),
    hidden,
  );
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: 300, count: 3, selectedIndex: -1 }),
    hidden,
  );
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: 300, count: 3, selectedIndex: 3 }),
    hidden,
  );
  assert.deepEqual(
    computeSegmentIndicatorGeometry({ trackWidth: Number.NaN, count: 3, selectedIndex: 0 }),
    hidden,
  );
});
