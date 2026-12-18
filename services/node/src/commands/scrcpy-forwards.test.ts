import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  type AdbRunner,
  createScrcpyForward,
  listScrcpyForwardRecords,
  removeScrcpyForward,
  type ScrcpyForwardRecord,
} from './scrcpy-forwards.js';
import { setAndroidSourceHooksForTests, sweepOwnedScrcpyForwards } from './screen-android.js';

// A real executable standing in for adb: logs argv, serves `forward --list` from a file,
// allocates port 41234 for `forward --no-rebind tcp:0`.
const FAKE_ADB = `#!/bin/sh
dir="$(dirname "$0")"
echo "$*" >> "$dir/argv.log"
[ "$1" = "-s" ] && shift 2
case "$1 $2" in
  "forward --list") cat "$dir/forwards.list" ;;
  "forward --no-rebind") echo 41234 ;;
  "forward --remove") ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

let dir = '';
let runner: AdbRunner;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'scrcpy-forwards-'));
  const adb = path.join(dir, 'adb');
  await writeFile(adb, FAKE_ADB);
  await chmod(adb, 0o755);
  runner = { adb, env: process.env };
  setAndroidSourceHooksForTests({
    stateFile: path.join(dir, 'state', 'scrcpy-forwards.json'),
    resolveRunner: async () => runner,
  });
});

after(async () => {
  setAndroidSourceHooksForTests();
  await rm(dir, { recursive: true, force: true });
});

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid ?? 0;
}

const record = (over: Partial<ScrcpyForwardRecord>): ScrcpyForwardRecord => ({
  serial: 'emulator-5610',
  scid: '0000abcd',
  localPort: 40001,
  pid: process.pid,
  generation: 1,
  createdAt: '2026-12-18T00:00:00.000Z',
  ...over,
});

const argvLog = async () =>
  (
    await readFile(path.join(dir, 'argv.log'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    })
  )
    .trim()
    .split('\n')
    .filter(Boolean);

test('create records the adb-allocated port; remove deletes forward then record', async () => {
  await writeFile(path.join(dir, 'argv.log'), '');
  const created = await createScrcpyForward(runner, 'emulator-5610', 7);
  assert.match(created.scid, /^[0-7][0-9a-f]{7}$/);
  assert.deepEqual([created.localPort, created.pid, created.generation], [41234, process.pid, 7]);
  assert.deepEqual(await listScrcpyForwardRecords(), [created]);
  await writeFile(
    path.join(dir, 'forwards.list'),
    `emulator-5610 tcp:41234 localabstract:scrcpy_${created.scid}\n`,
  );
  await removeScrcpyForward(runner, created);
  assert.deepEqual(await listScrcpyForwardRecords(), []);
  assert.deepEqual(await argvLog(), [
    `-s emulator-5610 forward --no-rebind tcp:0 localabstract:scrcpy_${created.scid}`,
    'forward --list',
    '-s emulator-5610 forward --remove tcp:41234',
  ]);
});

test('sweep removes only owned stale entries and never touches unrelated forwards', async () => {
  const dead = await deadPid();
  const staleListed = record({ scid: '11111111', localPort: 40001, pid: dead });
  const staleGone = record({ scid: '22222222', localPort: 40002, pid: dead });
  const ownIdle = record({ scid: '33333333', localPort: 40003, pid: process.pid });
  const liveForeign = record({ scid: '44444444', localPort: 40004, pid: process.ppid });
  await writeFile(
    path.join(dir, 'state', 'scrcpy-forwards.json'),
    JSON.stringify({ forwards: [staleListed, staleGone, ownIdle, liveForeign] }),
  );
  await writeFile(
    path.join(dir, 'forwards.list'),
    [
      'emulator-5610 tcp:40001 localabstract:scrcpy_11111111',
      'emulator-5610 tcp:40003 localabstract:scrcpy_33333333',
      'emulator-5610 tcp:40004 localabstract:scrcpy_44444444',
      'emulator-5610 tcp:5555 tcp:9999',
      'emulator-5610 tcp:9222 localabstract:chrome_devtools_remote',
      '',
    ].join('\n'),
  );
  await writeFile(path.join(dir, 'argv.log'), '');

  assert.deepEqual(await sweepOwnedScrcpyForwards(), { removed: 3 });

  assert.deepEqual(await listScrcpyForwardRecords(), [liveForeign]);
  const calls = await argvLog();
  assert.deepEqual(calls, [
    'forward --list',
    '-s emulator-5610 forward --remove tcp:40001',
    '-s emulator-5610 forward --remove tcp:40003',
  ]);
  assert.ok(!calls.some((call) => call.includes('--remove-all') || call.includes('reverse')));

  // Nothing left to sweep: no adb call at all.
  await writeFile(path.join(dir, 'argv.log'), '');
  assert.deepEqual(await sweepOwnedScrcpyForwards(), { removed: 0 });
  assert.deepEqual(await argvLog(), []);
});
