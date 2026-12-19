import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCompanionSkillsSheetModel,
  dispatchCompanionSkillRun,
  toggleSkillChoice,
} from './native-skills-sheet-model';

const SAMPLE_SKILLS = [
  {
    name: 'pr-review',
    description: 'Audit diff hunks for regressions and missing tests',
    source: 'workspace' as const,
  },
  {
    name: 'standup',
    description: 'Summarize daily GitHub and Jira progress',
    source: 'user' as const,
  },
  {
    name: 'farmslot-drop',
    description: 'Upload shared artifacts for chat links',
    source: 'bundled' as const,
  },
];

test('buildCompanionSkillsSheetModel filters by name, description, and source scope', () => {
  const byDesc = buildCompanionSkillsSheetModel(SAMPLE_SKILLS, 'jira progress', 'all');
  assert.deepEqual(
    byDesc.visible.map((skill) => skill.name),
    ['standup'],
  );
  assert.equal(byDesc.countLabel, '1 of 3');
  assert.deepEqual(byDesc.sources, ['workspace', 'user', 'bundled']);

  const bySource = buildCompanionSkillsSheetModel(SAMPLE_SKILLS, '', 'bundled');
  assert.deepEqual(
    bySource.visible.map((skill) => skill.name),
    ['farmslot-drop'],
  );
  assert.equal(bySource.activeSource, 'bundled');

  // Stale source filter falls back cleanly to 'all'.
  const staleSource = buildCompanionSkillsSheetModel(SAMPLE_SKILLS, '', 'runner');
  assert.equal(staleSource.activeSource, 'all');
  assert.equal(staleSource.visible.length, 3);
});

test('toggleSkillChoice toggles multi-select skill membership', () => {
  assert.deepEqual(toggleSkillChoice([], 'pr-review'), ['pr-review']);
  assert.deepEqual(toggleSkillChoice(['pr-review', 'standup'], 'pr-review'), ['standup']);
});

test('dispatchCompanionSkillRun invokes onRun when supplied and falls back to onInsert prefill', () => {
  const ran: Array<[string, string | undefined]> = [];
  const skippedInsert: Array<readonly string[]> = [];

  dispatchCompanionSkillRun('pr-review', '  #42  ', {
    onRun: (name, args) => ran.push([name, args]),
    onInsert: (names) => skippedInsert.push(names),
  });
  assert.deepEqual(ran, [['pr-review', '#42']]);
  assert.deepEqual(skippedInsert, []);

  const fallbackInserted: Array<readonly string[]> = [];
  dispatchCompanionSkillRun('pr-review', '  #42  ', {
    onInsert: (names) => fallbackInserted.push(names),
  });
  dispatchCompanionSkillRun('standup', '   ', {
    onInsert: (names) => fallbackInserted.push(names),
  });
  assert.deepEqual(fallbackInserted, [['pr-review #42'], ['standup']]);
});
