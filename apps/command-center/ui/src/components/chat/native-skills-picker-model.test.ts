import assert from 'node:assert/strict';
import { test } from 'node:test';

import { filterNativeSessionSkills, normalizeSkillPickerInput } from '@farmslot/protocol';

import { availableSkillSources, isNativeSkillsApplyDetail } from './native-skills-picker-model.js';

test('apply events are validated before they touch the composer', () => {
  assert.equal(isNativeSkillsApplyDetail({ names: ['a'], mode: 'turn' }), true);
  assert.equal(isNativeSkillsApplyDetail({ names: ['a', 'b'], mode: 'session' }), true);
  assert.equal(isNativeSkillsApplyDetail({ names: ['a'], mode: 'run' }), true);
  assert.equal(
    isNativeSkillsApplyDetail({ names: ['a'], mode: 'run', args: '--dry-run', prefill: true }),
    true,
  );
  assert.equal(isNativeSkillsApplyDetail({ names: ['a', 'b'], mode: 'run' }), false);
  assert.equal(isNativeSkillsApplyDetail({ names: [], mode: 'turn' }), false);
  assert.equal(isNativeSkillsApplyDetail({ names: ['a'], mode: 'forever' }), false);
  assert.equal(isNativeSkillsApplyDetail({ names: ['a'], mode: 'run', args: 42 }), false);
  assert.equal(isNativeSkillsApplyDetail(null), false);
});

test('availableSkillSources orders distinct sources canonically and search filters name and description', () => {
  const skills = normalizeSkillPickerInput([
    {
      name: 'ship-release',
      description: 'Tag and publish npm packages cleanly',
      source: 'bundled',
    },
    {
      name: 'pr-review',
      description: 'Inspect diff hunks for regressions',
      source: 'workspace',
    },
    'legacy-skill',
  ]);
  assert.deepEqual(availableSkillSources(skills), ['workspace', 'bundled', 'runner']);
  assert.deepEqual(
    filterNativeSessionSkills(skills, 'publish npm').map((skill) => skill.name),
    ['ship-release'],
  );
  assert.deepEqual(
    filterNativeSessionSkills(skills, 'legacy').map((skill) => skill.name),
    ['legacy-skill'],
  );
});
