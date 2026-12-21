import assert from 'node:assert/strict';
import test from 'node:test';

import { createFeedbackOutletRegistry } from './feedback-outlets';

test('the newest modal outlet draws; the root outlet draws only once every modal is gone', () => {
  let emptied = 0;
  const outlets = createFeedbackOutletRegistry(() => emptied++);
  const sheet = Symbol('sheet');
  const root = Symbol('root');
  const viewer = Symbol('viewer');
  // A sheet open at launch registers before the root layout's own effect runs.
  const closeSheet = outlets.register(sheet);
  const closeRoot = outlets.register(root, { base: true });
  assert.equal(outlets.getActive(), sheet);
  const closeViewer = outlets.register(viewer);
  assert.equal(outlets.getActive(), viewer);
  closeViewer();
  assert.equal(outlets.getActive(), sheet);
  closeSheet();
  assert.equal(outlets.getActive(), root);
  assert.equal(emptied, 0);
  closeRoot();
  assert.equal(outlets.getActive(), null);
  assert.equal(emptied, 1, 'nothing left to show pending feedback');
});
