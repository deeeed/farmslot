import { strict as assert } from 'node:assert';
import test from 'node:test';

import { pinnedFolderHeight } from './slot-view-resize-model.js';

test('the pinned folder grows downwards, within its limits', () => {
  assert.equal(pinnedFolderHeight(200, 100, 180), 280);
  assert.equal(pinnedFolderHeight(200, 100, 900), 500);
  assert.equal(pinnedFolderHeight(200, 100, -900), 60);
});
