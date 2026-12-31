import assert from 'node:assert/strict';
import test from 'node:test';

import { compareThreeWay, compareTrees, mergeProjectJson, type Verdict } from './pack-compare.js';
import { PackOperationError } from './pack-error.js';
import {
  assertPackRef,
  packSourceUrl,
  recordedPackSource,
  withoutCredentialsIn,
  withoutUrlCredentials,
} from './pack-source.js';

test('the three-way table', () => {
  const equal = (a: string, b: string) => a === b;
  // [base ('?' = no base known), local, upstream, verdict]; undefined = absent.
  const table: Array<[string | undefined, string | undefined, string | undefined, Verdict]> = [
    ['a', 'a', 'a', 'same'],
    ['a', 'a', 'b', 'take-upstream'],
    ['a', 'a', undefined, 'take-upstream'],
    [undefined, undefined, 'b', 'take-upstream'],
    ['a', 'x', 'a', 'keep-local'],
    ['a', undefined, 'a', 'keep-local'],
    [undefined, 'x', undefined, 'keep-local'],
    ['a', 'x', 'x', 'same'],
    ['a', 'x', 'b', 'conflict'],
    ['a', undefined, 'b', 'conflict'],
    ['a', 'x', undefined, 'conflict'],
    [undefined, 'x', 'b', 'conflict'],
    ['?', 'x', 'b', 'conflict'],
    ['?', 'x', undefined, 'conflict'],
    ['?', undefined, 'b', 'conflict'],
  ];
  for (const [base, local, upstream, verdict] of table)
    assert.equal(
      compareThreeWay(base === '?' ? undefined : { value: base }, local, upstream, equal),
      verdict,
      JSON.stringify({ base, local, upstream }),
    );
});

test('project.json merges by key, and settings by the key inside them', () => {
  const REFUSE = { overwrite: false, overwriteSettings: false };
  const base = { repo_url: 'a', qa: { n: 1 }, defaults: { runner: 'x', model: 'm' } };
  const local = {
    ...base,
    defaults: { runner: 'mine', model: 'm' },
    auto_recovery: { enabled: true },
    backlog: { auto_dispatch: { enabled: true } },
  };
  const upstream = { repo_url: 'b', qa: { n: 2 }, defaults: { runner: 'x', model: 'm2' } };
  const merged = mergeProjectJson(base, local, upstream, REFUSE);
  assert.deepEqual(merged.value, {
    repo_url: 'b',
    qa: { n: 2 },
    defaults: { runner: 'mine', model: 'm2' },
    auto_recovery: local.auto_recovery,
    backlog: local.backlog,
  });
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(merged.kept, [
    'defaults.runner',
    'auto_recovery.enabled',
    'backlog.auto_dispatch',
  ]);

  // Both sides changed one setting: a sync where the pack wins still keeps it, consent does not.
  const theirs = { ...upstream, defaults: { runner: 'theirs', model: 'm' } };
  const pick = (overwriteSettings: boolean) =>
    mergeProjectJson(base, local, theirs, { overwrite: true, overwriteSettings });
  assert.deepEqual(pick(false).conflicts, ['defaults.runner']);
  assert.deepEqual(pick(false).value.defaults, { runner: 'mine', model: 'm' });
  assert.deepEqual(pick(true).value.defaults, { runner: 'theirs', model: 'm' });

  // No recorded base: settings are the operator's, any other difference is a conflict.
  const unknown = mergeProjectJson(undefined, local, upstream, REFUSE);
  assert.deepEqual(unknown.conflicts, ['repo_url', 'qa']);
  // A key the installed copy lacks may have been removed on purpose; a default it lacks is new.
  const { qa: _removed, ...withoutQa } = local;
  assert.deepEqual(mergeProjectJson(undefined, withoutQa, upstream, REFUSE).conflicts, [
    'repo_url',
    'qa',
  ]);
  assert.deepEqual(unknown.value.auto_recovery, local.auto_recovery);
});

test('a local file where the pack now needs a directory is a conflict, not a silent loss', () => {
  const tree = (files: Record<string, string>) =>
    new Map(Object.entries(files).map(([rel, text]) => [rel, Buffer.from(text)]));
  const base = tree({ 'a.md': '1' });
  for (const [mine, theirs] of [
    ['hooks', 'hooks/run.sh'],
    ['hooks/run.sh', 'hooks'],
  ]) {
    const { files, keep } = compareTrees(
      base,
      tree({ 'a.md': '1', [mine]: 'mine' }),
      tree({ 'a.md': '1', [theirs]: 'theirs' }),
      () => false,
    );
    assert.equal(files.find(({ rel }) => rel === mine)?.change, 'conflict');
    assert.deepEqual(keep, [mine]);
  }
});

test('source and ref rules', () => {
  assert.equal(
    packSourceUrl('git@example.test:acme/pack.git'),
    packSourceUrl('ssh://git@example.test/acme/pack'),
  );
  for (const source of [
    'https://token@example.test/acme/pack',
    'https://user:hunter2@example.test/acme/pack',
    'https://example.test/acme/pack?token=hunter2',
    'http://example.test/acme/pack',
    'ext::sh -c hunter2',
  ])
    assert.throws(
      () => packSourceUrl(source),
      (error: unknown) =>
        error instanceof PackOperationError &&
        error.code === 'SOURCE_REFUSED' &&
        !/hunter2|token@/.test(error.message),
      source,
    );
  assert.equal(
    recordedPackSource('https://user:hunter2@example.test/acme/pack.git'),
    'https://example.test/acme/pack.git',
  );
  assert.equal(recordedPackSource('/packs/local'), '/packs/local');
  for (const [dirty, clean] of [
    ['ssh://git:hunter2@example.test/a/b', 'ssh://git@example.test/a/b'],
    ['https://example.test/a/b?token=hunter2#x', 'https://example.test/a/b'],
    ['https://hunter2@example.test/a/b', 'https://example.test/a/b'],
    ['git@example.test:a/b.git', 'git@example.test:a/b.git'],
  ])
    assert.equal(withoutUrlCredentials(dirty), clean);
  assert.equal(
    withoutCredentialsIn("fatal: unable to access 'https://u:hunter2@example.test/a/': 403"),
    "fatal: unable to access 'https://example.test/a/': 403",
  );
  for (const ref of ['main', 'v1.2.3', 'feat/x', 'a'.repeat(40)])
    assert.equal(assertPackRef(ref), ref);
  for (const ref of ['', '--upload-pack=x', 'a b', 'a..b', 'a:b', '+refs/*'])
    assert.throws(() => assertPackRef(ref), PackOperationError, ref);
});
