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

import { assertBlindLogin, blindRunnerHomes, prepareBlindBoundary } from './blind-boundary.js';
import type { NativeWorkerBlindBoundary } from './blind-launch.js';
import { runsToolsUnasked, sandboxReplacesApprovals } from './review-sandbox.js';
import {
  decodeNativeWorkerLaunch,
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
} from './worker-launch.js';

const blind: NativeWorkerBlindBoundary = {
  capsule: '/work/.farmslot-blind-evals/slot/run-1',
  seatbelt: true,
  environmentNames: ['PATH', 'HOME', 'FARMSLOT_BLIND_TRIAL', 'LITELLM_API_KEY'],
  environment: { FARMSLOT_BLIND_TRIAL: '1' },
  authEnvironment: ['LITELLM_API_KEY'],
};
const launch: NativeWorkerLaunch = {
  leaseId: '11111111-1111-4111-8111-111111111111',
  safetyTier: 'dangerous',
  environment: { set: {}, unset: [] },
  blind,
};

test('the launch contract carries a blind boundary strictly', () => {
  assert.deepEqual(decodeNativeWorkerLaunch(JSON.parse(JSON.stringify(launch))), launch);
  const invalid: Array<[unknown, RegExp]> = [
    [{ ...blind, capsule: 'relative' }, /normalized absolute path/],
    [{ ...blind, capsule: '/work/../other' }, /normalized absolute path/],
    [{ ...blind, seatbelt: undefined }, /state its sandbox/],
    [{ ...blind, environmentNames: [] }, /environment names/],
    [{ ...blind, environmentNames: ['PATH', 'a b'] }, /environment names/],
    [{ ...blind, environment: { GH_TOKEN: 'x' } }, /blind environment/],
    [{ ...blind, storedLoginHome: 'relative' }, /login home/],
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

test('the launch digest binds the capsule, its sandbox and its environment', () => {
  const digest = nativeWorkerLaunchDigest(launch);
  const changed: Array<NativeWorkerBlindBoundary | undefined> = [
    undefined,
    { ...blind, capsule: `${blind.capsule}-other` },
    { ...blind, seatbelt: false },
    { ...blind, environmentNames: [...blind.environmentNames, 'GH_TOKEN'] },
    { ...blind, environment: {} },
    { ...blind, storedLoginHome: '/trial/claude' },
  ];
  for (const next of changed)
    assert.notEqual(nativeWorkerLaunchDigest({ ...launch, blind: next }), digest);
  const reordered = { ...blind, environmentNames: [...blind.environmentNames].reverse() };
  assert.equal(nativeWorkerLaunchDigest({ ...launch, blind: reordered }), digest);
});

test('a blind sandbox does not replace the safety tier, as a read-only review sandbox does', () => {
  const review = { executable: '/usr/bin/sandbox-exec', args: [] };
  const trial = { ...review, runnerHome: '/private/tmp/fs-blind-x/runner-home' };
  assert.equal(sandboxReplacesApprovals(review), true);
  assert.equal(sandboxReplacesApprovals(trial), false);
  assert.equal(runsToolsUnasked({ processSandbox: trial, safetyTier: 'sandboxed' }), false);
  assert.equal(runsToolsUnasked({ processSandbox: trial, safetyTier: 'dangerous' }), true);
});

test('a missing login names the variables and never a value', async () => {
  await assertBlindLogin(blind, { LITELLM_API_KEY: 'key' }, 'pi', 'node');
  await assert.rejects(
    assertBlindLogin(blind, { LITELLM_API_KEY: ' ', OTHER: 'secret-value' }, 'pi', 'node'),
    (error: Error & { code?: string }) =>
      error.code === 'RUNNER_AUTH_REQUIRED' &&
      /Set one of LITELLM_API_KEY/.test(error.message) &&
      !error.message.includes('secret-value'),
  );
});

test(
  'a login stored in a configured Claude home counts only when the sandbox lets the worker read it',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'blind-login-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'claude');
    const profile = join(root, 'boundary', 'sandbox.sb');
    const credentials = join(home, '.credentials.json');
    mkdirSync(home);
    mkdirSync(join(root, 'boundary'));
    const check = () =>
      assertBlindLogin({ ...blind, capsule: root, storedLoginHome: home }, {}, 'claude', 'node');
    writeFileSync(profile, '(version 1)(allow default)');
    await assert.rejects(check(), /Set one of/, 'no stored login');
    writeFileSync(credentials, 'not json');
    await assert.rejects(check(), /Set one of/);
    writeFileSync(credentials, JSON.stringify({ claudeAiOauth: { accessToken: 'token' } }));
    await check();
    writeFileSync(profile, `(version 1)(allow default)(deny file-read* (subpath "${home}"))`);
    await assert.rejects(check(), /Set one of/, 'the worker could not read it');
  },
);

test('only a proof worker records the runner homes its host uses', () => {
  const host = { CLAUDE_CONFIG_DIR: '/host/claude', CODEX_HOME: '/host/codex' };
  assert.deepEqual(blindRunnerHomes({ ...blind, seatbelt: false }, {}, host), {
    codexHome: '/host/codex',
    claudeConfigDir: '/host/claude',
  });
  assert.deepEqual(blindRunnerHomes(blind, { CODEX_HOME: '/trial/codex' }, host), {
    codexHome: '/trial/codex',
    claudeConfigDir: '',
  });
});

// The private temp directory is macOS-shaped, so the positive path needs its real /private/tmp.
test(
  'a proof boundary filters the environment without a sandbox',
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
    writeFileSync(join(boundary, 'sandbox.sb'), '(version 1)(allow default)');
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
    ];
    const proof = { ...blind, capsule, seatbelt: false, environmentNames: names };
    await assert.rejects(prepareBlindBoundary(proof), /no private temp directory/);
    const name = temporary.toLowerCase();
    // mkdtemp may use capitals, which blind-git.py's allocation never does.
    if (name !== temporary) {
      mkdirSync(name, { recursive: true, mode: 0o700 });
      t.after(() => rmSync(name, { recursive: true, force: true }));
    }
    symlinkSync(name, join(boundary, 'tmp'));
    symlinkSync('/trial/pi', join(boundary, 'pi-agent'));
    const prepared = await prepareBlindBoundary(proof);
    assert.equal(prepared.processSandbox, undefined);
    const base = {
      PATH: `/tools:${boundary}/bin:/usr/bin`,
      HOME: '/home',
      GH_TOKEN: 'secret',
      LITELLM_API_KEY: 'model-key',
      FARMSLOT_BLIND_TRIAL: 'ambient',
      FARMSLOT_BLIND_SEATBELT: '1',
      CAPTURE_HELPER_PATH: '/stale/capture-helper',
      CAPTURE_HELPER_SOCKET: '/tmp/capture-helper-501.sock',
      TMPPREFIX: '/operator/zsh',
    };
    const environment = prepared.environment(base);
    assert.deepEqual(environment, {
      HOME: '/home',
      LITELLM_API_KEY: 'model-key',
      PI_CODING_AGENT_DIR: '/trial/pi',
      PATH: `${boundary}/bin:/tools:/usr/bin`,
      TMPDIR: name,
      TMP: name,
      TEMP: name,
      FARMSLOT_BLIND_BROKER_DIR: `${name}/broker`,
      CAPTURE_HELPER_SOCKET: `${name}/broker/capture-helper.sock`,
      CAPTURE_HELPER_PATH: helper,
      MAC_CHROMIUM_TMPDIR: name,
      FARMSLOT_BLIND_TRIAL: '1',
    });
    // A retained capsule can outlive its helper: a link to a file without +x, or to nothing,
    // is not passed on.
    chmodSync(helper, 0o644);
    const unexecutable = (await prepareBlindBoundary(proof)).environment(base);
    assert.equal(unexecutable.CAPTURE_HELPER_PATH, undefined);
    rmSync(helper);
    const missing = (await prepareBlindBoundary(proof)).environment(base);
    assert.equal(missing.CAPTURE_HELPER_PATH, undefined);
    await assert.rejects(
      prepareBlindBoundary({ ...proof, seatbelt: true }),
      /earlier Farmslot/,
      'an allow-all profile is refused',
    );
  },
);

test(
  'a sandboxed worker writes zsh heredocs in its private temp directory',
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
    // Shared temp as blind-git.py denies it, reopening only the trial directory.
    writeFileSync(
      join(boundary, 'sandbox.sb'),
      `(version 1)(allow default)(deny file-read* file-write* (subpath "/private/tmp"))(allow file-read* file-write* (subpath "${temporary}"))`,
    );
    const { environment, processSandbox } = await prepareBlindBoundary({ ...blind, capsule });
    assert.ok(processSandbox);
    const env = environment({ PATH: '/usr/bin:/bin', TMPPREFIX: '/tmp/zsh' });
    assert.equal(env.TMPPREFIX, join(temporary, 'zsh'));
    const heredoc = (workerEnv: NodeJS.ProcessEnv) =>
      spawnSync(
        processSandbox.executable,
        [...processSandbox.args, '/bin/zsh', '-fc', 'cat <<EOF\nhello\nEOF'],
        { env: workerEnv, encoding: 'utf8', timeout: 4500 },
      );
    const written = heredoc(env);
    assert.equal(written.status, 0, written.stderr);
    assert.equal(written.stdout, 'hello\n');
    const unassigned = heredoc({ ...env, TMPPREFIX: undefined });
    assert.equal(unassigned.stdout, '');
    assert.match(unassigned.stderr, /operation not permitted/i);
  },
);
