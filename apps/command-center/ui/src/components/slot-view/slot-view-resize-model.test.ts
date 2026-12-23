import { strict as assert } from 'node:assert';
import test from 'node:test';

import { computeSlotViewResizeValue, slotViewResizeCursor } from './slot-view-resize-model.js';

test('slotViewResizeCursor maps horizontal and vertical resize targets', () => {
  assert.equal(slotViewResizeCursor('review'), 'col-resize');
  assert.equal(slotViewResizeCursor('pinned'), 'row-resize');
});

test('the drawer widens to the left and the pinned folder downwards, within their limits', () => {
  const start = { startX: 400, startY: 100, clientX: 400, clientY: 100 };
  const drawer = { ...start, type: 'review' as const, startValue: 320, maxWidth: 600 };
  assert.equal(computeSlotViewResizeValue({ ...drawer, clientX: 300 }), 420);
  assert.equal(computeSlotViewResizeValue({ ...drawer, clientX: 0 }), 600);
  assert.equal(computeSlotViewResizeValue({ ...drawer, clientX: 900 }), 300);
  const pinned = { ...start, type: 'pinned' as const, startValue: 200 };
  assert.equal(computeSlotViewResizeValue({ ...pinned, clientY: 180 }), 280);
  assert.equal(computeSlotViewResizeValue({ ...pinned, clientY: 900 }), 500);
  assert.equal(computeSlotViewResizeValue({ ...pinned, clientY: -900 }), 60);
});
