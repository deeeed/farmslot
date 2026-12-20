import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import { CORE_ACTION_MANIFEST } from '../src/core-action-manifest.js';
import { runEvidenceRevision } from '../src/harness/evidence-revision.js';

test('the built-in manifest declares every core action except manual', () => {
  const core = createStandardCoreAdapters().map((adapter) => adapter.action);
  assert.deepEqual(
    Object.keys(CORE_ACTION_MANIFEST.actions).sort(),
    core.filter((action) => action !== 'manual').sort(),
  );
  // The runner validates the manifest, its schemas and its examples.
  createRecipeRunner({
    actionManifest: CORE_ACTION_MANIFEST,
    adapters: createStandardCoreAdapters({ actions: Object.keys(CORE_ACTION_MANIFEST.actions) }),
  });
});

function checkout(t: TestContext, origin: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-revision-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        ...args,
      ],
      { cwd: root, encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('remote', 'add', 'origin', origin);
  const runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  const summary = (value: object) =>
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(value));
  const head = git('rev-parse', 'HEAD');
  summary({ sourceCommit: head, sourceDirty: false, sourceRoot: '..' });
  return { git, head, runDir, summary };
}

test('a run names its repository from the usual remote spellings', (t) => {
  for (const origin of [
    'git@github.com:acme/notes.git',
    'https://github.com/acme/notes',
    'https://user:secret@github.com/acme/notes.git',
    'ssh://git@github.com:22/acme/notes.git',
  ]) {
    const { head, runDir } = checkout(t, origin);
    assert.deepEqual(runEvidenceRevision(runDir, { base: head }), {
      name: 'acme/notes',
      baseSha: head,
      headSha: head,
    });
  }
});

test('a revision the run cannot vouch for is refused, never guessed', (t) => {
  const { head, runDir, summary } = checkout(t, '/srv/git/notes.git');
  const refused = (given: Parameters<typeof runEvidenceRevision>[1], code: string) =>
    assert.throws(() => runEvidenceRevision(runDir, given), { code });
  refused({ base: head }, 'EVIDENCE_REVISION_UNKNOWN');
  refused({ repo: 'acme/notes' }, 'EVIDENCE_REVISION_UNKNOWN');
  summary({ sourceCommit: head, sourceDirty: true, sourceRoot: '..' });
  refused({ repo: 'acme/notes', base: head }, 'EVIDENCE_SOURCE_DIRTY');
  summary({});
  refused({}, 'EVIDENCE_REVISION_UNKNOWN');
  fs.rmSync(path.join(runDir, 'summary.json'));
  refused({}, 'EVIDENCE_RUN_UNFINISHED');
});
