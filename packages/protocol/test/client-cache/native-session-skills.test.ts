import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  draftWithSkillTokens,
  nativeSessionSkillNames,
  skillsForSessionMessage,
} from '../../src/client-cache/native-session-skills.js';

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

test('next-turn tokens go in front of the draft without repeating present tokens', () => {
  assert.equal(draftWithSkillTokens('', ['a', 'b']), '/a /b ');
  assert.equal(draftWithSkillTokens('fix it', ['a']), '/a fix it');
  assert.equal(draftWithSkillTokens('/a fix it', ['a', 'b']), '/b /a fix it');
  assert.equal(draftWithSkillTokens('/a fix', ['a']), '/a fix');
});

test('the session attach message names every chosen skill', () => {
  assert.equal(
    skillsForSessionMessage(['a', 'b']),
    'Load and follow these skills for the rest of this session: /a /b',
  );
});
