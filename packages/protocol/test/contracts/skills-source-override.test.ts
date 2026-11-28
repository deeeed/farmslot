import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isExecutionTemplateReference,
  isSkillsSourceOverrideProvenance,
  isTemplateProvenance,
  isValidSkillsOverridePath,
  isValidSkillsRef,
  normalizeSkillsSourceOverrideInput,
  toPortableSkillsSourceOverride,
} from '../../src/index.js';

const SAMPLE_SHA = 'a'.repeat(40);
const SAMPLE_DIGEST = 'b'.repeat(64);
const SAMPLE_TEMPLATE_SHA = 'c'.repeat(64);

test('isValidSkillsOverridePath accepts clean absolute paths and rejects traversal/injection/roots', () => {
  assert.equal(isValidSkillsOverridePath('/Users/example/dev/metamask/skills-loop-2'), true);
  assert.equal(isValidSkillsOverridePath('/tmp/skills-worktree_v1.2+eval'), true);
  assert.equal(isValidSkillsOverridePath('/private/tmp/skills-worktree'), true);
  assert.equal(isValidSkillsOverridePath('/var/folders/ab/cd/T/skills-eval'), true);
  assert.equal(isValidSkillsOverridePath('/private/var/folders/ab/cd/T/skills-eval'), true);

  for (const bad of [
    '',
    'relative/path',
    './skills',
    '../skills',
    '/Users/example/../escape',
    '/Users/example/./skills',
    '/Users/example//skills',
    '/tmp/evil;id',
    '/tmp/evil$(whoami)',
    '/tmp/evil`id`',
    '/tmp/evil|cat',
    '/tmp/evil\nnewline',
    '/tmp/with space',
    '/',
    '/etc',
    '/etc/passwd',
    '/private/etc/hosts',
    '/usr',
    '/usr/local/bin',
    '/var',
    '/var/db/secret',
    '/private/var/log/system',
    '/System',
    '/System/Library/CoreServices',
    '/bin/sh',
    '/dev/null',
    '/proc/self',
    '/sys/kernel',
    '/tmp',
    '/private/tmp',
    '/private',
    '/Users',
    '/Volumes',
  ]) {
    assert.equal(
      isValidSkillsOverridePath(bad),
      false,
      `expected path rejected: ${JSON.stringify(bad)}`,
    );
  }
});

test('isValidSkillsRef accepts safe refs and rejects option injection and traversal', () => {
  assert.equal(isValidSkillsRef('main'), true);
  assert.equal(isValidSkillsRef('eval/loop-2'), true);
  assert.equal(isValidSkillsRef('v1.2.3-rc.1'), true);
  assert.equal(isValidSkillsRef(SAMPLE_SHA), true);

  for (const bad of [
    '',
    '-flag',
    '--upload-pack=evil',
    'feat..main',
    'feat//double',
    'feat@{0}',
    'feat/trailing/',
    'feat/trailing.',
    'feat/.hidden',
    'feat/foo.lock',
    'feat;id',
    'feat$(id)',
    'feat with space',
  ]) {
    assert.equal(isValidSkillsRef(bad), false, `expected ref rejected: ${JSON.stringify(bad)}`);
  }
});

test('normalizeSkillsSourceOverrideInput handles omitted, path, ref, combined, and invalid inputs', () => {
  assert.equal(normalizeSkillsSourceOverrideInput({}), undefined);
  assert.deepEqual(
    normalizeSkillsSourceOverrideInput({ skillsSourceOverride: '/tmp/skills-eval' }),
    { path: '/tmp/skills-eval' },
  );
  assert.deepEqual(normalizeSkillsSourceOverrideInput({ skillsRef: 'eval/loop-2' }), {
    ref: 'eval/loop-2',
  });
  assert.deepEqual(
    normalizeSkillsSourceOverrideInput({
      skillsSourceOverride: { path: '/tmp/skills-eval', ref: 'eval/loop-2' },
      skillsRef: 'eval/loop-2',
    }),
    { path: '/tmp/skills-eval', ref: 'eval/loop-2' },
  );

  assert.throws(
    () => normalizeSkillsSourceOverrideInput({ skillsSourceOverride: {} }),
    /requires a local path, a local ref, or both/,
  );
  assert.throws(
    () =>
      normalizeSkillsSourceOverrideInput({
        skillsSourceOverride: { path: '/tmp/skills-eval', ref: 'loop-1' },
        skillsRef: 'loop-2',
      }),
    /Conflicting Skills refs/,
  );
  assert.throws(
    () =>
      normalizeSkillsSourceOverrideInput({
        skillsSourceOverride: { path: '/tmp/skills-eval', extra: 'nope' } as never,
      }),
    /unsupported field/,
  );
  assert.throws(
    () => normalizeSkillsSourceOverrideInput({ skillsSourceOverride: '/tmp/evil;id' }),
    /Invalid skillsSourceOverride path/,
  );
  assert.throws(
    () => normalizeSkillsSourceOverrideInput({ skillsRef: '--upload-pack=evil' }),
    /Invalid skillsRef/,
  );
});

test('portable provenance guards validate skillsSourceOverride and reject leaked local paths', () => {
  const portable = toPortableSkillsSourceOverride({
    mode: 'path',
    requestedRef: 'eval/loop-2',
    resolvedPath: '/tmp/local-only-path',
    resolvedSha: SAMPLE_SHA,
    dirty: true,
    digest: SAMPLE_DIGEST,
  });
  assert.equal('resolvedPath' in portable, false);
  assert.equal(isSkillsSourceOverrideProvenance(portable), true);
  assert.equal(
    isSkillsSourceOverrideProvenance({ ...portable, resolvedPath: '/tmp/leaked' }),
    false,
  );

  assert.equal(
    isExecutionTemplateReference({
      id: 'dev/default',
      sourceId: 'skills-local',
      flow: 'dev',
      platforms: ['*'],
      labels: [],
      relativePath: 'dev/default.md',
      sourceRevision: SAMPLE_SHA,
      sourceDirty: true,
      sha256: SAMPLE_TEMPLATE_SHA,
      skillsSourceOverride: portable,
    }),
    true,
  );

  assert.equal(
    isExecutionTemplateReference({
      id: 'dev/default',
      sourceId: 'skills-local',
      flow: 'dev',
      platforms: ['*'],
      labels: [],
      relativePath: 'dev/default.md',
      sha256: SAMPLE_TEMPLATE_SHA,
      skillsSourceOverride: { ...portable, resolvedPath: '/tmp/leaked' },
    }),
    false,
  );

  assert.equal(
    isTemplateProvenance({
      kind: 'task-template',
      flowType: 'dev',
      project: 'farmslot-farm',
      role: 'worker',
      templatePath: 'dev/default.md',
      templateName: 'default.md',
      contentHash: SAMPLE_TEMPLATE_SHA,
      skillsSourceOverride: portable,
      source: 'external',
      renderedAt: '2026-11-28T00:00:00.000Z',
    }),
    true,
  );
});
