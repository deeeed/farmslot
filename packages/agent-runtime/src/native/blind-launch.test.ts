import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assertBlindLogin, prepareBlindBoundary } from './blind-boundary.js';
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

test('a missing login names the variables and never a value', () => {
  assert.doesNotThrow(() => assertBlindLogin(blind, { LITELLM_API_KEY: 'key' }, 'pi', 'node'));
  assert.throws(
    () => assertBlindLogin(blind, { LITELLM_API_KEY: ' ', OTHER: 'secret-value' }, 'pi', 'node'),
    (error: Error & { code?: string }) =>
      error.code === 'RUNNER_AUTH_REQUIRED' &&
      /Set one of LITELLM_API_KEY/.test(error.message) &&
      !error.message.includes('secret-value'),
  );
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
    const proof = { ...blind, capsule, seatbelt: false };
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
    const environment = prepared.environment({
      PATH: `/tools:${boundary}/bin:/usr/bin`,
      HOME: '/home',
      GH_TOKEN: 'secret',
      LITELLM_API_KEY: 'model-key',
      FARMSLOT_BLIND_TRIAL: 'ambient',
      FARMSLOT_BLIND_SEATBELT: '1',
    });
    assert.deepEqual(environment, {
      HOME: '/home',
      LITELLM_API_KEY: 'model-key',
      PI_CODING_AGENT_DIR: '/trial/pi',
      PATH: `${boundary}/bin:/tools:/usr/bin`,
      TMPDIR: name,
      TMP: name,
      TEMP: name,
      FARMSLOT_BLIND_BROKER_DIR: `${name}/broker`,
      MAC_CHROMIUM_TMPDIR: name,
      FARMSLOT_BLIND_TRIAL: '1',
    });
    await assert.rejects(
      prepareBlindBoundary({ ...proof, seatbelt: true }),
      /earlier Farmslot/,
      'an allow-all profile is refused',
    );
  },
);
