import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { androidPlatformToolsDirs, resolveAdbBinary } from '../core/adb-path.js';

import { runDoctorCommand } from './gateway-doctor.js';
import {
  ADB_NOT_FOUND_DETAIL,
  ADB_NOT_FOUND_HINT,
  ADB_TIMEOUT_DETAIL,
  adbSummary,
  androidSection,
  countConnectedAdbDevices,
} from './gateway-doctor-adb.js';

function createExecutable(filePath: string, body = '#!/bin/sh\nexit 0\n'): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, body);
  chmodSync(filePath, 0o755);
}

test('resolveAdbBinary resolves PATH, ANDROID_HOME, ANDROID_SDK_ROOT, macOS/Linux SDK, and system bins in priority order', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-doctor-adb-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const emptyBin = path.join(root, 'empty-bin');
  const emptyHome = path.join(root, 'empty-home');
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });

  // Fallback to bare 'adb' when no candidate exists.
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: emptyHome,
      platform: 'darwin',
      systemBinDirs: [],
    }),
    'adb',
  );

  // System bin fallback (e.g. /opt/homebrew/bin/adb).
  const fakeHomebrewBin = path.join(root, 'homebrew-bin');
  const homebrewAdb = path.join(fakeHomebrewBin, 'adb');
  createExecutable(homebrewAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: emptyHome,
      platform: 'darwin',
      systemBinDirs: [fakeHomebrewBin],
    }),
    homebrewAdb,
  );

  // Linux ~/Android/Sdk/platform-tools/adb fallback when PATH omits adb.
  const linuxHome = path.join(root, 'home-linux');
  const linuxAdb = path.join(linuxHome, 'Android', 'Sdk', 'platform-tools', 'adb');
  createExecutable(linuxAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: linuxHome,
      platform: 'linux',
      systemBinDirs: [fakeHomebrewBin],
    }),
    linuxAdb,
  );

  // macOS ~/Library/Android/sdk/platform-tools/adb fallback when PATH omits adb.
  const macHome = path.join(root, 'home-mac');
  const macAdb = path.join(macHome, 'Library', 'Android', 'sdk', 'platform-tools', 'adb');
  createExecutable(macAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: macHome,
      platform: 'darwin',
      systemBinDirs: [fakeHomebrewBin],
    }),
    macAdb,
  );

  // ANDROID_SDK_ROOT beats standard home SDK paths (including when ANDROID_HOME is whitespace).
  const sdkRoot = path.join(root, 'sdk-root');
  const sdkRootAdb = path.join(sdkRoot, 'platform-tools', 'adb');
  createExecutable(sdkRootAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_HOME: '   ', ANDROID_SDK_ROOT: sdkRoot },
      homeDir: macHome,
      platform: 'darwin',
      systemBinDirs: [fakeHomebrewBin],
    }),
    sdkRootAdb,
  );

  // ANDROID_HOME beats ANDROID_SDK_ROOT and home SDK paths.
  const androidHome = path.join(root, 'android-home');
  const androidHomeAdb = path.join(androidHome, 'platform-tools', 'adb');
  createExecutable(androidHomeAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_HOME: androidHome, ANDROID_SDK_ROOT: sdkRoot },
      homeDir: macHome,
      platform: 'darwin',
      systemBinDirs: [fakeHomebrewBin],
    }),
    androidHomeAdb,
  );

  // Explicit PATH entry takes highest priority.
  const customBin = path.join(root, 'custom-bin');
  const pathAdb = path.join(customBin, 'adb');
  createExecutable(pathAdb);
  assert.equal(
    resolveAdbBinary({
      env: {
        PATH: `${customBin}:${emptyBin}`,
        ANDROID_HOME: androidHome,
        ANDROID_SDK_ROOT: sdkRoot,
      },
      homeDir: macHome,
      platform: 'darwin',
      systemBinDirs: [fakeHomebrewBin],
    }),
    pathAdb,
  );
});

test('resolveAdbBinary skips non-executable files and directories and handles win32 adb.exe', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-doctor-adb-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const emptyBin = path.join(root, 'empty-bin');
  const emptyHome = path.join(root, 'empty-home');
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });

  // Directory named adb in PATH and non-executable file in ANDROID_HOME are skipped.
  const dirBin = path.join(root, 'dir-bin');
  mkdirSync(path.join(dirBin, 'adb'), { recursive: true });
  const nonExecHome = path.join(root, 'non-exec-sdk');
  const nonExecAdb = path.join(nonExecHome, 'platform-tools', 'adb');
  mkdirSync(path.dirname(nonExecAdb), { recursive: true });
  writeFileSync(nonExecAdb, '#!/bin/sh\nexit 0\n');
  chmodSync(nonExecAdb, 0o644);

  const validHome = path.join(root, 'valid-home');
  const validAdb = path.join(validHome, 'Library', 'Android', 'sdk', 'platform-tools', 'adb');
  createExecutable(validAdb);

  assert.equal(
    resolveAdbBinary({
      env: { PATH: dirBin, ANDROID_HOME: nonExecHome },
      homeDir: validHome,
      platform: 'darwin',
      systemBinDirs: [],
    }),
    validAdb,
  );

  // Windows adb.exe resolution via LOCALAPPDATA and ANDROID_HOME, plus win32 fallback.
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: emptyHome,
      platform: 'win32',
    }),
    'adb.exe',
  );

  const localAppData = path.join(root, 'LocalAppData');
  const winLocalAdb = path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe');
  createExecutable(winLocalAdb);
  assert.equal(
    resolveAdbBinary({
      env: { Path: emptyBin, LOCALAPPDATA: localAppData },
      homeDir: emptyHome,
      platform: 'win32',
    }),
    winLocalAdb,
  );
  assert.deepEqual(androidPlatformToolsDirs({ LOCALAPPDATA: localAppData }, emptyHome, 'win32'), [
    path.join(localAppData, 'Android', 'Sdk', 'platform-tools'),
  ]);

  const winAndroidHome = path.join(root, 'win-sdk');
  const winHomeAdb = path.join(winAndroidHome, 'platform-tools', 'adb.exe');
  createExecutable(winHomeAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_HOME: winAndroidHome, LOCALAPPDATA: localAppData },
      homeDir: emptyHome,
      platform: 'win32',
    }),
    winHomeAdb,
  );
});

test('androidSection reports connected devices, no-device warning, missing adb, and adb errors', async () => {
  const invoked: Array<{ command: string; args: string[] }> = [];

  // Connected devices (including daemon startup preamble and CRLF endings).
  const connected = await androidSection({
    resolveAdb: () => '/sdk/platform-tools/adb',
    runCommand: async (command, args) => {
      invoked.push({ command, args });
      return {
        ok: true,
        stdout: [
          '* daemon not running; starting now at tcp:5037',
          '* daemon started successfully',
          'List of devices attached',
          'emulator-5554\tdevice',
          'R3CN901234\tdevice',
          'R3CN909999\tunauthorized',
        ].join('\r\n'),
        stderr: '',
      };
    },
  });
  assert.deepEqual(invoked, [{ command: '/sdk/platform-tools/adb', args: ['devices'] }]);
  assert.equal(connected.id, 'android');
  assert.equal(connected.checks.length, 1);
  assert.equal(connected.checks[0].ok, true);
  assert.equal(connected.checks[0].warn, false);
  assert.equal(connected.checks[0].detail, '2 Android device(s) connected');
  assert.equal(connected.checks[0].hint, undefined);

  // Connected count helper ignores offline/unauthorized entries.
  assert.equal(
    countConnectedAdbDevices(
      'List of devices attached\nemulator-5554\toffline\nR1\tunauthorized\n',
    ),
    0,
  );
  assert.equal(
    adbSummary('List of devices attached\n\n'),
    'adb available; no Android devices connected',
  );

  // Available adb with no connected devices produces a warning.
  const noDevices = await androidSection({
    resolveAdb: () => '/sdk/platform-tools/adb',
    runCommand: async () => ({
      ok: true,
      stdout: 'List of devices attached\nemulator-5554\toffline\n',
      stderr: '',
    }),
  });
  assert.equal(noDevices.checks[0].ok, true);
  assert.equal(noDevices.checks[0].warn, true);
  assert.equal(noDevices.checks[0].detail, 'adb available; no Android devices connected');
  assert.equal(noDevices.checks[0].hint, undefined);

  // Missing adb (ENOENT) fails with actionable SDK/PATH detail and hint.
  const missing = await androidSection({
    resolveAdb: () => 'adb',
    runCommand: async () => ({
      ok: false,
      stdout: '',
      stderr: 'spawn adb ENOENT',
      code: 'ENOENT',
    }),
  });
  assert.equal(missing.checks[0].ok, false);
  assert.equal(missing.checks[0].warn, false);
  assert.equal(missing.checks[0].detail, ADB_NOT_FOUND_DETAIL);
  assert.equal(missing.checks[0].hint, ADB_NOT_FOUND_HINT);

  // Daemon startup preamble written to stderr on exit 0 (real adb behavior).
  const daemonStarted = await androidSection({
    resolveAdb: () => '/sdk/platform-tools/adb',
    runCommand: async () => ({
      ok: true,
      stdout: 'List of devices attached\nPIXEL9\tdevice\n',
      stderr: '* daemon not running; starting now at tcp:5037\n* daemon started successfully\n',
    }),
  });
  assert.equal(daemonStarted.checks[0].ok, true);
  assert.equal(daemonStarted.checks[0].warn, false);
  assert.equal(daemonStarted.checks[0].detail, '1 Android device(s) connected');

  // Timeout surfaces a dedicated timeout detail rather than a generic runtime or missing error.
  const timedOut = await androidSection({
    resolveAdb: () => '/sdk/platform-tools/adb',
    runCommand: async () => ({
      ok: false,
      stdout: '',
      stderr: '* daemon not running; starting now at tcp:5037\n',
      message: 'Command failed: /sdk/platform-tools/adb devices',
      killed: true,
    }),
  });
  assert.equal(timedOut.checks[0].ok, false);
  assert.equal(timedOut.checks[0].warn, false);
  assert.equal(timedOut.checks[0].detail, ADB_TIMEOUT_DETAIL);
  assert.match(timedOut.checks[0].hint ?? '', /adb devices/);

  // Present adb binary that exits with stderr preserves stderr and surfaces a runtime hint.
  const errored = await androidSection({
    resolveAdb: () => '/sdk/platform-tools/adb',
    runCommand: async () => ({
      ok: false,
      stdout: '',
      stderr: 'adb: failed to check server version: protocol fault\n',
    }),
  });
  assert.equal(errored.checks[0].ok, false);
  assert.equal(errored.checks[0].warn, false);
  assert.equal(errored.checks[0].detail, 'adb: failed to check server version: protocol fault');
  assert.match(errored.checks[0].hint ?? '', /adb devices/);
});

test(
  'androidSection executes resolved SDK adb binary end-to-end via runDoctorCommand when PATH lacks adb',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'farmslot-doctor-adb-e2e-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const emptyBin = path.join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const fakeHome = path.join(root, 'home');
    const sdkAdb = path.join(fakeHome, 'Library', 'Android', 'sdk', 'platform-tools', 'adb');
    createExecutable(
      sdkAdb,
      '#!/bin/sh\nif [ "$1" = "devices" ]; then printf "List of devices attached\\nPIXEL9TEST\\tdevice\\n"; exit 0; fi\nexit 1\n',
    );

    const okSection = await androidSection({
      resolveAdb: () =>
        resolveAdbBinary({
          env: { PATH: emptyBin },
          homeDir: fakeHome,
          platform: 'darwin',
          systemBinDirs: [],
        }),
      runCommand: runDoctorCommand,
    });
    assert.equal(okSection.checks[0].ok, true);
    assert.equal(okSection.checks[0].warn, false);
    assert.equal(okSection.checks[0].detail, '1 Android device(s) connected');

    const missingSection = await androidSection({
      resolveAdb: () => path.join(root, 'does-not-exist', 'adb'),
      runCommand: runDoctorCommand,
    });
    assert.equal(missingSection.checks[0].ok, false);
    assert.equal(missingSection.checks[0].warn, false);
    assert.equal(missingSection.checks[0].detail, ADB_NOT_FOUND_DETAIL);
    assert.equal(missingSection.checks[0].hint, ADB_NOT_FOUND_HINT);

    // Non-zero exit with stdout only keeps stderr empty so callers (e.g. capture-helper) fall through to stdout.
    const stdoutOnlyFail = path.join(root, 'stdout-fail.sh');
    createExecutable(stdoutOnlyFail, '#!/bin/sh\nprintf \'{"checks":[{"ok":false}]}\'\nexit 1\n');
    const failedResult = await runDoctorCommand(stdoutOnlyFail, []);
    assert.equal(failedResult.ok, false);
    assert.equal(failedResult.stderr, '');
    assert.equal(failedResult.stdout, '{"checks":[{"ok":false}]}');
    assert.ok(failedResult.message);
  },
);
