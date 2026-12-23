import assert from 'node:assert/strict';
import { test } from 'node:test';

import { tabKeyAction } from './workbench-tab-keys.js';

test('arrows wrap around the tabs of a pane, Home and End go to its ends, Delete closes', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((ref) => ({ kind: 'file', ref }));
  const press = (key: string, active: string, altKey = false) =>
    tabKeyAction(
      { key, altKey, ctrlKey: false, metaKey: false },
      { tabs: [a, b, c], active: `file:${active}` },
    );
  assert.deepEqual(press('ArrowRight', 'c'), { focus: a });
  assert.deepEqual(press('ArrowLeft', 'a'), { focus: c });
  assert.deepEqual(press('Home', 'c'), { focus: a });
  assert.deepEqual(press('End', 'a'), { focus: c });
  assert.deepEqual(press('Delete', 'b'), { close: b });
  assert.equal(press('ArrowRight', 'a', true), undefined);
  assert.equal(press('x', 'a'), undefined);
});
