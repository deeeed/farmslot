import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isNativeSkillsApplyDetail } from './native-skills-picker-model.js';

test('apply events are validated before they touch the composer', () => {
  assert.equal(isNativeSkillsApplyDetail({ names: ['a'], mode: 'turn' }), true);
  assert.equal(isNativeSkillsApplyDetail({ names: [], mode: 'turn' }), false);
  assert.equal(isNativeSkillsApplyDetail({ names: ['a'], mode: 'forever' }), false);
  assert.equal(isNativeSkillsApplyDetail(null), false);
});
