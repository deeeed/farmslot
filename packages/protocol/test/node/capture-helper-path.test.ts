import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  captureHelperPath,
  captureHelperPathInfo,
  resolveNativeCaptureHelperPath,
} from '../../src/node/capture-helper-path.js';

// A Farmslot.app installed on this machine must not decide these tests.
process.env.FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR = '';

function makeExecutable(path: string, contents = '#!/usr/bin/env bash\n'): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(env)) {
    previous.set(key, process.env[key]);
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('resolves native helper when env points at an npm wrapper shim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const packageRoot = join(dir, 'lib/node_modules/@siteed/capture-helper');
  const binDir = join(packageRoot, 'bin');
  const nativeDir = join(packageRoot, 'native');
  const globalBin = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(nativeDir, { recursive: true });
  mkdirSync(globalBin, { recursive: true });
  const jsShim = join(binDir, 'capture-helper.js');
  const native = join(nativeDir, 'capture-helper');
  const shim = join(globalBin, 'capture-helper');
  writeFileSync(jsShim, '#!/usr/bin/env node\n');
  writeFileSync(native, '#!/usr/bin/env bash\n');
  chmodSync(jsShim, 0o755);
  chmodSync(native, 0o755);
  symlinkSync(jsShim, shim);

  withEnv(
    {
      CAPTURE_HELPER_PATH: shim,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: '',
      HOME: dir,
    },
    () => {
      const expected = realpathSync(native);
      assert.equal(resolveNativeCaptureHelperPath(), expected);
      assert.equal(captureHelperPath(), expected);
      assert.deepEqual(captureHelperPathInfo(), {
        path: expected,
        source: 'env:CAPTURE_HELPER_PATH',
      });
    },
  );
});

test('reports env:SITEED_CAPTURE_HELPER_BIN as the source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const native = join(dir, 'capture-helper');
  makeExecutable(native);
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: native,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: '',
      HOME: '',
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), {
        path: native,
        source: 'env:SITEED_CAPTURE_HELPER_BIN',
      });
    },
  );
});

test('prefers monorepo packages/capture-helper ahead of node_modules, npm-global, and PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const workspaceNative = join(dir, 'packages/capture-helper/native/capture-helper');
  const workspaceScoped = join(dir, 'node_modules/@farmslot/capture-helper/native/capture-helper');
  const legacyGlobal = join(
    dir,
    '.npm-global/lib/node_modules/@siteed/capture-helper/native/capture-helper',
  );
  const pathDir = join(dir, 'bin');
  const pathBin = join(pathDir, 'capture-helper');
  for (const file of [workspaceNative, workspaceScoped, legacyGlobal, pathBin]) {
    mkdirSync(join(file, '..'), { recursive: true });
    makeExecutable(file);
  }
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: dir,
      PATH: pathDir,
      HOME: dir,
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: workspaceNative, source: 'workspace' });
    },
  );
});

test('prefers env override ahead of monorepo packages/capture-helper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const workspaceNative = join(dir, 'packages/capture-helper/native/capture-helper');
  const overrideBin = join(dir, 'override-capture-helper');
  mkdirSync(join(workspaceNative, '..'), { recursive: true });
  makeExecutable(workspaceNative);
  makeExecutable(overrideBin);
  withEnv(
    {
      CAPTURE_HELPER_PATH: overrideBin,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: dir,
      PATH: '',
      HOME: '',
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), {
        path: overrideBin,
        source: 'env:CAPTURE_HELPER_PATH',
      });
    },
  );
});

test('skips a non-executable env or bundled binary and an executable directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  // A stale bundled copy installed without +x, as on a node whose plist names another binary.
  const stale = join(dir, 'node_modules/@farmslot/capture-helper/native/capture-helper');
  const legacy = join(dir, 'node_modules/@siteed/capture-helper/native/capture-helper');
  const pathDir = join(dir, 'bin');
  mkdirSync(join(stale, '..'), { recursive: true });
  mkdirSync(join(legacy, '..'), { recursive: true });
  mkdirSync(join(pathDir, 'capture-helper'), { recursive: true, mode: 0o755 });
  writeFileSync(stale, '#!/usr/bin/env bash\n', { mode: 0o644 });
  makeExecutable(legacy);
  withEnv(
    {
      CAPTURE_HELPER_PATH: stale,
      SITEED_CAPTURE_HELPER_BIN: join(pathDir, 'capture-helper'),
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: dir,
      PATH: pathDir,
      HOME: '',
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: legacy, source: 'workspace' });
    },
  );
});

test('resolves workspace node_modules/@farmslot/capture-helper ahead of legacy @siteed fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const workspaceScoped = join(dir, 'node_modules/@farmslot/capture-helper/native/capture-helper');
  const legacyGlobal = join(
    dir,
    '.npm-global/lib/node_modules/@siteed/capture-helper/native/capture-helper',
  );
  mkdirSync(join(workspaceScoped, '..'), { recursive: true });
  mkdirSync(join(legacyGlobal, '..'), { recursive: true });
  makeExecutable(workspaceScoped);
  makeExecutable(legacyGlobal);
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: dir,
      PATH: '',
      HOME: dir,
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: workspaceScoped, source: 'workspace' });
    },
  );
});

test('reports npm-global (HOME/.npm-global) as the source and prefers @farmslot over @siteed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const legacyDir = join(dir, '.npm-global/lib/node_modules/@siteed/capture-helper/native');
  mkdirSync(legacyDir, { recursive: true });
  const legacyNative = join(legacyDir, 'capture-helper');
  makeExecutable(legacyNative);
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: '',
      HOME: dir,
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: legacyNative, source: 'npm-global' });
    },
  );

  const scopedDir = join(dir, '.npm-global/lib/node_modules/@farmslot/capture-helper/native');
  mkdirSync(scopedDir, { recursive: true });
  const scopedNative = join(scopedDir, 'capture-helper');
  makeExecutable(scopedNative);
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: '',
      HOME: dir,
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: scopedNative, source: 'npm-global' });
    },
  );
});

test('reports npm-root (npm root -g) as the source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const npmBin = join(dir, 'bin');
  const globalRoot = join(dir, 'node_modules');
  const nativeDir = join(globalRoot, '@siteed/capture-helper/native');
  mkdirSync(npmBin, { recursive: true });
  mkdirSync(nativeDir, { recursive: true });
  const native = join(nativeDir, 'capture-helper');
  makeExecutable(native);
  // Fake `npm` that prints the global root regardless of args (npm root -g).
  // Absolute shebang: the test PATH holds only npmBin, so `env bash` would not resolve.
  makeExecutable(join(npmBin, 'npm'), `#!/bin/sh\necho '${globalRoot}'\n`);
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: npmBin,
      HOME: '',
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: native, source: 'npm-root' });
    },
  );
});

test('reports PATH as the source for a bare capture-helper on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const native = join(dir, 'capture-helper');
  makeExecutable(native);
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: dir,
      HOME: '',
    },
    () => {
      assert.deepEqual(captureHelperPathInfo(), { path: native, source: 'PATH' });
    },
  );
});

test('falls back to capture-helper command when no native package binary exists', () => {
  withEnv(
    {
      CAPTURE_HELPER_PATH: undefined,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: '',
      PATH: '',
      HOME: '',
    },
    () => {
      assert.equal(resolveNativeCaptureHelperPath(), null);
      assert.equal(captureHelperPath(), 'capture-helper');
      assert.deepEqual(captureHelperPathInfo(), { path: 'capture-helper', source: 'fallback' });
    },
  );
});

test('ranks the app bundle after env and workspace, before npm-global and PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-capture-helper-'));
  const inApp = 'Farmslot.app/Contents/Helpers/capture-helper';
  const override = join(dir, 'override-capture-helper');
  const workspace = join(dir, 'repo/packages/capture-helper/native/capture-helper');
  const systemApp = join(dir, 'system', inApp);
  const userApp = join(dir, 'Applications', inApp);
  const npmGlobal = join(
    dir,
    '.npm-global/lib/node_modules/@farmslot/capture-helper/native/capture-helper',
  );
  const onPath = join(dir, 'bin/capture-helper');
  const ranked = [
    { path: override, source: 'env:CAPTURE_HELPER_PATH' },
    { path: workspace, source: 'workspace' },
    { path: systemApp, source: 'app-bundle' },
    { path: userApp, source: 'app-bundle' },
    { path: npmGlobal, source: 'npm-global' },
    { path: onPath, source: 'PATH' },
  ];
  for (const { path } of ranked) {
    mkdirSync(join(path, '..'), { recursive: true });
    makeExecutable(path);
  }
  withEnv(
    {
      CAPTURE_HELPER_PATH: override,
      SITEED_CAPTURE_HELPER_BIN: undefined,
      FARMSLOT_CAPTURE_HELPER_REPO_ROOT: join(dir, 'repo'),
      FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR: join(dir, 'system'),
      PATH: join(dir, 'bin'),
      HOME: dir,
    },
    () => {
      for (const expected of ranked) {
        assert.deepEqual(captureHelperPathInfo(), expected);
        // Without +x a candidate is refused, so the next one in the order wins.
        chmodSync(expected.path, 0o644);
      }
      assert.deepEqual(captureHelperPathInfo(), { path: 'capture-helper', source: 'fallback' });
    },
  );
});
