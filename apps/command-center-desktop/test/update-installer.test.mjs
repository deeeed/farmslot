import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { resolveUpdateAssets } from '../src/update-assets.mjs';
import {
  bundlePathFromExecutable,
  inspectInstallTarget,
  readTeamId,
  verifySignature,
} from '../src/update-bundle.mjs';
import { createUpdateInstaller } from '../src/update-installer.mjs';
import { fingerprintApp, launchSwap, takeSwapResult } from '../src/update-swap.mjs';

import {
  installedVersion,
  makeApp,
  serveRelease,
  sha256,
  tempDir,
  zipApp,
} from './update-fixtures.mjs';

const macOnly = { skip: process.platform !== 'darwin' && 'needs macOS codesign and ditto' };

/** An installed 0.2.0, a release of 0.3.0, and an installer between the two. */
async function setup(t, { release: releaseOptions, app: appOptions, tamper, ...options } = {}) {
  const root = tempDir(t);
  for (const name of ['installed', 'next', 'temp']) mkdirSync(join(root, name));
  const installed = makeApp(join(root, 'installed'), '0.2.0');
  const next = makeApp(join(root, 'next'), appOptions?.version ?? '0.3.0', appOptions);
  tamper?.(next);
  const zip = zipApp(next, join(root, 'next.zip'));
  const server = await serveRelease(t, { version: '0.3.0', zip, ...releaseOptions });
  const states = [];
  const tempRoot = join(root, 'temp');
  const installer = createUpdateInstaller({
    currentVersion: '0.2.0',
    executable: join(installed, 'Contents/MacOS/Farmslot'),
    isPackaged: true,
    resultPath: join(root, 'result'),
    allowLoopbackHttp: true,
    onStateChange: (state) => states.push(state),
    tempRoot,
    ...options,
  });
  const assets = resolveUpdateAssets(server.release, {
    version: '0.3.0',
    arch: 'arm64',
    allowLoopbackHttp: true,
  });
  return { assets, installed, installer, root, server, states, tempRoot };
}

async function assertRefused(context, pattern) {
  const state = await context.installer.install(context.assets);
  assert.equal(state.phase, 'error');
  assert.match(state.error, pattern);
  assert.deepEqual(readdirSync(context.tempRoot), []);
  assert.equal(installedVersion(context.installed), '0.2.0');
  assert.equal(await context.installer.finish(), false);
}

test('an update is downloaded, verified and staged in a private folder', macOnly, async (t) => {
  const context = await setup(t);
  assert.equal((await context.installer.install(context.assets)).phase, 'ready');
  const phases = new Set(context.states.map(({ phase }) => phase));
  assert.deepEqual([...phases], ['downloading', 'verifying', 'ready']);
  assert.ok(context.states.some(({ percent }) => percent === 100));
  const [work] = readdirSync(context.tempRoot);
  assert.equal(statSync(join(context.tempRoot, work)).mode & 0o777, 0o700);
  assert.equal(installedVersion(context.installed), '0.2.0');
});

test('a wrong checksum, version, app or signature is refused', macOnly, async (t) => {
  const cases = [
    [
      { release: { checksums: `${sha256('other')}  Farmslot-0.3.0-arm64.zip\n` } },
      /does not match its SHA-256/,
    ],
    [{ release: { checksums: '' } }, /exactly once/],
    [{ app: { version: '0.2.9' } }, /contains version 0\.2\.9/],
    [{ app: { id: 'io.farmslot.other' } }, /contains io\.farmslot\.other/],
    [
      { tamper: (app) => appendFileSync(join(app, 'Contents/Resources/version.txt'), 'x') },
      /signature of the update is not valid/,
    ],
    [{ maxZipBytes: 100 }, /larger than the 100 byte limit/],
  ];
  await Promise.all(
    cases.map(async ([options, pattern]) => assertRefused(await setup(t, options), pattern)),
  );
});

test('an untrusted redirect, a stall and a lying size are refused', macOnly, async (t) => {
  const redirected = await setup(t);
  redirected.server.routes['/storage/zip'] = (_req, res) =>
    res.writeHead(302, { Location: 'https://evil.example/zip' }).end();
  await assertRefused(redirected, /"evil\.example" is not trusted/);

  const stalled = await setup(t, { stallTimeoutMs: 150 });
  stalled.server.routes['/storage/zip'] = (_req, res) => {
    res.writeHead(200, { 'Content-Length': 1000 });
    res.write('start');
  };
  await assertRefused(stalled, /stalled/);

  // Without Content-Length, only counting the received bytes can stop the download.
  const endless = await setup(t, { maxZipBytes: 50_000 });
  endless.server.routes['/storage/zip'] = (_req, res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(200_000));
  };
  await assertRefused(endless, /larger than/);
});

test('quitting during a download cancels it and removes its files', macOnly, async (t) => {
  const context = await setup(t);
  const requested = new Promise((resolve) => {
    context.server.routes['/storage/zip'] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': 1000 });
      res.write('start');
      resolve();
    };
  });
  const pending = context.installer.install(context.assets);
  await requested;
  assert.equal(await context.installer.finish(), false);
  assert.equal((await pending).phase, 'idle');
  assert.deepEqual(readdirSync(context.tempRoot), []);
});

const XCODE = '/Applications/Xcode.app';

test('a signed app accepts updates from its own team only', macOnly, async (t) => {
  const adHoc = makeApp(tempDir(t), '0.3.0');
  assert.equal(await readTeamId(adHoc), null);
  assert.equal(await verifySignature(adHoc, adHoc), null);
  if (!existsSync(XCODE)) return t.skip('needs Xcode, as an app that a team signed');
  const team = await readTeamId(XCODE);
  assert.match(team, /^[A-Z0-9]{10}$/);
  await assert.rejects(verifySignature(adHoc, XCODE), new RegExp(`team none, not by ${team}`));
  // Xcode's tools name its team in their signature, but no certificate of that team signed them.
  const tool = join(XCODE, 'Contents/Developer/usr/bin/xcodebuild');
  assert.equal(await readTeamId(tool), team);
  await assert.rejects(verifySignature(tool, XCODE), /not signed with a certificate of team/);
});

test('a copy that cannot replace itself says why', macOnly, async (t) => {
  const app = makeApp(tempDir(t), '0.2.0');
  const executable = join(app, 'Contents/MacOS/Farmslot');
  const inspect = (options) => inspectInstallTarget({ executable, isPackaged: true, ...options });
  assert.deepEqual(await inspect(), { path: app, reason: null });
  assert.match((await inspect({ isPackaged: false })).reason, /development build/);
  assert.match((await inspect({ development: true })).reason, /development build/);
  const translocated = '/private/var/folders/x/AppTranslocation/1/d/Farmslot.app';
  const moved = await inspect({ executable: `${translocated}/Contents/MacOS/Farmslot` });
  assert.match(moved.reason, /Move Farmslot to Applications/);
  assert.equal(bundlePathFromExecutable('/usr/local/bin/node'), null);

  chmodSync(join(app, '..'), 0o500);
  assert.match((await inspect()).reason, /cannot change/);
  chmodSync(join(app, '..'), 0o700);
});

test('an app on a read-only disk image cannot replace itself', macOnly, async (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, 'source'));
  makeApp(join(root, 'source'), '0.2.0');
  const [image, mount] = [join(root, 'app.dmg'), join(root, 'mount')];
  const hdiutil = (...args) => execFileSync('/usr/bin/hdiutil', args, { stdio: 'pipe' });
  hdiutil('makehybrid', '-hfs', '-o', image, join(root, 'source'));
  hdiutil('attach', image, '-readonly', '-nobrowse', '-mountpoint', mount);
  try {
    const executable = join(mount, 'Farmslot.app/Contents/MacOS/Farmslot');
    const { path, reason } = await inspectInstallTarget({ executable, isPackaged: true });
    assert.equal(path, null);
    assert.match(reason, /read-only disk/);
  } finally {
    hdiutil('detach', mount, '-force');
  }
});

/** A process that stands in for the running app until `quit` is called. */
function runningApp(t) {
  const child = spawn('/bin/cat', { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  return { pid: child.pid, quit: () => child.stdin.end() };
}

/** Wait for the swap helper. It is unref'd so the app can quit, which would also end this test. */
function helperExit(helper) {
  helper.ref();
  return once(helper, 'exit');
}

test('the swap waits for the app to quit, then replaces it and cleans up', macOnly, async (t) => {
  const { assets, installed, installer, root, tempRoot } = await setup(t);
  await installer.install(assets);
  const [work] = readdirSync(tempRoot);
  const app = runningApp(t);
  const helper = await launchSwap({
    staged: join(tempRoot, work, 'app/Farmslot.app'),
    target: installed,
    workDir: join(tempRoot, work),
    resultPath: join(root, 'result'),
    version: '0.3.0',
    relaunch: false,
    installed: await fingerprintApp(installed),
    pid: app.pid,
  });
  const done = helperExit(helper);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(installedVersion(installed), '0.2.0');
  app.quit();
  await done;
  assert.equal(installedVersion(installed), '0.3.0');
  assert.deepEqual(readdirSync(join(root, 'installed')), ['Farmslot.app']);
  assert.deepEqual(readdirSync(tempRoot), []);
  verify(installed);
  assert.equal((await takeSwapResult(join(root, 'result'))).outcome, 'installed');
  assert.equal(await takeSwapResult(join(root, 'result')), null);
});

const verify = (app) =>
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });

/** Swap a staged 0.3.0 over an installed 0.2.0 for an app that has already quit. */
async function swap(t, { keepRunning, nextApp, prepare = () => {}, ...options } = {}) {
  const root = tempDir(t);
  // Quotes, spaces and shell syntax in a path must reach the helper unchanged.
  const parent = join(root, `it's $(touch pwned) "here"`);
  const workDir = join(root, 'work');
  mkdirSync(parent);
  mkdirSync(workDir);
  const target = makeApp(parent, '0.2.0');
  const staged = makeApp(workDir, '0.3.0', nextApp);
  const installed = await fingerprintApp(target);
  prepare({ parent, root, staged, target });
  const app = runningApp(t);
  if (!keepRunning) app.quit();
  const helper = await launchSwap({
    staged,
    target,
    workDir,
    installed,
    resultPath: join(root, 'result'),
    version: '0.3.0',
    relaunch: false,
    pid: app.pid,
    ...options,
  });
  await helperExit(helper);
  verify(target);
  assert.deepEqual(readdirSync(parent), ['Farmslot.app']);
  const result = await takeSwapResult(join(root, 'result'));
  return { result, staged, version: installedVersion(target) };
}

test('the swap restores the previous app when macOS cannot open the update', macOnly, async (t) => {
  const { result, version } = await swap(t, {
    relaunch: true,
    nextApp: { minimumSystem: '99.0' },
  });
  assert.equal(version, '0.2.0');
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /previous version was restored/);
});

test('the swap keeps the installed app when it cannot proceed', macOnly, async (t) => {
  const setFlag = (flag, path) => execFileSync('/usr/bin/chflags', [flag, path]);
  const cases = [
    [
      {
        prepare: ({ staged }) =>
          appendFileSync(join(staged, 'Contents/Resources/version.txt'), 'x'),
      },
      /damaged/,
    ],
    [{ requirement: 'anchor apple generic' }, /damaged/],
    [{ keepRunning: true, maxWaitSeconds: 0 }, /did not quit/],
    // An immutable app can be read and verified, but not moved.
    [{ prepare: ({ staged }) => setFlag('uchg', staged) }, /could not be moved into place/],
  ];
  const outcomes = await Promise.all(cases.map(([options]) => swap(t, options)));
  for (const [index, { result, staged, version }] of outcomes.entries()) {
    if (existsSync(staged)) setFlag('nouchg', staged);
    assert.equal(version, '0.2.0');
    assert.equal(result.outcome, 'failed');
    assert.match(result.message, cases[index][1]);
  }
});

test('the swap leaves a version installed in the meantime alone', macOnly, async (t) => {
  const { result, version } = await swap(t, {
    prepare: ({ parent, root }) => {
      const other = join(root, 'other');
      mkdirSync(other);
      const newer = makeApp(other, '0.4.0');
      renameSync(join(parent, 'Farmslot.app'), join(other, 'old.app'));
      renameSync(newer, join(parent, 'Farmslot.app'));
    },
  });
  assert.equal(version, '0.4.0');
  assert.equal(result.outcome, 'skipped');
});

/** Swap from this disk to an app on a new disk image, whose file system is `format`. */
async function swapOntoVolume(t, format) {
  const root = tempDir(t);
  const [image, mount] = [join(root, 'disk.dmg'), join(root, 'mount')];
  const hdiutil = (...args) => execFileSync('/usr/bin/hdiutil', args, { stdio: 'pipe' });
  hdiutil('create', '-size', '20m', '-fs', format, '-volname', 'FarmslotTest', image);
  hdiutil('attach', image, '-nobrowse', '-mountpoint', mount);
  try {
    const target = makeApp(mount, '0.2.0');
    const workDir = join(root, 'work');
    mkdirSync(workDir);
    const helper = await launchSwap({
      staged: makeApp(workDir, '0.3.0'),
      target,
      workDir,
      installed: await fingerprintApp(target),
      resultPath: join(root, 'result'),
      version: '0.3.0',
      relaunch: false,
      pid: 2 ** 30, // Above the highest process ID, so the app counts as already quit.
    });
    await helperExit(helper);
    const { outcome } = await takeSwapResult(join(root, 'result'));
    const apps = readdirSync(mount).filter((name) => name.includes('Farmslot'));
    return { apps, outcome, version: installedVersion(target) };
  } finally {
    hdiutil('detach', mount, '-force');
  }
}

test('the swap installs onto another APFS volume', macOnly, async (t) => {
  const expected = { apps: ['Farmslot.app'], outcome: 'installed', version: '0.3.0' };
  assert.deepEqual(await swapOntoVolume(t, 'APFS'), expected);
});

test('a volume without an atomic exchange keeps the installed app', macOnly, async (t) => {
  const expected = { apps: ['Farmslot.app'], outcome: 'failed', version: '0.2.0' };
  assert.deepEqual(await swapOntoVolume(t, 'HFS+'), expected);
});

test('an app replaced after it started does not update itself', macOnly, async (t) => {
  const context = await setup(t, { currentVersion: '0.1.0' });
  await assertRefused(context, /replaced after it started/);
});

test('a failed swap is reported once at the next launch', macOnly, async (t) => {
  const { installer, root } = await setup(t);
  appendFileSync(join(root, 'result'), 'failed\n0.3.0\nThe downloaded update is damaged.\n');
  const state = await installer.reportLastSwap();
  assert.equal(state.phase, 'error');
  assert.match(state.error, /damaged/);
  assert.equal(await installer.reportLastSwap(), null);
});
