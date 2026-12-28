import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { DirectoryWatchers, relevantChange } from './observation-watchers.js';

function directory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'native-watchers-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('heavy directories and everything below a watched directory stay silent', async (t) => {
  const home = directory(t);
  const heavy = ['node_modules', '.git', '.yarn', 'dist', 'app', 'runs', 'task-pins', 'blobs'];
  for (const name of [...heavy, 'workers'])
    mkdirSync(join(home, name, 'deep'), { recursive: true });
  await delay(200); // macOS can deliver the fixture's own writes late.
  let changes = 0;
  const watchers = new DirectoryWatchers(
    () => changes++,
    () => assert.fail('no watcher error'),
  );
  t.after(() => watchers.close());
  watchers.arm([home], 'one', true);
  await delay(200);
  changes = 0;

  for (const name of [...heavy, 'workers'])
    writeFileSync(join(home, name, 'deep', 'file.json'), name);
  for (const name of heavy) rmSync(join(home, name), { recursive: true });
  await delay(300);
  assert.equal(changes, 0);

  writeFileSync(join(home, 'host.json'), '{}');
  for (let waited = 0; changes === 0 && waited < 2_000; waited += 20) await delay(20);
  assert.ok(changes > 0, 'a file the scan reads is seen');
});

test('names decide relevance on their first segment', () => {
  assert.equal(relevantChange(null), true);
  assert.equal(relevantChange('metadata.json'), true);
  assert.equal(relevantChange('app/node_modules/x.json'), false);
  assert.equal(relevantChange('s1.journal'), false);
  assert.equal(relevantChange('metadata.json.tmp'), false);
});

// A child with few descriptors, all of them taken: the system itself refuses the watcher.
const LIMITED = `
  import { closeSync, openSync } from 'node:fs';
  import { DirectoryWatchers } from ${JSON.stringify(new URL('./observation-watchers.ts', import.meta.url).href)};
  let polls = 0, errors = 0;
  const watchers = new DirectoryWatchers(() => polls++, () => errors++);
  const held = [];
  let code;
  try { for (;;) held.push(openSync(process.argv[1], 'r')); } catch (error) { code = error.code; }
  for (let i = 0; i < 3; i++) watchers.arm([process.argv[1]], 'one', false);
  const degraded = watchers.polling;
  for (const fd of held) closeSync(fd);
  watchers.arm([process.argv[1]], 'one', false);
  console.log(JSON.stringify({ code, degraded, errors, recovered: !watchers.polling }));
  watchers.close();
`;

test('a refused watcher degrades to polling, warns once and recovers', (t) => {
  const result = spawnSync(
    '/bin/sh',
    [
      '-c',
      'ulimit -n 64 && exec "$0" "$@"',
      process.execPath,
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      LIMITED,
      directory(t),
    ],
    { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    code: 'EMFILE',
    degraded: true,
    errors: 0,
    recovered: true,
  });
  assert.equal(result.stderr.match(/NATIVE_WATCH_LIMIT/g)?.length, 1, result.stderr);
});

// Linux counts inotify watches per user namespace, so a private one can have none to give.
const NO_WATCHES = `
  import { DirectoryWatchers } from ${JSON.stringify(new URL('./observation-watchers.ts', import.meta.url).href)};
  let errors = 0;
  const watchers = new DirectoryWatchers(() => {}, () => errors++);
  for (let i = 0; i < 3; i++) watchers.arm([process.argv[1]], 'one', false);
  console.log(JSON.stringify({ degraded: watchers.polling, errors }));
  watchers.close();
`;
const namespaced = ['unshare', '-Ur', 'sh', '-c'];
const canLimitWatches =
  process.platform === 'linux' &&
  spawnSync(namespaced[0], [...namespaced.slice(1), 'echo 0 > /proc/sys/user/max_inotify_watches'])
    .status === 0;

test(
  'a Linux host out of inotify watches degrades to polling with one ENOSPC warning',
  { skip: canLimitWatches ? false : 'needs Linux user namespaces' },
  (t) => {
    const script =
      'echo 0 > /proc/sys/user/max_inotify_watches && exec "$0" --import tsx --input-type=module -e "$1" "$2"';
    const result = spawnSync(
      namespaced[0],
      [...namespaced.slice(1), script, process.execPath, NO_WATCHES, directory(t)],
      { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { degraded: true, errors: 0 });
    assert.equal(result.stderr.match(/"reason":"ENOSPC"/g)?.length, 1, result.stderr);
  },
);
