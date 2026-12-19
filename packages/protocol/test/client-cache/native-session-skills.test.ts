import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  draftWithSkillTokens,
  filterNativeSessionSkills,
  nativeSessionSkillNames,
  nativeSessionSkills,
  normalizeAdvertisedCommandsForSession,
  normalizeSkillDescription,
  normalizeSkillPickerInput,
  skillRunPrompt,
  skillsForSessionMessage,
  skillSourceLabel,
} from '../../src/client-cache/native-session-skills.js';
import { NATIVE_SKILL_DESCRIPTION_MAX_CHARS } from '../../src/rpc/native-session-commands.js';

test('only advertised skills are listed, de-duplicated and sorted', () => {
  assert.deepEqual(
    nativeSessionSkillNames({
      availableCommands: [
        { name: 'review-pr', source: 'skill' },
        { name: 'compact', source: 'runner' },
        { name: 'brainstorm', source: 'skill' },
        { name: 'review-pr', source: 'skill' },
      ],
    }),
    ['brainstorm', 'review-pr'],
  );
  assert.deepEqual(nativeSessionSkillNames(undefined), []);
});

test('nativeSessionSkills projects bounded descriptors with descriptions and source scopes', () => {
  const longDescription = 'A'.repeat(NATIVE_SKILL_DESCRIPTION_MAX_CHARS + 45);
  const descriptors = nativeSessionSkills({
    availableCommands: [
      {
        name: 'review-pr',
        source: 'skill',
        skillSource: 'workspace',
        description: longDescription,
        argumentHint: '<pr-number>',
      },
      { name: 'compact', source: 'runner', description: 'Compact session context' },
      { name: 'brainstorm', source: 'skill', description: 'Refine   raw\nideas' },
      { name: 'brainstorm', source: 'skill', skillSource: 'user', description: 'Ignored dup' },
    ],
  });
  assert.deepEqual(descriptors, [
    { name: 'brainstorm', description: 'Refine raw ideas', source: 'user' },
    {
      name: 'review-pr',
      description: `${'A'.repeat(NATIVE_SKILL_DESCRIPTION_MAX_CHARS - 1)}…`,
      argumentHint: '<pr-number>',
      source: 'workspace',
    },
  ]);
  assert.equal(descriptors[1]!.description!.length, NATIVE_SKILL_DESCRIPTION_MAX_CHARS);
  assert.equal(skillSourceLabel('workspace'), 'Workspace');
  assert.equal(skillSourceLabel('bundled'), 'Bundled');
});

test('normalizeSkillDescription bounds length safely without mutating short descriptions', () => {
  const exact = 'x'.repeat(NATIVE_SKILL_DESCRIPTION_MAX_CHARS);
  assert.equal(normalizeSkillDescription(exact), exact);
  assert.equal(normalizeSkillDescription('   \n\t  '), undefined);
  const over = 'x'.repeat(NATIVE_SKILL_DESCRIPTION_MAX_CHARS + 1);
  const bounded = normalizeSkillDescription(over);
  assert.equal(bounded?.length, NATIVE_SKILL_DESCRIPTION_MAX_CHARS);
  assert.ok(bounded?.endsWith('…'));
});

test('filterNativeSessionSkills matches across name and description and ranks name matches first', () => {
  const skills = [
    {
      name: 'alpha-helper',
      description: 'Runs Playwright visual verification against staging',
      source: 'workspace' as const,
    },
    {
      name: 'visual-check',
      description: 'Inspect layout alignment',
      source: 'user' as const,
    },
    {
      name: 'deploy-helper',
      description: 'Ship release builds',
      source: 'bundled' as const,
    },
  ];
  assert.deepEqual(
    filterNativeSessionSkills(skills, 'visual').map((skill) => skill.name),
    ['visual-check', 'alpha-helper'],
  );
  assert.deepEqual(
    filterNativeSessionSkills(skills, 'playwright staging').map((skill) => skill.name),
    ['alpha-helper'],
  );
  assert.deepEqual(
    filterNativeSessionSkills(skills, '', 'bundled').map((skill) => skill.name),
    ['deploy-helper'],
  );
  assert.deepEqual(filterNativeSessionSkills(skills, 'nonexistent'), []);
});

test('normalizeSkillPickerInput accepts both legacy string[] and structured descriptors', () => {
  assert.deepEqual(
    normalizeSkillPickerInput([
      'legacy-skill',
      { name: 'rich-skill', description: 'Detailed help', source: 'workspace' },
    ]),
    [
      { name: 'legacy-skill', source: 'runner' },
      { name: 'rich-skill', description: 'Detailed help', source: 'workspace' },
    ],
  );
});

test('normalizeAdvertisedCommandsForSession bounds remote descriptions and validates skillSource', () => {
  const over = 'z'.repeat(NATIVE_SKILL_DESCRIPTION_MAX_CHARS + 50);
  const normalized = normalizeAdvertisedCommandsForSession([
    { name: '/brainstorm', source: 'skill', description: over, skillSource: 'workspace' },
    { name: 'compact', source: 'runner', description: 'Compact' },
  ]);
  assert.equal(normalized?.length, 2);
  assert.equal(normalized?.[0]?.name, 'brainstorm');
  assert.equal(normalized?.[0]?.description?.length, NATIVE_SKILL_DESCRIPTION_MAX_CHARS);
  assert.equal(normalized?.[0]?.skillSource, 'workspace');
});

test('skillRunPrompt builds explicit direct execution prompts with optional arguments', () => {
  assert.equal(skillRunPrompt('pr-review'), '/pr-review');
  assert.equal(
    skillRunPrompt('/pr-review', '  #42 focus on auth  '),
    '/pr-review #42 focus on auth',
  );
});

test('next-turn tokens go in front of the draft without repeating present tokens', () => {
  assert.equal(draftWithSkillTokens('', ['a', 'b']), '/a /b ');
  assert.equal(draftWithSkillTokens('fix it', ['a']), '/a fix it');
  assert.equal(draftWithSkillTokens('/a fix it', ['a', 'b']), '/b /a fix it');
  assert.equal(draftWithSkillTokens('/a fix', ['a']), '/a fix');
  assert.equal(draftWithSkillTokens('', ['review #12']), '/review #12 ');
  assert.equal(draftWithSkillTokens('/review #12', ['review #12']), '/review #12');
  // Substring prefix (/review #12 inside /review #123) must not suppress the new invocation.
  assert.equal(draftWithSkillTokens('/review #123', ['review #12']), '/review #12 /review #123');
});

test('the session attach message names every chosen skill', () => {
  assert.equal(
    skillsForSessionMessage(['a', 'b']),
    'Load and follow these skills for the rest of this session: /a /b',
  );
});
