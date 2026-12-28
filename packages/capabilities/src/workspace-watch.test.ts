import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ignoredWorkspaceDirectory, watchTree } from './workspace-tree-watch.js';
import { armLocalWorkspace } from './workspace-watch.js';

const HEAVY = [
  'node_modules',
  '.yarn',
  'dist',
  'build',
  '.next',
  '.expo',
  '.gradle',
  'Pods',
  'DerivedData',
  'target',
  '.turbo',
  '.cache',
  'temp',
];

function directory(t: TestContext): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-watch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=t@example.test',
      '-c',
      'commit.gpgsign=false',
    ].concat(args),
    { cwd, stdio: 'ignore' },
  );
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition() && waited < 3_000; waited += 20) await delay(20);
  assert.ok(condition(), what);
}

// Both ways of watching a tree, whatever the host: Linux uses one watcher per directory.
for (const recursive of [true, false])
  test(
    `heavy directories stay silent at any depth, ${recursive ? 'one recursive watcher' : 'one watcher per directory'}`,
    { skip: recursive && process.platform === 'linux' ? 'Linux has no recursive watcher' : false },
    async (t) => {
      const root = directory(t);
      const parents = ['.', 'packages/app'];
      for (const parent of parents)
        for (const name of [...HEAVY, 'src'])
          mkdirSync(path.join(root, parent, name, 'deep'), { recursive: true });
      mkdirSync(path.join(root, '.git/objects/aa'), { recursive: true });
      await delay(200); // macOS can deliver the fixture's own writes late.
      const seen: Array<string | null> = [];
      const close = watchTree(root, {
        ignored: ignoredWorkspaceDirectory(),
        changed: (file) => seen.push(file),
        failed: (error) => assert.fail(error),
        recursive,
      });
      t.after(close);
      await delay(200);
      seen.length = 0;

      for (const parent of parents)
        for (const name of HEAVY) writeFileSync(path.join(root, parent, name, 'deep/file'), name);
      writeFileSync(path.join(root, '.git/objects/aa/blob'), 'blob');
      await delay(300);
      assert.deepEqual(seen, []);

      writeFileSync(path.join(root, 'packages/app/src/deep/file'), 'source');
      await until(() => seen.includes('packages/app/src/deep/file'), 'a source file is seen');
      writeFileSync(path.join(root, '.git/index'), 'index');
      await until(() => seen.includes('.git/index'), 'the git index is seen');

      mkdirSync(path.join(root, 'made/later'), { recursive: true });
      await until(() => seen.includes('made'), 'a new directory is seen');
      await delay(50);
      writeFileSync(path.join(root, 'made/later/file'), 'new');
      await until(() => seen.includes('made/later/file'), 'a file in a new directory is seen');
      rmSync(path.join(root, 'made'), { recursive: true });
      mkdirSync(path.join(root, 'made'));
      await delay(100);
      seen.length = 0;
      writeFileSync(path.join(root, 'made/again'), 'new');
      await until(() => seen.includes('made/again'), 'a recreated directory is watched again');
    },
  );

test('a checkout reports its own staging and commits, and not its dependencies', async (t) => {
  const root = directory(t);
  git(root, 'init');
  writeFileSync(path.join(root, 'file'), 'base');
  for (const name of ['node_modules/dep', 'app/build', 'app/dist'])
    mkdirSync(path.join(root, name), { recursive: true });
  writeFileSync(path.join(root, 'app/build/before-build.cjs'), 'tracked');
  git(root, 'add', 'app/build');
  await delay(200);
  let changes = 0;
  const stop = await armLocalWorkspace(
    root,
    () => changes++,
    (error) => assert.fail(error),
  );
  t.after(stop);
  await delay(200);
  changes = 0;
  writeFileSync(path.join(root, 'node_modules/dep/index.js'), 'dep');
  writeFileSync(path.join(root, 'app/dist/out.js'), 'output');
  await delay(300);
  assert.equal(changes, 0);
  writeFileSync(path.join(root, 'app/build/before-build.cjs'), 'edited');
  await until(() => changes > 0, 'an edit of a tracked file in a build directory is seen');
  await delay(100);
  changes = 0;
  git(root, 'add', 'file');
  await until(() => changes > 0, 'staging is seen');
  await delay(100);
  changes = 0;
  git(root, 'commit', '--allow-empty', '-m', 'head only');
  await until(() => changes > 0, 'a commit is seen');
});

const MODULE = JSON.stringify(new URL('./workspace-watch.ts', import.meta.url).href);

function child(shell: string[], script: string, root: string) {
  const result = spawnSync(
    shell[0],
    [
      ...shell.slice(1),
      process.execPath,
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      script,
      root,
    ],
    { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return { seen: JSON.parse(result.stdout), stderr: result.stderr };
}

// A child with few descriptors, all of them taken: the system itself refuses the watchers.
const NO_DESCRIPTORS = `
  import { closeSync, openSync, writeFileSync } from 'node:fs';
  import { setTimeout as delay } from 'node:timers/promises';
  import { armLocalWorkspace } from ${MODULE};
  const root = process.argv[1];
  let changes = 0, failures = 0;
  const arm = () => armLocalWorkspace(root, () => changes++, () => failures++, { pollMs: 50 });
  const held = [];
  let code;
  try { for (;;) held.push(openSync(root, 'r')); } catch (error) { code = error.code; }
  const stops = [await arm(), await arm()];
  await delay(300);
  const polled = changes > 2;
  for (const fd of held) closeSync(fd);
  await delay(1000);
  changes = 0;
  await delay(300);
  const quiet = changes === 0;
  writeFileSync(root + '/file', 'new');
  for (let waited = 0; !changes && waited < 3000; waited += 20) await delay(20);
  const watched = changes > 0;
  for (const stop of stops) stop();
  console.log(JSON.stringify({ code, polled, quiet, watched, failures }));
`;

test('a workspace out of descriptors polls, warns once and gets its watchers back', (t) => {
  const { seen, stderr } = child(
    ['/bin/sh', '-c', 'ulimit -n 64 && exec "$0" "$@"'],
    NO_DESCRIPTORS,
    directory(t),
  );
  assert.deepEqual(seen, { code: 'EMFILE', polled: true, quiet: true, watched: true, failures: 0 });
  assert.equal(stderr.match(/WORKSPACE_WATCH_LIMIT/g)?.length, 1, stderr);
});

// Linux counts inotify watches per user namespace, so a private one can have none to give.
const NO_WATCHES = `
  import { setTimeout as delay } from 'node:timers/promises';
  import { armLocalWorkspace } from ${MODULE};
  let changes = 0, failures = 0;
  const arm = () => armLocalWorkspace(process.argv[1], () => changes++, () => failures++, { pollMs: 50 });
  const stops = [await arm(), await arm()];
  await delay(300);
  for (const stop of stops) stop();
  console.log(JSON.stringify({ polled: changes > 2, failures }));
`;
const NO_WATCHES_SHELL = 'echo 0 > /proc/sys/user/max_inotify_watches';
const canLimitWatches =
  process.platform === 'linux' &&
  spawnSync('unshare', ['-Ur', 'sh', '-c', NO_WATCHES_SHELL]).status === 0;

test(
  'a Linux host out of inotify watches polls with one ENOSPC warning',
  { skip: canLimitWatches ? false : 'needs Linux user namespaces' },
  (t) => {
    const { seen, stderr } = child(
      ['unshare', '-Ur', 'sh', '-c', `${NO_WATCHES_SHELL} && exec "$0" "$@"`],
      NO_WATCHES,
      directory(t),
    );
    assert.deepEqual(seen, { polled: true, failures: 0 });
    assert.equal(stderr.match(/"reason":"ENOSPC"/g)?.length, 1, stderr);
  },
);

test('a missing workspace still fails to arm', async (t) => {
  const root = path.join(directory(t), 'missing');
  await assert.rejects(
    armLocalWorkspace(
      root,
      () => {},
      () => {},
    ),
    { code: 'ENOENT' },
  );
});
