import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { EVIDENCE_REVIEW_BUNDLE_SCHEMA, type EvidenceReviewBundle } from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import { CORE_ACTION_MANIFEST } from '../src/core-action-manifest.js';
import { renderEvidencePrMarkdown } from '../src/harness/evidence-pr-markdown.js';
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
  fs.writeFileSync(path.join(root, 'app.js'), 'one');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('remote', 'add', 'origin', origin);
  const runDir = path.join(root, 'run');
  fs.mkdirSync(runDir);
  const summary = (value: object) =>
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(value));
  const head = git('rev-parse', 'HEAD');
  summary({ sourceCommit: head, sourceDirty: false, sourceRoot: '..' });
  return { root, git, head, runDir, summary };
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

test('a checkout the run changed, or that moved on, no longer proves the commit', (t) => {
  const { root, git, head, runDir } = checkout(t, 'git@github.com:acme/notes.git');
  const given = { base: head };
  fs.writeFileSync(path.join(root, 'app.js'), 'rewritten by a build step');
  assert.throws(() => runEvidenceRevision(runDir, given), { code: 'EVIDENCE_SOURCE_CHANGED' });
  git('commit', '-qam', 'next');
  assert.throws(() => runEvidenceRevision(runDir, given), { code: 'EVIDENCE_SOURCE_CHANGED' });
  assert.equal(runEvidenceRevision(runDir, { ...given, head }).headSha, head);
});

test('the base comes from the default branch, never from another that happens to match', (t) => {
  const { git, head, runDir } = checkout(t, 'git@github.com:acme/notes.git');
  git('update-ref', 'refs/remotes/origin/main', head);
  const unrelated = git('commit-tree', `${head}^{tree}`, '-m', 'unrelated');
  git('tag', 'origin/main', unrelated);
  git('tag', 'refs/remotes/origin/HEAD', unrelated);
  assert.equal(runEvidenceRevision(runDir, {}).baseSha, head);
  git('update-ref', 'refs/remotes/origin/trunk', unrelated);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.throws(() => runEvidenceRevision(runDir, {}), { code: 'EVIDENCE_REVISION_UNKNOWN' });
});

test('bundle text stays plain words in the pull request, and a failed run says so', () => {
  const criterion = {
    id: 'AC-1',
    text: 'See https://example.com, www.example.com, @octocat, #12 | <b>`x`</b>\nnext',
    registration: 'registered' as const,
    verdict: 'proven' as const,
    cases: [],
    counts: { proven: 0, failed: 0, missing: 0, scopeReview: 0 },
  };
  const bundle: EvidenceReviewBundle = {
    schema: EVIDENCE_REVIEW_BUNDLE_SCHEMA,
    task: { initialAsk: 'Ask.' },
    repo: { name: 'acme/notes', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
    run: { id: 'run', recipe: 'Recipe', endedAt: '2026-01-01T00:00:00.000Z', producer: 'test' },
    criteria: [criterion],
    story: [],
    policy: { mode: 'stills', tier: 'org' },
    redaction: { scrubber: 'none', version: 1 },
  };
  const passed = renderEvidencePrMarkdown(bundle, true);
  // The exact text GitHub's renderer leaves without a link, a mention or markup.
  assert.ok(
    passed.includes(
      '| See https\u200b://example.com, www\u200b.example.com, @\u200boctocat, #\u200b12 \\| &lt;b&gt;\\`x\\`&lt;/b&gt; next |',
    ),
    passed,
  );
  assert.doesNotMatch(passed, /run failed/u);
  assert.match(renderEvidencePrMarkdown(bundle, false), /^❌ The recipe run failed\.$/mu);
});
