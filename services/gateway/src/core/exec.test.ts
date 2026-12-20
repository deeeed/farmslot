import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildLocalCommandPath,
  COMMAND_WATCHDOG,
  execFileArgv,
  execLocal,
  localCommandEnvironment,
  resolveAdbBinary,
} from './exec.js';

test('execLocal maxBuffer preserves bytes up to the limit and reports overflow', async () => {
  const result = await execLocal('printf abcdef; sleep 1', { maxBuffer: 4 });

  assert.equal(result.stdout, 'abcd');
  assert.match(result.stderr, /maxBuffer exceeded after 6 bytes/);
  assert.equal(result.exitCode, 1);
});

test('execLocal captures stdout larger than one pipe chunk', async () => {
  const result = await execLocal("python3 - <<'PY'\nprint('x' * 50000, end='')\nPY", {
    maxBuffer: 100000,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.length, 50000);
});

test('execFileArgv preserves shell metacharacters as one literal argument', async () => {
  const payload = 'foo;touch /tmp/pwned`id`$(id)';
  const result = await execFileArgv([
    process.execPath,
    '-e',
    'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
    payload,
  ]);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), [payload]);
});

test(
  'local cancellation waits for owned cleanup and refuses an already aborted request',
  { timeout: 4000 },
  async (t) => {
    const controller = new AbortController();
    let pid: number | undefined;
    let output = '';
    t.after(() => {
      controller.abort();
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    });
    const argv = [
      process.execPath,
      '-e',
      `
    process.on('SIGTERM', () => { process.stdout.write('closed'); process.exit(0); });
    process.stdout.write(process.pid + String.fromCharCode(10));
    setInterval(() => {}, 50);
  `,
    ];
    const result = await execFileArgv(argv, {
      signal: controller.signal,
      closeoutTimeoutMs: 100,
      onOutput(stream, data) {
        if (stream !== 'stdout') return;
        output += data;
        if (!pid && output.includes('\n')) {
          pid = Number(output.split('\n')[0]);
          controller.abort();
        }
      },
    });
    assert.equal(result.exitCode, 130);
    assert.match(result.stdout, /closed$/);
    const skipped = await execFileArgv(argv, { signal: controller.signal });
    assert.equal(skipped.stdout, '');
    assert.equal(skipped.exitCode, 130);
  },
);

test('the command watchdog kills only still-registered groups when its pipe closes, in sh and dash', async (t) => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  for (const shell of ['/bin/sh', '/bin/dash'].filter((file) => existsSync(file))) {
    const groups = [0, 1, 2].map(() => spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }));
    t.after(() => {
      for (const group of groups)
        if (group.pid && alive(group.pid)) process.kill(-group.pid, 'SIGKILL');
    });
    const [kept, exited, other] = groups.map((group) => group.pid!);
    const watchdog = spawn(shell, ['-c', COMMAND_WATCHDOG], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    watchdog.stderr.on('data', (chunk) => (stderr += chunk));
    watchdog.stdin.end(`+${kept}\n+${exited}\n+${other}\n-${exited}\n`);
    const code = await new Promise((resolve) => watchdog.once('exit', resolve));
    assert.equal(code, 0, `${shell}: ${stderr}`);
    // The kill is synchronous in the shell; the exit events follow.
    await Promise.all(
      [groups[0], groups[2]].map(
        (group) =>
          new Promise((resolve) =>
            group.exitCode !== null || group.signalCode !== null
              ? resolve(null)
              : group.once('exit', resolve),
          ),
      ),
    );
    assert.equal(groups[0].signalCode, 'SIGKILL', `${shell} kills a registered group`);
    assert.equal(groups[2].signalCode, 'SIGKILL', `${shell} kills every registered group`);
    assert.equal(alive(exited), true, `${shell} leaves an unregistered group alone`);
  }
});

test('buildLocalCommandPath appends existing Android SDK platform-tools dirs omitted from launchd PATH', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-exec-android-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const envSdkTools = path.join(root, 'env-sdk', 'platform-tools');
  const macSdkTools = path.join(root, 'home', 'Library', 'Android', 'sdk', 'platform-tools');
  mkdirSync(envSdkTools, { recursive: true });
  mkdirSync(macSdkTools, { recursive: true });

  const built = buildLocalCommandPath(
    '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    { ANDROID_HOME: path.join(root, 'env-sdk'), ANDROID_SDK_ROOT: path.join(root, 'missing-sdk') },
    path.join(root, 'home'),
  );
  const parts = built.split(path.delimiter);

  assert.equal(parts[0], path.join(root, 'home', '.asdf', 'shims'));
  assert.ok(parts.includes(envSdkTools), `expected ${envSdkTools} in ${built}`);
  assert.ok(parts.includes(macSdkTools), `expected ${macSdkTools} in ${built}`);
  assert.ok(
    !parts.includes(path.join(root, 'missing-sdk', 'platform-tools')),
    'non-existent SDK dirs should not be added',
  );
  assert.equal(new Set(parts).size, parts.length, 'PATH entries should be deduplicated');
});

test('execLocal runs local Android resource health commands when launchd PATH omits platform-tools', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-exec-local-adb-'));
  const previousAndroidHome = process.env.ANDROID_HOME;
  t.after(() => {
    if (previousAndroidHome === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = previousAndroidHome;
    rmSync(root, { recursive: true, force: true });
  });

  const platformTools = path.join(root, 'sdk', 'platform-tools');
  mkdirSync(platformTools, { recursive: true });
  const fakeAdb = path.join(platformTools, 'adb');
  writeFileSync(
    fakeAdb,
    '#!/bin/sh\nif [ "$1" = "-s" ] && [ "$2" = "PIXEL6TEST" ] && [ "$3" = "get-state" ]; then echo device; exit 0; fi\nexit 1\n',
  );
  chmodSync(fakeAdb, 0o755);

  // Simulate a launchd gateway process whose PATH lacks Android platform-tools
  // (using a fixture-only bin dir so host /usr/bin/adb cannot interfere).
  const fixtureBin = path.join(root, 'fixture-bin');
  mkdirSync(fixtureBin, { recursive: true });
  for (const shell of ['bash', 'sh']) {
    const candidate = existsSync(`/bin/${shell}`) ? `/bin/${shell}` : `/usr/bin/${shell}`;
    if (existsSync(candidate)) symlinkSync(candidate, path.join(fixtureBin, shell));
  }
  const emptyBin = path.join(root, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });

  process.env.ANDROID_HOME = path.join(root, 'sdk');
  assert.ok(
    (localCommandEnvironment().PATH ?? '').split(path.delimiter).includes(platformTools),
    'localCommandEnvironment().PATH should include existing ANDROID_HOME/platform-tools',
  );
  const launchdPath = buildLocalCommandPath(
    fixtureBin,
    { ANDROID_HOME: path.join(root, 'sdk') },
    path.join(root, 'empty-home'),
  );
  const result = await execLocal('adb -s "PIXEL6TEST" get-state', {
    env: { PATH: launchdPath },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'device');
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_HOME: path.join(root, 'sdk') },
      homeDir: path.join(root, 'empty-home'),
    }),
    fakeAdb,
  );
});

test('execLocal finds the Android emulator when launchd PATH omits the SDK', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'farmslot-exec-emulator-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sdk = path.join(home, 'Library', 'Android', 'sdk');
  const emulatorDir = path.join(sdk, 'emulator');

  const before = buildLocalCommandPath('/usr/bin:/bin', { ANDROID_HOME: sdk }, home);
  assert.ok(!before.split(path.delimiter).includes(emulatorDir), 'missing dirs are omitted');

  mkdirSync(emulatorDir, { recursive: true });
  const fakeEmulator = path.join(emulatorDir, 'emulator');
  writeFileSync(fakeEmulator, '#!/bin/sh\n[ "$1" = "-list-avds" ] && echo Fixture_AVD\n');
  chmodSync(fakeEmulator, 0o755);

  const PATH = buildLocalCommandPath('/usr/bin:/bin', { ANDROID_HOME: sdk }, home);
  assert.equal(PATH.split(path.delimiter).filter((dir) => dir === emulatorDir).length, 1);

  const result = await execLocal('emulator -list-avds', { env: { PATH } });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'Fixture_AVD');
});
