import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { blindRunnerHomes, prepareBlindBoundary } from './blind-boundary.js';
import type { NativeWorkerBlindBoundary } from './blind-launch.js';
import {
  decodeNativeWorkerLaunch,
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
  nativeWorkerProjectToolsFirst,
} from './worker-launch.js';

const blind: NativeWorkerBlindBoundary = {
  capsule: '/work/.farmslot-blind-evals/slot/run-1',
  seatbelt: false,
  environmentNames: ['PATH', 'HOME', 'FARMSLOT_BLIND_TRIAL', 'LITELLM_API_KEY'],
  environment: { FARMSLOT_BLIND_TRIAL: '1' },
};
const launch: NativeWorkerLaunch = {
  leaseId: '11111111-1111-4111-8111-111111111111',
  safetyTier: 'dangerous',
  environment: { set: {}, unset: [] },
  blind,
};

test('the launch contract carries a blind boundary strictly', () => {
  assert.deepEqual(decodeNativeWorkerLaunch(JSON.parse(JSON.stringify(launch))), launch);
  // A gateway may leave the retired field out.
  const { seatbelt: _seatbelt, ...withoutSeatbelt } = blind;
  assert.deepEqual(decodeNativeWorkerLaunch({ ...launch, blind: withoutSeatbelt }), launch);
  const invalid: Array<[unknown, RegExp]> = [
    [{ ...blind, capsule: 'relative' }, /normalized absolute path/],
    [{ ...blind, capsule: '/work/../other' }, /normalized absolute path/],
    [{ ...blind, seatbelt: true }, /Blind eval trials no longer run under macOS Seatbelt/],
    [
      {
        ...blind,
        seatbelt: true,
        authEnvironment: ['LITELLM_API_KEY'],
        storedLoginHome: '/claude',
      },
      /Blind eval trials no longer run under macOS Seatbelt/,
    ],
    [{ ...blind, authEnvironment: ['LITELLM_API_KEY'] }, /Unsupported/],
    [{ ...blind, seatbelt: 'no' }, /boundary seatbelt/],
    [{ ...blind, environmentNames: [] }, /environment names/],
    [{ ...blind, environmentNames: ['PATH', 'a b'] }, /environment names/],
    [{ ...blind, environment: { GH_TOKEN: 'x' } }, /blind environment/],
    [{ ...blind, profile: '/elsewhere.sb' }, /Unsupported/],
    [null, /Invalid native worker blind boundary/],
  ];
  for (const [value, reason] of invalid)
    assert.throws(() => decodeNativeWorkerLaunch({ ...launch, blind: value }), reason);
  assert.throws(
    () =>
      decodeNativeWorkerLaunch({
        ...launch,
        filesystemPolicy: { readOnlyRoots: ['/a'], writableRoots: ['/b'] },
      }),
    /review filesystem policy/,
  );
});

test('the launch digest binds the capsule and its environment', () => {
  const digest = nativeWorkerLaunchDigest(launch);
  const changed: Array<NativeWorkerBlindBoundary | undefined> = [
    undefined,
    { ...blind, capsule: `${blind.capsule}-other` },
    { ...blind, environmentNames: [...blind.environmentNames, 'GH_TOKEN'] },
    { ...blind, environment: {} },
  ];
  for (const next of changed)
    assert.notEqual(nativeWorkerLaunchDigest({ ...launch, blind: next }), digest);
  const reordered = { ...blind, environmentNames: [...blind.environmentNames].reverse() };
  assert.equal(nativeWorkerLaunchDigest({ ...launch, blind: reordered }), digest);
});

test('a blind worker records the runner homes its host uses, or the ones it was given', () => {
  const host = { CLAUDE_CONFIG_DIR: '/host/claude', CODEX_HOME: '/host/codex' };
  assert.deepEqual(blindRunnerHomes(blind, {}, host), {
    codexHome: '/host/codex',
    claudeConfigDir: '/host/claude',
  });
  assert.deepEqual(blindRunnerHomes(blind, { CODEX_HOME: '/set/codex' }, host), {
    codexHome: '/set/codex',
    claudeConfigDir: '/host/claude',
  });
});

// The private temp directory is macOS-shaped, so the positive path needs its real /private/tmp.
test(
  'a blind boundary filters the environment and starts no sandbox',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const capsule = mkdtempSync(join(tmpdir(), 'blind-boundary-'));
    const temporary = mkdtempSync('/private/tmp/fs-blind-');
    t.after(() => {
      rmSync(capsule, { recursive: true, force: true });
      rmSync(temporary, { recursive: true, force: true });
    });
    const boundary = join(capsule, 'boundary');
    mkdirSync(join(boundary, 'bin'), { recursive: true });
    // The worker gets the helper preparation linked, never the ambient name, and the broker
    // socket in its own trial directory.
    const helper = join(capsule, 'node', 'capture-helper');
    mkdirSync(join(capsule, 'node'));
    writeFileSync(helper, '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync(helper, join(boundary, 'bin', 'capture-helper'));
    const names = [
      ...blind.environmentNames,
      'CAPTURE_HELPER_PATH',
      'CAPTURE_HELPER_SOCKET',
      'TMPPREFIX',
      'FARMSLOT_BLIND_NO_SKILLS',
    ];
    const trial = { ...blind, capsule, environmentNames: names };
    await assert.rejects(prepareBlindBoundary(trial), /no private temp directory/);
    const name = temporary.toLowerCase();
    // mkdtemp may use capitals, which blind-git.py's allocation never does.
    if (name !== temporary) {
      mkdirSync(name, { recursive: true, mode: 0o700 });
      t.after(() => rmSync(name, { recursive: true, force: true }));
    }
    symlinkSync(name, join(boundary, 'tmp'));
    const pi = join(capsule, 'trial-pi');
    mkdirSync(join(pi, 'extensions'), { recursive: true });
    symlinkSync(pi, join(boundary, 'pi-agent'));
    const prepared = await prepareBlindBoundary(trial);
    const base = {
      PATH: `/tools:${boundary}/bin:/usr/bin`,
      HOME: '/home',
      GH_TOKEN: 'secret',
      LITELLM_API_KEY: 'model-key',
      FARMSLOT_BLIND_TRIAL: 'ambient',
      FARMSLOT_BLIND_NO_SKILLS: '1',
      FARMSLOT_BLIND_SEATBELT: '1',
      CAPTURE_HELPER_PATH: '/stale/capture-helper',
      CAPTURE_HELPER_SOCKET: '/tmp/capture-helper-501.sock',
      TMPPREFIX: '/operator/zsh',
    };
    const environment = prepared.environment(base);
    assert.deepEqual(environment, {
      HOME: '/home',
      LITELLM_API_KEY: 'model-key',
      PI_CODING_AGENT_DIR: pi,
      PATH: `${boundary}/bin:/tools:/usr/bin`,
      TMPDIR: name,
      TMP: name,
      TEMP: name,
      FARMSLOT_BLIND_BROKER_DIR: `${name}/broker`,
      CAPTURE_HELPER_SOCKET: `${name}/broker/capture-helper.sock`,
      CAPTURE_HELPER_PATH: helper,
      MAC_CHROMIUM_TMPDIR: name,
      CLAUDE_CODE_TMPDIR: name,
      TMPPREFIX: `${name}/zsh`,
      FARMSLOT_BLIND_TRIAL: '1',
    });
    // Only the launch itself turns skills off, never the host's own value above.
    const review = await prepareBlindBoundary({
      ...trial,
      environment: { ...trial.environment, FARMSLOT_BLIND_NO_SKILLS: '1' },
    });
    assert.equal(review.environment({}).FARMSLOT_BLIND_NO_SKILLS, '1');
    // A capsule prepared with Pi's /tmp guard names it, without a change to the launch itself.
    const guard = join(boundary, 'pi-agent/extensions/farmslot-blind-tmp-guard.js');
    writeFileSync(join(pi, 'extensions/farmslot-blind-tmp-guard.js'), '');
    assert.equal(prepared.environment(base).FARMSLOT_BLIND_PI_GUARD, guard);
    // Claude's guard likewise; the first deepEqual above is a capsule prepared before either.
    const claudeGuard = join(boundary, 'claude-tmp-guard.mjs');
    writeFileSync(claudeGuard, '');
    assert.equal(prepared.environment(base).FARMSLOT_BLIND_CLAUDE_GUARD, claudeGuard);
    // A retained capsule can outlive its helper: a link to a file without +x, or to nothing,
    // is not passed on.
    chmodSync(helper, 0o644);
    const unexecutable = (await prepareBlindBoundary(trial)).environment(base);
    assert.equal(unexecutable.CAPTURE_HELPER_PATH, undefined);
    rmSync(helper);
    const missing = (await prepareBlindBoundary(trial)).environment(base);
    assert.equal(missing.CAPTURE_HELPER_PATH, undefined);
  },
);

test(
  'a blind worker writes zsh heredocs in its private temp directory',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const capsule = realpathSync(mkdtempSync(join(tmpdir(), 'blind-heredoc-')));
    const temporary = `/private/tmp/fs-blind-${randomUUID().replaceAll('-', '')}`;
    mkdirSync(temporary, { mode: 0o700 });
    t.after(() => {
      rmSync(capsule, { recursive: true, force: true });
      rmSync(temporary, { recursive: true, force: true });
    });
    const boundary = join(capsule, 'boundary');
    mkdirSync(join(boundary, 'bin'), { recursive: true });
    symlinkSync(temporary, join(boundary, 'tmp'));
    const { environment } = await prepareBlindBoundary({ ...blind, capsule });
    const env = environment({ PATH: '/usr/bin:/bin', TMPPREFIX: '/tmp/zsh' });
    assert.equal(env.TMPPREFIX, join(temporary, 'zsh'));
    const written = spawnSync('/bin/zsh', ['-fc', 'cat <<EOF\nhello\nEOF'], {
      env,
      encoding: 'utf8',
      timeout: 4500,
    });
    assert.equal(written.status, 0, written.stderr);
    assert.equal(written.stdout, 'hello\n');
  },
);

test(
  'a native worker resolves a bare mm-harness to the pinned one, blind or not',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'pinned-harness-')));
    const temporary = `/private/tmp/fs-blind-${randomUUID().replaceAll('-', '')}`;
    mkdirSync(temporary, { mode: 0o700 });
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(temporary, { recursive: true, force: true });
    });
    const tool = (directory: string, name = 'mm-harness') => {
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(join(root, directory, name), '#!/bin/sh\n', { mode: 0o755 });
      return join(root, directory, name);
    };
    const pinned = tool('provider/bin');
    const global = tool('npm-global/bin');
    const shim = tool('.asdf/shims');
    const boundary = join(root, 'boundary');
    mkdirSync(join(boundary, 'bin'), { recursive: true });
    symlinkSync(temporary, join(boundary, 'tmp'));
    const base = { HOME: root, PATH: `${join(root, 'npm-global/bin')}:/usr/bin:/bin` };
    const environment = (harness: string) =>
      nativeWorkerProjectToolsFirst({ ...base, MM_HARNESS_BIN: harness });
    const which = (env: NodeJS.ProcessEnv) =>
      spawnSync('/bin/sh', ['-c', 'command -v mm-harness'], {
        env,
        encoding: 'utf8',
        timeout: 4500,
      }).stdout.trim();
    assert.equal(which(base), global);
    assert.equal(which(environment(pinned)), pinned);
    const prepared = await prepareBlindBoundary({
      ...blind,
      capsule: root,
      environmentNames: [...blind.environmentNames, 'MM_HARNESS_BIN'],
    });
    const trial = prepared.environment(environment(pinned));
    assert.equal(which(trial), pinned);
    assert.ok(trial.PATH?.startsWith(`${join(boundary, 'bin')}:`), 'the stand-ins stay first');
    // Not where it could replace the project's own tools, and not when it is gone.
    tool('provider/bin', 'yarn');
    assert.equal(which(environment(pinned)), shim);
    assert.equal(which(environment(join(root, 'missing/mm-harness'))), shim);
  },
);
