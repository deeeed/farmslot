import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NATIVE_SKILL_DESCRIPTION_MAX_CHARS } from '@farmslot/protocol';

import {
  clearSkillDiscoveryCache,
  discoverWorkspaceSkillCommands,
  getSkillDiscoveryCacheStats,
  parseSkillFrontmatter,
} from './skill-discovery.js';

async function writeSkill(root: string, dirName: string, markdown: string): Promise<string> {
  const dir = join(root, dirName);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  await writeFile(file, markdown, 'utf8');
  return file;
}

test('parseSkillFrontmatter parses inline, quoted, folded, and literal descriptions with 200-char bound', () => {
  const longText = 'word '.repeat(60).trim();
  const parsed = parseSkillFrontmatter(
    [
      '---',
      "name: 'verify-ui'",
      'description: |',
      `  ${longText}`,
      'argument-hint: "<route>"',
      '---',
      '# Verify UI',
    ].join('\n'),
  );
  assert.equal(parsed.name, 'verify-ui');
  assert.equal(parsed.argumentHint, '<route>');
  assert.ok(parsed.description);
  assert.equal(parsed.description.length, NATIVE_SKILL_DESCRIPTION_MAX_CHARS);
  assert.ok(parsed.description.endsWith('…'));

  assert.deepEqual(parseSkillFrontmatter('# No frontmatter here\nJust body'), {});
});

test('discoverWorkspaceSkillCommands caches directory listings and SKILL.md parses by mtime', async (t) => {
  clearSkillDiscoveryCache();
  const root = await mkdtemp(join(tmpdir(), 'farmslot-skill-mtime-'));
  t.after(() => {
    clearSkillDiscoveryCache();
    return rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const wsSkills = join(cwd, '.agents', 'skills');
  const userSkills = join(home, '.agents', 'skills');

  const reviewFile = await writeSkill(
    wsSkills,
    'review-pr',
    '---\nname: review-pr\ndescription: Review pull requests cleanly\n---\n',
  );
  const standupFile = await writeSkill(
    userSkills,
    'standup',
    '---\nname: standup\ndescription: Summarize daily activity\n---\n',
  );
  // Freshly written files have racy timestamps (within RACY_STAMP_MS) so consecutive reads
  // intentionally re-read until the stamps settle, preventing missed same-tick edits.
  const settledAt = new Date(Date.now() - 10_000);
  await Promise.all([
    utimes(reviewFile, settledAt, settledAt),
    utimes(standupFile, settledAt, settledAt),
    utimes(wsSkills, settledAt, settledAt),
    utimes(userSkills, settledAt, settledAt),
  ]);

  // First discovery populates both root and file caches.
  const first = discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.agents/skills'] });
  assert.deepEqual(first, [
    {
      name: 'review-pr',
      description: 'Review pull requests cleanly',
      source: 'skill',
      skillSource: 'workspace',
    },
    {
      name: 'standup',
      description: 'Summarize daily activity',
      source: 'skill',
      skillSource: 'user',
    },
  ]);
  const afterFirst = getSkillDiscoveryCacheStats();
  assert.equal(afterFirst.dirReads, 2);
  assert.equal(afterFirst.fileReads, 2);
  assert.equal(afterFirst.dirCacheHits, 0);
  assert.equal(afterFirst.fileCacheHits, 0);

  // Second discovery against settled, unchanged mtimes hits caches with zero additional disk reads.
  const second = discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.agents/skills'] });
  assert.deepEqual(second, first);
  const afterSecond = getSkillDiscoveryCacheStats();
  assert.equal(afterSecond.dirReads, 2);
  assert.equal(afterSecond.fileReads, 2);
  assert.equal(afterSecond.dirCacheHits, 2);
  assert.equal(afterSecond.fileCacheHits, 2);

  // Editing one SKILL.md invalidates only that file while keeping the other cached.
  await writeFile(
    reviewFile,
    '---\nname: review-pr\ndescription: Updated PR review checklist and diff triage\n---\n',
    'utf8',
  );
  const updatedAt = new Date(Date.now() - 5_000);
  await utimes(reviewFile, updatedAt, updatedAt);

  const third = discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.agents/skills'] });
  assert.equal(
    third.find((skill) => skill.name === 'review-pr')?.description,
    'Updated PR review checklist and diff triage',
  );
  const afterThird = getSkillDiscoveryCacheStats();
  assert.equal(afterThird.dirReads, 2);
  assert.equal(afterThird.fileReads, 3);
  assert.equal(afterThird.fileCacheHits, 3);

  // Adding a new skill directory invalidates that root's listing cache.
  const triageFile = await writeSkill(
    wsSkills,
    'triage-bugs',
    '---\nname: triage-bugs\ndescription: Group failing tests by root cause\n---\n',
  );
  await utimes(triageFile, updatedAt, updatedAt);
  await utimes(wsSkills, updatedAt, updatedAt);

  const fourth = discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.agents/skills'] });
  assert.deepEqual(
    fourth.map((skill) => `${skill.name}:${skill.skillSource}`),
    ['review-pr:workspace', 'triage-bugs:workspace', 'standup:user'],
  );
  const afterFourth = getSkillDiscoveryCacheStats();
  assert.equal(afterFourth.dirReads, 3);
  assert.equal(afterFourth.fileReads, 4);

  // A freshly written file with a racy timestamp (now) re-reads instead of trusting the cache.
  await writeFile(
    reviewFile,
    '---\nname: review-pr\ndescription: Racy same-tick update\n---\n',
    'utf8',
  );
  const fifth = discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.agents/skills'] });
  assert.equal(
    fifth.find((skill) => skill.name === 'review-pr')?.description,
    'Racy same-tick update',
  );
  const afterFifth = getSkillDiscoveryCacheStats();
  assert.equal(afterFifth.fileReads, 5);
  // Repeating immediately while reviewFile's stamp is still racy re-reads it again.
  discoverWorkspaceSkillCommands(cwd, { HOME: home }, { roots: ['.agents/skills'] });
  assert.equal(getSkillDiscoveryCacheStats().fileReads, 6);
});
