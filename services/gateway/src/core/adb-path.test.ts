import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { androidEmulatorDirs, androidPlatformToolsDirs } from './adb-path.js';

const lookups = [
  { subdir: 'emulator', find: androidEmulatorDirs },
  { subdir: 'platform-tools', find: androidPlatformToolsDirs },
];

for (const { subdir, find } of lookups) {
  test(`Android SDK ${subdir} dirs resolve from env and standard SDK roots`, (t) => {
    const home = mkdtempSync(path.join(tmpdir(), 'farmslot-android-sdk-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const make = (...segments: string[]) => {
      const dir = path.join(home, ...segments, subdir);
      mkdirSync(dir, { recursive: true });
      return dir;
    };

    const sdkHome = path.join(home, 'sdk-home');
    const sdkRoot = path.join(home, 'sdk-root');
    const localAppData = path.join(home, 'LocalAppData');
    const env = { ANDROID_HOME: sdkHome, ANDROID_SDK_ROOT: sdkRoot, LOCALAPPDATA: localAppData };

    // SDK roots that exist without the subdirectory contribute nothing.
    mkdirSync(sdkHome, { recursive: true });
    assert.deepEqual(find(env, home, 'darwin'), []);

    const fromHome = make('sdk-home');
    const fromRoot = make('sdk-root');
    const mac = make('Library', 'Android', 'sdk');
    const linux = make('Android', 'Sdk');
    const winEnv = make('LocalAppData', 'Android', 'Sdk');
    const winDefault = make('AppData', 'Local', 'Android', 'Sdk');

    assert.deepEqual(find({ ANDROID_HOME: sdkHome }, home, 'darwin'), [fromHome, mac, linux]);
    assert.deepEqual(find({ ANDROID_SDK_ROOT: sdkRoot }, home, 'linux'), [fromRoot, mac, linux]);
    assert.deepEqual(find(env, home, 'win32'), [fromHome, fromRoot, winEnv, linux]);
    assert.deepEqual(find({}, home, 'win32'), [winDefault, linux]);

    // Env vars that repeat each other or a standard root yield one entry.
    const macSdk = path.join(home, 'Library', 'Android', 'sdk');
    assert.deepEqual(find({ ANDROID_HOME: macSdk, ANDROID_SDK_ROOT: macSdk }, home, 'darwin'), [
      mac,
      linux,
    ]);
  });
}
