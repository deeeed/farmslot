// Real Git repositories and a real move: what a prepare may take out of a slot checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { SlotVars } from '../core/config.js';

// Slot commands keep the environment from load time, so the stub `df` goes on PATH first. It
// reports another device only for a path containing `cross-volume`.
const dfStub = mkdtempSync(path.join(tmpdir(), 'nested-checkouts-df-'));
writeFileSync(
  path.join(dfStub, 'df'),
  `#!/bin/sh\nt="$2"; [ -d "$t" ] && t="$(cd "$t" && pwd -P)"\ncase "$t" in *cross-volume*) printf 'Filesystem\\n/dev/other\\n' ;; *) exec /bin/df "$@" ;; esac\n`,
);
chmodSync(path.join(dfStub, 'df'), 0o755);
process.env.PATH = `${dfStub}:${process.env.PATH}`;
test.after(() => rmSync(dfStub, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');
const { archiveSlotScaffolding, retainTaskCheckouts } = await import('./slot-scaffolding.js');
const { checkoutMoveCommand } = await import('./nested-checkout-move.js');
const { measureSlotRetention, retainWorkspaceCheckouts } = await import('./nested-checkouts.js');

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      ...['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'],
      ...['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always'],
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function fixture(t: test.TestContext, retention = 'retention') {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'nested-checkouts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  const source = path.join(root, 'skills');
  for (const dir of [repo, source]) {
    git(root, 'init', '-q', '-b', 'main', dir);
    writeFileSync(path.join(dir, 'README.md'), path.basename(dir));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'seed');
  }
  mkdirSync(path.join(root, retention));
  const retainedBase = path.join(root, retention, 'slot-retained');
  const vars = {
    slotId: 'fixture-slot',
    host: 'localhost',
    machine: 'fixture-node',
    sshTarget: '',
    remoteRepo: repo,
  } as SlotVars;
  const clone = (relative: string) => {
    mkdirSync(path.dirname(path.join(repo, relative)), { recursive: true });
    git(root, 'clone', '-q', source, path.join(repo, relative));
    return path.join(repo, relative);
  };
  const retain = (...paths: string[]) =>
    retainWorkspaceCheckouts(vars, paths, { reason: 'test', runId: 'run-1' }, retainedBase);
  return { root, repo, source, vars, retainedBase, clone, retain };
}

test('several checkouts move together with a manifest and the retention count', async (t) => {
  const f = fixture(t);
  f.clone('.skills-cache/metamask-skills');
  f.clone("vendor/it's a cache");
  const retained = await f.retain('.skills-cache/metamask-skills', "vendor/it's a cache");
  assert.deepEqual(
    retained.map((entry) => entry.path),
    ['.skills-cache/metamask-skills', "vendor/it's a cache"],
  );
  for (const entry of retained) {
    assert.equal(existsSync(path.join(f.repo, entry.path)), false);
    assert.equal(readFileSync(path.join(entry.retainedAt, 'README.md'), 'utf8'), 'skills');
  }
  const [batch] = readdirSync(path.join(f.retainedBase, 'fixture-slot'));
  const manifest = JSON.parse(
    readFileSync(path.join(f.retainedBase, 'fixture-slot', batch!, 'manifest.json'), 'utf8'),
  );
  assert.equal(manifest.reason, 'test');
  assert.equal(manifest.runId, 'run-1');
  assert.equal(manifest.checkouts[0].remote, f.source);
  assert.equal(manifest.checkouts[0].retainedAt, retained[0]!.retainedAt);
  assert.equal((await measureSlotRetention(f.vars, f.retainedBase))?.items, 2);
});

test('worktree links survive the move on both sides', async (t) => {
  const f = fixture(t);
  // A clone whose own worktree stays where it is, and a worktree of a repository that stays.
  const clone = f.clone('cache/clone');
  const outside = path.join(f.root, 'outside');
  git(clone, 'worktree', 'add', '-q', '--detach', outside);
  git(f.source, 'worktree', 'add', '-q', '--detach', path.join(f.repo, 'cache/linked'));
  const [movedClone, movedLinked] = await f.retain('cache/clone', 'cache/linked');
  const head = git(f.source, 'rev-parse', 'HEAD');
  assert.equal(git(outside, 'rev-parse', 'HEAD'), head);
  assert.equal(git(movedLinked!.retainedAt, 'rev-parse', 'HEAD'), head);
  assert.match(git(movedClone!.retainedAt, 'worktree', 'list'), new RegExp(`^${outside} `, 'm'));
  assert.doesNotMatch(git(f.source, 'worktree', 'list', '--porcelain'), /prunable/);
});

test('relative worktree links survive a move to another depth', async (t) => {
  const f = fixture(t);
  const add = (repo: string, at: string) =>
    git(repo, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', '--detach', at);
  const clone = f.clone('cache/clone');
  const outside = path.join(f.root, 'outside');
  add(clone, outside);
  add(f.source, path.join(f.repo, 'cache/linked'));
  const [, linked] = await f.retain('cache/clone', 'cache/linked');
  const head = git(f.source, 'rev-parse', 'HEAD');
  assert.equal(git(outside, 'rev-parse', 'HEAD'), head);
  assert.equal(git(linked!.retainedAt, 'rev-parse', 'HEAD'), head);
});

test('a slot directory on another volume is refused by the move itself', async (t) => {
  const f = fixture(t);
  const clone = f.clone('cache/clone');
  mkdirSync(f.retainedBase);
  // `df` sees the base directory; only the slot's own entry leads to another device.
  symlinkSync('/dev', path.join(f.retainedBase, 'fixture-slot'));
  await assert.rejects(f.retain('cache/clone'), /is not on the volume of cache\/clone/);
  assert.ok(existsSync(path.join(clone, 'README.md')));
});

test('a parent replaced by a link, or another directory, after the inspection stays', async (t) => {
  const f = fixture(t);
  const clone = f.clone('cache/clone');
  const elsewhere = path.join(f.root, 'elsewhere');
  const move = (inode: string) =>
    spawnSync(
      '/bin/sh',
      [
        '-c',
        checkoutMoveCommand({
          repo: f.repo,
          retainedDir: path.join(f.retainedBase, 'fixture-slot/batch'),
          moves: [{ from: 'cache/clone', path: 'cache/clone', to: 'cache/clone', inode }],
          repairs: [],
          undo: [],
        }),
      ],
      { encoding: 'utf8' },
    );
  assert.match(move('1').stderr, /cache\/clone changed since it was inspected/);
  const inode = String(statSync(clone).ino);
  renameSync(path.join(f.repo, 'cache'), elsewhere);
  symlinkSync(elsewhere, path.join(f.repo, 'cache'));
  assert.notEqual(move(inode).status, 0);
  assert.ok(existsSync(path.join(elsewhere, 'clone/README.md')));
  assert.equal(existsSync(f.retainedBase), false);
});

/** Runs the real move program with `patch` loaded first, to act at one point inside it. */
function moveWith(f: ReturnType<typeof fixture>, patch: string, repairAt?: string) {
  const site = path.join(f.root, 'site');
  mkdirSync(site);
  writeFileSync(
    path.join(site, 'sitecustomize.py'),
    `import os\nrepo=${JSON.stringify(f.repo)}\n${patch}`,
  );
  const names = ['cache/one', 'cache/two'];
  const moves = names.map((name) => ({
    from: name,
    path: name,
    to: name,
    inode: String(statSync(f.clone(name)).ino),
  }));
  const retainedDir = path.join(f.retainedBase, 'fixture-slot/batch');
  const repairs = repairAt ? [{ at: repairAt, trees: [repairAt] }] : [];
  const { stderr, status } = spawnSync(
    '/bin/sh',
    ['-c', checkoutMoveCommand({ repo: f.repo, retainedDir, moves, repairs, undo: [] })],
    { encoding: 'utf8', env: { ...process.env, PYTHONPATH: site } },
  );
  assert.notEqual(status, 0);
  const at = (name: string) => existsSync(path.join(f.repo, name, 'README.md'));
  return { stderr, retainedDir, at };
}

test('a failed link repair puts every checkout back', async (t) => {
  const f = fixture(t);
  const moved = moveWith(f, '', f.root);
  assert.match(moved.stderr, /worktree links could not be repaired/);
  assert.ok(moved.at('cache/one') && moved.at('cache/two'));
  assert.equal(await measureSlotRetention(f.vars, f.retainedBase), null);
});

test('a checkout replaced between the check and its rename is put back', async (t) => {
  const f = fixture(t);
  // The batch directory is made after every check and before the first rename.
  const moved = moveWith(
    f,
    `real=os.makedirs
def makedirs(target,*rest,**named):
 real(target,*rest,**named)
 if target.endswith('/batch'):
  os.rename(repo+'/cache/two',repo+'/original')
  os.mkdir(repo+'/cache/two')
  open(repo+'/cache/two/README.md','w').write('replacement')
os.makedirs=makedirs
`,
  );
  assert.match(moved.stderr, /cache\/two was replaced while it was moved/);
  assert.ok(moved.at('cache/one'));
  assert.equal(readFileSync(path.join(f.repo, 'cache/two/README.md'), 'utf8'), 'replacement');
});

test('a retention list that cannot be published puts every checkout back', async (t) => {
  const f = fixture(t);
  const moved = moveWith(
    f,
    `real=os.rename
def rename(source,target,**named):
 if str(target).endswith('RETAINED.tsv'): raise OSError(28,'No space left on device')
 real(source,target,**named)
os.rename=rename
`,
  );
  assert.match(moved.stderr, /No space left on device/);
  assert.ok(moved.at('cache/one') && moved.at('cache/two'));
});

test('a place taken during a failed move keeps both copies and lists the retained one', async (t) => {
  const f = fixture(t);
  const moved = moveWith(
    f,
    `import subprocess
real=subprocess.run
def run(*args,**named):
 os.mkdir(repo+'/cache/two')
 open(repo+'/cache/two/fresh','w').close()
 return real(*args,**named)
subprocess.run=run
`,
    f.root,
  );
  assert.match(moved.stderr, /its place was taken, so it stays retained: .*batch\/cache\/two/);
  assert.ok(moved.at('cache/one'), 'the other one is back');
  assert.ok(existsSync(path.join(f.repo, 'cache/two/fresh')));
  assert.ok(existsSync(path.join(moved.retainedDir, 'cache/two/README.md')));
  assert.equal((await measureSlotRetention(f.vars, f.retainedBase))?.items, 1);
});

test('a path that leaves the checkout is refused and nothing moves', async (t) => {
  const f = fixture(t);
  const elsewhere = path.join(f.root, 'elsewhere');
  git(f.root, 'clone', '-q', f.source, path.join(elsewhere, 'skills'));
  symlinkSync(elsewhere, path.join(f.repo, 'link'));
  f.clone('cache/good');
  for (const escape of [
    '../elsewhere/skills',
    path.join(elsewhere, 'skills'),
    'cache/../../elsewhere/skills',
    '.git/modules/x',
    'cache/good\nother',
    '',
  ])
    await assert.rejects(f.retain('cache/good', escape), /not a path in the checkout/, escape);
  await assert.rejects(
    f.retain('cache/good', 'link/skills'),
    /link\/skills: it is missing or resolves outside the checkout/,
  );
  await assert.rejects(f.retain('cache/good', 'cache'), /cache: it is not a Git checkout/);
  assert.ok(existsSync(path.join(f.repo, 'cache/good/README.md')));
  assert.ok(existsSync(path.join(elsewhere, 'skills/README.md')));
  assert.equal(existsSync(f.retainedBase), false);
});

test('a move across volumes is refused and the checkout stays', async (t) => {
  const f = fixture(t, 'cross-volume');
  const clone = f.clone('.skills-cache/metamask-skills');
  await assert.rejects(
    f.retain('.skills-cache/metamask-skills'),
    /cannot be moved aside: .*cross-volume.* is not on the volume of/,
  );
  assert.ok(existsSync(path.join(clone, 'README.md')));
  assert.equal(existsSync(f.retainedBase), false);
});

test('a submodule left by another branch is refused before its Git link would break', async (t) => {
  const f = fixture(t);
  git(f.repo, 'submodule', 'add', '-q', f.source, 'vendor/sub');
  git(f.repo, 'rm', '-q', '--cached', 'vendor/sub');
  await assert.rejects(f.retain('vendor/sub'), /vendor\/sub: it is a submodule/);
  // A linked worktree whose own submodules are checked out.
  git(f.source, 'submodule', 'add', '-q', f.repo, 'inner');
  git(f.source, 'commit', '-q', '-m', 'inner');
  const linked = path.join(f.repo, 'cache/linked');
  git(f.source, 'worktree', 'add', '-q', '--detach', linked);
  git(linked, 'submodule', 'update', '-q', '--init');
  await assert.rejects(f.retain('cache/linked'), /holds submodules of a linked worktree/);
  // Both ways a release moves checkouts refuse it too, and leave it working.
  const inTask = path.join(f.repo, '.task/qa/example/linked');
  git(f.source, 'worktree', 'add', '-q', '--detach', inTask);
  git(inTask, 'submodule', 'update', '-q', '--init');
  const refused = /holds submodules of a linked worktree/;
  await assert.rejects(retainTaskCheckouts(f.vars, {}, 'qa/example', f.retainedBase), refused);
  await assert.rejects(
    archiveSlotScaffolding(
      f.vars,
      {},
      {
        destination: path.join(f.root, 'archive'),
        taskRelativeDir: 'qa/example',
        beforeRemove: async () => undefined,
        retainedBase: f.retainedBase,
      },
    ),
    refused,
  );
  assert.equal(git(path.join(inTask, 'inner'), 'status', '--porcelain'), '');
  assert.equal(existsSync(f.retainedBase), false);
  assert.equal(git(path.join(f.repo, 'vendor/sub'), 'status', '--porcelain'), '');
});
