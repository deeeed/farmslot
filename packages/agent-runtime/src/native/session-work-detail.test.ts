import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  createWorkUnit,
  proveWorkUnit,
  putWorkUnit,
  replyToWorkUnit,
  resolveWorkRoot,
} from '../observable-work/index.js';

import { git, settled, start, treeDigest, worktree } from './session-work.test-support.js';
import {
  parseShortStat,
  parseStatus,
  signatureKind,
  WorktreeGitCache,
} from './session-work-git.js';

const steps = [
  { id: 's1', title: 'Schema', status: 'done', note: 'In', files: ['src/a.ts'] },
  { id: 's2', title: 'Tests', status: 'in_progress', evidence: ['token=abcdef123456 passed'] },
];

test('the detail has the whole unit, its run and the branch, and reading it writes nothing', async (t) => {
  const { base, cwd, root, observer, row } = worktree(t);
  writeFileSync(path.join(cwd, 'a.txt'), 'one\ntwo\n');
  git(cwd, 'add', 'a.txt');
  git(cwd, 'commit', '-q', '-m', 'second');
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  git(cwd, 'checkout', '-q', '-b', 'feat/x');
  const created = start(root, { steps });
  writeFileSync(path.join(base, 'report.txt'), 'all green\n');
  const { snapshot } = await proveWorkUnit(
    created.id,
    1,
    {
      argv: ['sh', '-c', 'echo SECRET_TOKEN=hunter2hunter2; echo done'],
      cwd,
      attach: [path.join(base, 'report.txt')],
      recorder: 'test',
      check: 'canary',
      report: { breakPaths: { caught: 2, total: 2 }, reviewVerdict: 'approved' },
    },
    { root },
  );
  const head = snapshot.proof!.headSha!;
  writeFileSync(path.join(cwd, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(cwd, 'new file.txt'), 'x\n');
  await observer.list([row], 'me');
  const before = treeDigest(base);
  const { work } = await observer.detail(row, 'me');
  assert.ok(work?.proof?.run && work.git);
  assert.deepEqual(
    [work.summary.freshness, work.summary.verifiedPass, work.summary.headSha],
    ['verified', true, head.slice(0, 12)],
  );
  assert.deepEqual(
    work.steps.map(({ title, note, files, evidence }) => [title, note, files, evidence]),
    [
      ['Schema', 'In', ['src/a.ts'], undefined],
      ['Tests', undefined, undefined, ['token=[redacted] passed']],
    ],
  );
  assert.deepEqual(work.proof.checks, [{ name: 'canary', status: 'pass' }]);
  assert.deepEqual(work.proof.breakPaths, { caught: 2, total: 2 });
  assert.match(work.proof.run.command, /^sh -c echo SECRET_TOKEN=\[redacted\]/);
  assert.deepEqual(
    { ...work.git, headSha: undefined },
    {
      branch: 'feat/x',
      headSha: undefined,
      base: 'origin/main',
      ahead: 1,
      diffstat: { added: 3, deleted: 0, files: 1 },
      dirtyFiles: [
        { path: 'a.txt', status: 'M' },
        { path: 'new file.txt', status: '?' },
      ],
      dirtyCount: 2,
      signature: { kind: 'none', status: 'none' },
    },
  );
  const [report] = work.proof.run.attachments;
  const opened = await observer.detail(row, 'me', { artifact: report!.sha256 });
  assert.deepEqual(opened.artifact, {
    name: 'report.txt',
    sha256: report!.sha256,
    kind: 'text',
    text: 'all green\n',
    truncated: false,
  });
  const log = await observer.detail(row, 'me', { artifact: work.proof.run.log.sha256 });
  assert.ok(log.artifact?.kind === 'text');
  assert.equal(log.artifact.text, 'SECRET_TOKEN=[redacted]\ndone\n');
  // A digest the current proof does not name is not served, whatever is stored under it.
  assert.equal(
    (await observer.detail(row, 'me', { artifact: 'f'.repeat(64) })).artifact,
    undefined,
  );
  assert.equal(treeDigest(base), before);
});

test('a new commit makes a verified proof stale, in the row and in the detail', async (t) => {
  const { cwd, root, observer, row, read, until } = worktree(t);
  const unit = start(root);
  await proveWorkUnit(unit.id, 1, { argv: ['true'], cwd, recorder: 'test' }, { root });
  assert.equal((await read())?.freshness, 'verified');
  await settled();
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'moved');
  const stale = await until((work) => work?.freshness === 'stale');
  assert.equal(stale?.verifiedPass, false);
  const { work } = await observer.detail(row, 'me');
  assert.deepEqual([work?.summary.freshness, work?.proof?.targetMatch], ['stale', 'mismatch']);
  assert.notEqual(work?.git?.headSha, work?.proof?.headSha);
  assert.equal(work?.git?.headSha.slice(0, 12), stale?.headSha);
});

test('a proof in a format nobody here reads is stale on another commit, never verified', async (t) => {
  const { cwd, root, read } = worktree(t);
  const head = execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const proof = { format: 'org.example.report', digest: `sha256:${'5d'.repeat(32)}` };
  const unit = start(root, { proof: { ...proof, headSha: head } });
  assert.equal((await read())?.freshness, 'unverified');
  putWorkUnit(unit.id, 1, { proof: { ...proof, headSha: 'a'.repeat(40) } }, { root });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await read())?.freshness, 'stale');
});

test('v1 counts and v1.1 steps read as before, and questions are in the log', async (t) => {
  const { root, observer, row } = worktree(t);
  const unit = createWorkUnit(
    {
      producer: 'org.example.agent',
      title: 'Counts',
      state: 'running',
      plan: { total: 3, done: 1 },
    },
    { root, now: () => Date.now() - 60_000 },
  );
  const plain = (await observer.detail(row, 'me')).work;
  assert.deepEqual([plain?.steps, plain?.asks, plain?.proof], [[], [], undefined]);
  assert.equal(plain?.summary.freshness, undefined);
  putWorkUnit(
    unit.id,
    1,
    { state: 'blocked', ask: { text: 'Go?', choices: { y: 'Yes', n: 'No' } } },
    { root },
  );
  replyToWorkUnit(unit.id, 2, 'y', { root });
  await new Promise((resolve) => setTimeout(resolve, 400));
  await observer.list([row], 'me');
  const [ask] = (await observer.detail(row, 'me')).work!.asks;
  assert.deepEqual(
    [ask?.id, ask?.status, ask?.reply, ask?.options],
    [
      'q2',
      'open',
      'y',
      [
        { key: 'y', label: 'Yes' },
        { key: 'n', label: 'No' },
      ],
    ],
  );
  for (const other of [
    { ...row, workerManaged: true },
    { ...row, state: 'closed' as const },
  ])
    assert.deepEqual(await observer.detail(other, 'me'), { work: null });
});

test('looking at a branch runs no program its repository configures', async (t) => {
  const { base, cwd, root, observer, row } = worktree(t);
  const marker = path.join(base, 'ran');
  const hook = path.join(base, 'hook.sh');
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
  for (const key of ['core.fsmonitor', 'diff.external', 'gpg.ssh.program', 'core.pager'])
    git(cwd, 'config', key, hook);
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(path.join(cwd, 'a.txt'), 'x\n');
  // `git add` itself may run the monitor; only what the read runs counts.
  git(cwd, '-c', 'core.fsmonitor=false', 'add', 'a.txt');
  start(root);
  assert.equal((await observer.detail(row, 'me')).work?.git?.dirtyCount, 1);
  assert.equal(existsSync(marker), false);
});

test('a changed file is counted without the filter its repository configures', async (t) => {
  const { base, cwd, root, observer, row } = worktree(t);
  const marker = path.join(base, 'filtered');
  const hook = path.join(base, 'filter.sh');
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
  chmodSync(hook, 0o755);
  // A name with `=` cannot be overridden with `-c`, and `required` fails the read without a filter.
  for (const name of ['big', 'a=b.c']) {
    git(cwd, 'config', `filter.${name}.clean`, hook);
    git(cwd, 'config', `filter.${name}.required`, 'true');
  }
  writeFileSync(path.join(cwd, '.gitattributes'), '*.bin filter=big\n*.dat filter=a=b.c\n');
  for (const name of ['x.bin', 'x.dat']) writeFileSync(path.join(cwd, name), 'one\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'filtered');
  assert.ok(existsSync(marker), 'the filter is a real one');
  git(cwd, 'config', 'filter.big.process', hook);
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  rmSync(marker);
  for (const name of ['x.bin', 'x.dat']) writeFileSync(path.join(cwd, name), 'one\ntwo\n');
  start(root);
  const found = (await observer.detail(row, 'me')).work?.git;
  assert.equal(found?.dirtyCount, 2);
  assert.deepEqual(found?.diffstat, { added: 2, deleted: 0, files: 2 });
  assert.equal(existsSync(marker), false);
});

test('a detail read right after a commit judges the proof against that commit', async (t) => {
  const { cwd, root, observer, row, until } = worktree(t);
  const { id } = start(root);
  await proveWorkUnit(id, 1, { argv: ['true'], cwd, recorder: 'test' }, { root });
  await until((unit) => unit?.verifiedPass === true);
  await settled();
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'second');
  // No wait: the watch has not reported the commit yet.
  const { work } = await observer.detail(row, 'me');
  assert.deepEqual(
    [work?.summary.freshness, work?.summary.verifiedPass, work?.proof?.targetMatch],
    ['stale', false, 'mismatch'],
  );
  assert.equal(work?.git?.headSha.slice(0, 12), work?.summary.headSha);
});

test('looking at a partial clone downloads nothing', async (t) => {
  const { base, cwd: source, observer, row } = worktree(t);
  writeFileSync(path.join(source, 'a.txt'), 'one\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'old blob');
  git(source, 'branch', '-f', 'base');
  git(source, 'checkout', '-q', '-b', 'feat');
  writeFileSync(path.join(source, 'a.txt'), 'one\ntwo\n');
  git(source, 'commit', '-q', '-am', 'new blob');
  git(source, 'config', 'uploadpack.allowFilter', 'true');
  const cwd = path.join(base, 'partial');
  git(base, 'clone', '-q', '--filter=blob:none', '-b', 'feat', `file://${source}`, cwd);
  git(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/base');
  start(resolveWorkRoot({ cwd }).path);
  const before = treeDigest(path.join(cwd, '.git'));
  const found = (await observer.detail({ ...row, cwd }, 'me')).work?.git;
  assert.deepEqual([found?.branch, found?.ahead, found?.dirtyCount], ['feat', 1, 0]);
  assert.equal(found?.diffstat, undefined, 'the base blob is not here');
  assert.equal(treeDigest(path.join(cwd, '.git')), before);
});

test('Git output is read exactly', () => {
  const status = parseStatus(
    [
      '# branch.oid abc',
      '# branch.head (detached)',
      '1 .M N... 100644 100644 100644 a a with space.ts',
      '2 R. N... 100644 100644 100644 a b R100 new.ts',
      'old.ts',
      'u UU N... 1 2 3 4 a b c both.ts',
      '? loose',
      '',
    ].join('\0'),
  );
  assert.deepEqual(status, {
    headSha: 'abc',
    files: [
      { path: 'with space.ts', status: 'M' },
      { path: 'new.ts', status: 'R' },
      { path: 'both.ts', status: 'U' },
      { path: 'loose', status: '?' },
    ],
  });
  assert.deepEqual(parseShortStat(' 3 files changed, 1 insertion(+), 20 deletions(-)\n'), {
    added: 1,
    deleted: 20,
    files: 3,
  });
  assert.deepEqual(parseShortStat(''), { added: 0, deleted: 0, files: 0 });
  assert.equal(signatureKind('tree a\ngpgsig -----BEGIN SSH SIGNATURE-----\n x\n\nmsg'), 'ssh');
  assert.equal(signatureKind('tree a\ngpgsig -----BEGIN PGP SIGNATURE-----\n x\n\nmsg'), 'gpg');
  // A message that quotes a signature signs nothing.
  assert.equal(signatureKind('tree a\n\ngpgsig -----BEGIN SSH SIGNATURE-----'), 'none');
});

test('readers of one revision share a probe, and a new revision or HEAD gets its own', async () => {
  let now = 0;
  let probes = 0;
  const cache = new WorktreeGitCache(
    () => now,
    async () => {
      probes++;
      return undefined;
    },
  );
  await Promise.all([cache.read('/a', '1'), cache.read('/a', '1')]);
  assert.equal(probes, 1);
  await cache.read('/a', '2');
  assert.equal(probes, 2);
  await Promise.all([cache.read('/a', '2', 'r2'), cache.read('/a', '2', 'r2')]);
  assert.equal(probes, 3, 'a change right after a probe is not hidden by it');
  now = 60_000;
  await cache.read('/a', '2');
  assert.equal(probes, 4);
});
