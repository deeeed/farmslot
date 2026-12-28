import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildProposal } from './curate-changelog.mjs';
import { applyCut } from './cut-release.mjs';

const APP = 'apps/companion';
const NOTES = `${APP}/src/generated/release-notes.json`;
const WRITTEN = ['Written for 0.18.0'];

function repo(
  t,
  { version = '0.18.0', notesVersion = '0.18.0', tags = ['companion-v0.17.0'] } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), 'pre-bumped-cut-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  write('package.json', JSON.stringify({ private: true, workspaces: ['apps/*'] }));
  write(`${APP}/package.json`, JSON.stringify({ name: '@farmslot/mobile', version }));
  write(
    `${APP}/CHANGELOG.md`,
    '# Changelog\n\n## Unreleased\n\n- Active-development baseline.\n\n## 0.17.0 - 2026-12-09\n\n- Old.\n',
  );
  write(`${APP}/.changes/feat-new.md`, '- Add a new screen.\n');
  write(NOTES, JSON.stringify({ version: notesVersion, date: '2026-12-01', items: WRITTEN }));
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: base');
  for (const tag of tags) git('tag', tag);

  const cut = (bump) => {
    const proposal = buildProposal({ groupId: 'companion', bump, repoRoot: root });
    applyCut(proposal, false, { repoRoot: root, date: '2026-12-28', log: () => {} });
    const read = (file) => readFileSync(path.join(root, file), 'utf8');
    return {
      version: JSON.parse(read(`${APP}/package.json`)).version,
      changelog: read(`${APP}/CHANGELOG.md`),
      notes: JSON.parse(read(NOTES)),
    };
  };
  return { root, cut, write };
}

test('a cut keeps a version that was bumped ahead of it, with its notes', (t) => {
  const { cut, write } = repo(t);
  const first = cut('minor');
  assert.equal(first.version, '0.18.0');
  assert.match(first.changelog, /## 0\.18\.0 - 2026-12-28\n\n- Add a new screen\./);
  assert.deepEqual(first.notes, { version: '0.18.0', date: '2026-12-28', items: WRITTEN });

  // Once cut, the version is taken even before its tag exists.
  write(`${APP}/.changes/feat-next.md`, '- Add another screen.\n');
  const second = cut('minor');
  assert.equal(second.version, '0.19.0');
  assert.deepEqual(second.notes.items, ['another screen']);
});

test('the bump counts from the last released version', (t) => {
  assert.equal(repo(t).cut('patch').version, '0.18.0');
  const major = repo(t).cut('major');
  assert.equal(major.version, '1.0.0');
  assert.deepEqual(major.notes.items, ['a new screen'], 'notes written for 0.18.0 do not move');

  const first = repo(t);
  first.write(`${APP}/CHANGELOG.md`, '# Changelog\n\n## Unreleased\n');
  assert.equal(first.cut('minor').version, '0.18.0', 'nothing was released yet');
});

test('a cut bumps as usual when the version was released', (t) => {
  assert.equal(repo(t, { version: '0.17.0' }).cut('minor').version, '0.18.0');
  const tagged = repo(t, { tags: ['companion-v0.17.0', 'companion-v0.18.0'] }).cut('minor');
  assert.equal(tagged.version, '0.19.0');
  assert.deepEqual(tagged.notes.items, ['a new screen']);
});

test('a cut stops when it cannot look up the release tag', (t) => {
  const { root, cut } = repo(t);
  rmSync(path.join(root, '.git'), { recursive: true });
  assert.throws(() => cut('minor'), /Cannot look up the companion-v0\.18\.0 tag/);
});

test('notes of an older version are not carried into the cut', (t) => {
  assert.deepEqual(repo(t, { notesVersion: '0.17.0' }).cut('minor').notes, {
    version: '0.18.0',
    date: '2026-12-28',
    items: ['a new screen'],
  });
});
