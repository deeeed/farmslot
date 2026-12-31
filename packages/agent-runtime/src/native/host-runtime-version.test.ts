// @farmslot:serial. Uses an owned detached host and OS process cleanup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { RUNTIME_VERSION } from '../version.js';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack, until } from './durability.test-support.js';
import {
  checkNativeHostCompatibility,
  formatNativeHostDriftWarning,
  NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION,
  NATIVE_HOST_PROTOCOL_VERSION,
  nativeHostMetadata,
  nativeHostRunsCurrentRuntime,
  nativeHostVersionSkew,
  nativeIdleStopCleanupMs,
} from './host-runtime.js';
import { type HostIdentity, NATIVE_HOST_EVAL_CAPSULE_VERSION, requestHost } from './ipc.js';
import { nativeRunnerDefinitions } from './registry.js';
import {
  currentRuntimeBuild,
  currentRuntimeEnvFingerprint,
  runtimeBuildIdentity,
} from './runtime-build.js';
import { readJson } from './storage.js';
import { decodeNativeWorkerLaunch } from './worker-launch.js';

test('warm refreshes an idle mismatched host and preserves its retained conversation journal', async () => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const session = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    await client.send('owner', session.id, 'materialized-turn', 'first-review');
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', session.id)).state === 'idle');
    await client.close('owner', session.id);
    const saved = await client.inspect('owner', session.id);
    assert.ok(saved.nativeSessionId);
    const journal = join(fixture.root, 'sessions', session.id + '.journal');
    const bytes = readFileSync(journal);
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
    writeFileSync(hostFile, JSON.stringify({ ...before, runtimeVersion: '0.0.0' }));
    await client.warm();
    const after = readJson<HostIdentity>(hostFile);
    assert.notEqual(after.pid, before.pid, 'an idle host must not retain the previous runtime');
    assert.equal(readJson<Record<string, unknown>>(hostFile).runtimeVersion, RUNTIME_VERSION);
    assert.deepEqual(readFileSync(journal), bytes, 'refresh does not rewrite retained sessions');
    const restored = await client.inspect('owner', session.id);
    assert.equal(restored.nativeSessionId, saved.nativeSessionId);
    assert.equal(restored.generation, saved.generation);
  } finally {
    await stopNativeStack(fixture);
  }
});

test('busy host with incompatible protocol stays alive and readable while admissions fail before IPC', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const session = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
    assert.equal(before.protocolVersion, NATIVE_HOST_PROTOCOL_VERSION);
    assert.equal(before.minSupportedProtocolVersion, NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION);
    writeFileSync(hostFile, JSON.stringify({ ...before, protocolVersion: 0 }));
    await assert.rejects(client.warm(), { code: 'NATIVE_HOST_VERSION_SKEW' });
    assert.equal(readJson<HostIdentity>(hostFile).pid, before.pid);
    assert.equal((await client.inspect('owner', session.id)).id, session.id);
    await assert.rejects(
      client.ensureWorker(
        'owner',
        { sessionId: randomUUID(), runner: 'codex', cwd: fixture.cwd },
        {
          leaseId: randomUUID(),
          safetyTier: 'sandboxed',
          environment: { set: {}, unset: [] },
          reviewerEnvironmentKeys: ['CODEX_HOME'],
        },
      ),
      /Native host runtime version skew.*Protocol incompatibility/,
    );
    // Host declaring a higher minSupportedProtocolVersion also refuses before launch.
    writeFileSync(
      hostFile,
      JSON.stringify({
        ...before,
        protocolVersion: NATIVE_HOST_PROTOCOL_VERSION + 1,
        minSupportedProtocolVersion: NATIVE_HOST_PROTOCOL_VERSION + 1,
      }),
    );
    await assert.rejects(client.warm(), { code: 'NATIVE_HOST_VERSION_SKEW' });
    await client.close('owner', session.id);
  } finally {
    await stopNativeStack(fixture);
  }
});

// A source deploy rebuilds agent-runtime without bumping its version (0.50.6 before and after on
// mini), so a host that loaded the old code passed the version check and kept running it: #2450's
// Claude reviewer fix stayed inert until a manual host refresh.
test('warm refreshes an idle host whose runtime build differs at the same version', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
    assert.equal(before.runtimeBuild, currentRuntimeBuild());
    writeFileSync(hostFile, JSON.stringify({ ...before, runtimeBuild: 'older-build' }));
    await client.warm();
    const after = readJson<HostIdentity>(hostFile);
    assert.notEqual(after.pid, before.pid, 'an idle host must not keep the previous build');
    assert.equal(after.runtimeVersion, RUNTIME_VERSION);
    assert.equal(after.runtimeBuild, currentRuntimeBuild());
  } finally {
    await stopNativeStack(fixture);
  }
});

test('a busy host on a compatible protocol with different build, version, or env warns and allows new launches immediately', async (t) => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (message?: unknown) => {
    warnings.push(String(message ?? ''));
  });
  try {
    await client.warm();
    const session = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);

    // 1. Same version, different build hash -> warns and launches immediately.
    writeFileSync(hostFile, JSON.stringify({ ...before, runtimeBuild: 'older-build-hash-1234' }));
    await client.warm();
    assert.equal(readJson<HostIdentity>(hostFile).pid, before.pid);
    assert.equal((await client.inspect('owner', session.id)).id, session.id);
    const second = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    assert.ok(second.id);
    // The host reports what it runs, and that an eval trial may start on it while it drains.
    const { hostRuntimeBuild, hostEvalCapsuleVersion, hostEvalCapsuleIncompatible, ...rest } =
      client.metadata();
    assert.equal(hostRuntimeBuild, 'older-build-hash-1234');
    assert.equal(hostEvalCapsuleVersion, NATIVE_HOST_EVAL_CAPSULE_VERSION);
    assert.equal(hostEvalCapsuleIncompatible, false);
    assert.equal(rest.hostUpdatePending, true);
    assert.ok(
      warnings.some(
        (line) =>
          line.includes('Native host runtime drift') &&
          line.includes('older-build-') &&
          line.includes(RUNTIME_VERSION),
      ),
      `expected structured drift warning recording node + host builds, got: ${warnings.join(' | ')}`,
    );

    // 2. Different compatible version (newer) and env fingerprint -> warns and launches immediately.
    warnings.length = 0;
    writeFileSync(
      hostFile,
      JSON.stringify({
        ...before,
        runtimeVersion: '9.9.9',
        runtimeEnvFingerprint: 'f'.repeat(64),
        protocolVersion: NATIVE_HOST_PROTOCOL_VERSION + 1,
        minSupportedProtocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
      }),
    );
    const third = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    assert.ok(third.id);
    assert.ok(
      warnings.some((line) => line.includes('9.9.9') && line.includes('env ffffffffffff')),
      `expected version + env drift warning, got: ${warnings.join(' | ')}`,
    );

    await client.close('owner', third.id);
    await client.close('owner', second.id);
    await client.close('owner', session.id);

    // 3. Once every session stops, idle refresh still upgrades the host to the current build.
    await client.warm();
    const after = readJson<HostIdentity>(hostFile);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.runtimeBuild, currentRuntimeBuild());
  } finally {
    await stopNativeStack(fixture);
  }
});

test('the runtime build follows code and ignores tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-build-'));
  try {
    mkdirSync(join(root, 'dist', 'native'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'package.json'), '{"version":"0.50.6"}');
    writeFileSync(join(root, 'dist', 'native', 'claude.js'), 'old');
    writeFileSync(join(root, 'scripts', 'review-filesystem.cjs'), 'sandbox');
    const build = () => runtimeBuildIdentity(root, ['dist', 'scripts']);
    const first = build();
    writeFileSync(join(root, 'dist', 'native', 'claude.test.js'), 'tests are not runtime');
    writeFileSync(join(root, 'dist', 'native', 'claude.js.map'), 'maps are not runtime');
    // A restamp of the build's provenance must not recycle idle hosts.
    writeFileSync(join(root, 'dist', '.build-meta.json'), '{"builtAt":"2026-12-18T00:00:00Z"}');
    assert.equal(build(), first);
    writeFileSync(join(root, 'dist', 'native', 'claude.js'), 'new');
    assert.notEqual(build(), first, 'changed code at the same version is a new build');
    const second = build();
    writeFileSync(join(root, 'scripts', 'review-filesystem.cjs'), 'sandbox v2');
    assert.notEqual(build(), second, 'a host-loaded script is part of the build');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unsupported launch fields identify the key without including its value', () => {
  assert.throws(
    () =>
      decodeNativeWorkerLaunch({
        leaseId: randomUUID(),
        safetyTier: 'sandboxed',
        environment: { set: {}, unset: [] },
        unexpectedLaunchFlag: 'do-not-log-this-value',
      }),
    { message: 'Unsupported native worker launch field: unexpectedLaunchFlag' },
  );
});

test('a launch paused before reservation prevents host retirement', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  let pending: Promise<unknown> | undefined;
  try {
    await client.warm();
    const binary = join(fixture.cwd, 'codex');
    writeFileSync(
      binary,
      readFileSync(binary, 'utf8').replace(
        "if (process.argv.includes('--version')) {",
        `if (process.argv.includes('--version')) {
        const gateFs = require('node:fs'); gateFs.writeFileSync(${JSON.stringify(join(fixture.cwd, 'version-entered'))}, '');
        while (!gateFs.existsSync(${JSON.stringify(join(fixture.cwd, 'version-release'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
      `,
      ),
    );
    pending = client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    const observed = pending.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await until(() => existsSync(join(fixture.cwd, 'version-entered')));
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
    writeFileSync(
      hostFile,
      JSON.stringify({ ...before, runtimeVersion: '0.0.0', protocolVersion: 0 }),
    );
    await assert.rejects(client.warm(), { code: 'NATIVE_HOST_VERSION_SKEW' });
    assert.equal(readJson<HostIdentity>(hostFile).pid, before.pid);
    writeFileSync(join(fixture.cwd, 'version-release'), '');
    const result = await observed;
    assert.ok('value' in result, 'the already-started launch must complete');
    const sessions = await client.list('owner');
    assert.equal(sessions.length, 1);
    await client.close('owner', sessions[0]!.id);
  } finally {
    writeFileSync(join(fixture.cwd, 'version-release'), '');
    if (pending) await Promise.allSettled([pending]);
    await stopNativeStack(fixture);
  }
});

test('PID-only ownership and legacy hosts without an upgrade fence remain readable', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
    const lockFile = join(fixture.root, 'lock/owner.json');
    const lock = readFileSync(lockFile);
    writeFileSync(
      hostFile,
      JSON.stringify({ ...before, runtimeVersion: '0.0.0', protocolVersion: 0 }),
    );
    writeFileSync(lockFile, JSON.stringify({ pid: before.pid }));
    await assert.rejects(client.warm(), { code: 'NATIVE_HOST_VERSION_SKEW' });
    assert.deepEqual(await client.list('owner'), []);
    writeFileSync(lockFile, lock);
    const legacy: Record<string, unknown> = { ...before, protocolVersion: 0 };
    delete legacy.runtimeVersion;
    delete legacy.supportsRuntimeUpgrade;
    writeFileSync(hostFile, JSON.stringify(legacy));
    await assert.rejects(client.warm(), { code: 'NATIVE_HOST_VERSION_SKEW' });
    assert.deepEqual(await client.list('owner'), []);
    assert.equal(readJson<HostIdentity>(hostFile).pid, before.pid);
  } finally {
    await stopNativeStack(fixture);
  }
});

test('an acknowledged upgrade fence refuses late admission through host IPC and keeps reads', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const host = readJson<HostIdentity>(join(fixture.root, 'host.json'));
    assert.deepEqual(await requestHost(host, { method: 'prepareUpgrade', owner: 'owner' }), {
      idle: true,
    });
    assert.deepEqual(await requestHost(host, { method: 'prepareUpgrade', owner: 'owner' }), {
      idle: true,
    });
    await assert.rejects(client.create('owner', { runner: 'codex', cwd: fixture.cwd }), {
      code: 'NATIVE_HOST_VERSION_SKEW',
    });
    assert.deepEqual(await client.list('owner'), []);
  } finally {
    await stopNativeStack(fixture);
  }
});

// A guard on the budget's arithmetic only: no test host is slow enough to show whether
// stopIdleSessionsNativeHost passes it the live runner count.
test('the idle-stop cleanup budget grows with each live runner', () => {
  assert.equal(nativeIdleStopCleanupMs(0), 15_000);
  assert.equal(nativeIdleStopCleanupMs(3), 75_000);
});

test('runtimeEnvFingerprint tracks provider and GUI session env without storing values', () => {
  const base = currentRuntimeEnvFingerprint({
    CODEX_LB_API_KEY: 'secret-one',
    SECURITYSESSIONID: '186b1',
    UNRELATED_VAR: 'a',
  });
  const sameRelevant = currentRuntimeEnvFingerprint({
    SECURITYSESSIONID: '186b1',
    CODEX_LB_API_KEY: 'secret-one',
    UNRELATED_VAR: 'b',
  });
  const keyChanged = currentRuntimeEnvFingerprint({
    CODEX_LB_API_KEY: 'secret-two',
    SECURITYSESSIONID: '186b1',
  });
  const sessionChanged = currentRuntimeEnvFingerprint({
    CODEX_LB_API_KEY: 'secret-one',
    SECURITYSESSIONID: '186b2',
  });

  assert.equal(base, sameRelevant);
  assert.notEqual(base, keyChanged);
  assert.notEqual(base, sessionChanged);
  assert.match(base, /^[a-f0-9]{64}$/);
  assert.ok(!base.includes('secret-one'));

  // Every runner credential/config env var from the shared runner definitions is tracked.
  const empty = currentRuntimeEnvFingerprint({});
  const runnerKeys = new Set(
    Object.values(nativeRunnerDefinitions).flatMap((definition) => definition.account.unset),
  );
  assert.ok(runnerKeys.has('CURSOR_API_KEY'));
  assert.ok(runnerKeys.has('XAI_API_KEY'));
  for (const key of runnerKeys) {
    assert.notEqual(
      currentRuntimeEnvFingerprint({ [key]: 'probe-value' }),
      empty,
      `expected ${key} from nativeRunnerDefinitions to affect runtimeEnvFingerprint`,
    );
  }
});

test('nativeHostRunsCurrentRuntime checks runtimeEnvFingerprint, supports build-only checks, and keeps legacy hosts compatible', () => {
  const hostBase: HostIdentity = {
    runtimeVersion: RUNTIME_VERSION,
    runtimeBuild: currentRuntimeBuild(),
    pid: 1,
    token: 'tok',
    socket: '/tmp/s',
  };

  // Legacy HostIdentity without runtimeEnvFingerprint remains compatible.
  assert.equal(nativeHostRunsCurrentRuntime(hostBase), true);

  // Matching runtimeEnvFingerprint passes.
  const matching: HostIdentity = {
    ...hostBase,
    runtimeEnvFingerprint: currentRuntimeEnvFingerprint(),
  };
  assert.equal(nativeHostRunsCurrentRuntime(matching), true);

  // Different runtimeEnvFingerprint fails by default and mentions env hash in skew error.
  const drifted: HostIdentity = {
    ...hostBase,
    runtimeEnvFingerprint: '0'.repeat(64),
  };
  assert.equal(nativeHostRunsCurrentRuntime(drifted), false);
  const skew = nativeHostVersionSkew(drifted);
  assert.match(skew.message, /env 000000000000/);

  // Build-only checks (e.g. manual CLI refresh from an operator shell) ignore env drift.
  assert.equal(nativeHostRunsCurrentRuntime(drifted, { compareEnv: false }), true);
  assert.doesNotMatch(
    nativeHostVersionSkew(drifted, [], undefined, { compareEnv: false }).message,
    /env 000000000000/,
  );
});

test('a host is eval-incompatible on another protocol or eval capsule version, not on build drift', () => {
  const current: HostIdentity = {
    runtimeVersion: RUNTIME_VERSION,
    runtimeBuild: currentRuntimeBuild(),
    protocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
    evalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    pid: 1,
    token: 'tok',
    socket: '/tmp/s',
  };
  assert.deepEqual(nativeHostMetadata(current), {
    hostRuntimeBuild: currentRuntimeBuild(),
    hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    hostEvalCapsuleIncompatible: false,
  });
  const drifted = { ...current, runtimeVersion: '0.1.0', runtimeBuild: 'older' };
  assert.deepEqual(nativeHostMetadata(drifted), {
    hostRuntimeBuild: 'older',
    hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    hostEvalCapsuleIncompatible: false,
    hostUpdatePending: true,
    hostRuntimeVersion: '0.1.0',
  });
  const incompatible: Partial<HostIdentity>[] = [
    { evalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION + 1 },
    // A host from before the field.
    { evalCapsuleVersion: undefined },
    { protocolVersion: 0 },
  ];
  for (const change of incompatible) {
    const metadata = nativeHostMetadata({ ...drifted, ...change });
    assert.equal(metadata.hostEvalCapsuleIncompatible, true, JSON.stringify(change));
    assert.equal(metadata.hostUpdatePending, true);
  }
  const other = { ...current, evalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION + 1 };
  assert.equal(nativeHostMetadata(other).hostEvalCapsuleIncompatible, true, 'the version alone');
  assert.deepEqual(nativeHostMetadata(undefined), {
    hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    hostEvalCapsuleIncompatible: false,
  });
});

test('checkNativeHostCompatibility allows non-breaking drift and refuses only declared protocol breaks', () => {
  const base: HostIdentity = {
    runtimeVersion: RUNTIME_VERSION,
    runtimeBuild: currentRuntimeBuild(),
    runtimeEnvFingerprint: currentRuntimeEnvFingerprint(),
    protocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
    minSupportedProtocolVersion: NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION,
    pid: 1,
    token: 'tok',
    socket: '/tmp/s',
  };

  const exact = checkNativeHostCompatibility(base);
  assert.equal(exact.compatible, true);
  assert.equal(exact.drifted, false);
  assert.deepEqual(exact.reasons, []);

  // Different build hash at same version -> compatible with drift warning.
  const buildDrift = checkNativeHostCompatibility({ ...base, runtimeBuild: 'deadbeef12345678' });
  assert.equal(buildDrift.compatible, true);
  assert.equal(buildDrift.drifted, true);
  assert.match(formatNativeHostDriftWarning(buildDrift), /build deadbeef1234/);

  // Newer host protocol that still supports node protocol -> compatible.
  const newerHost = checkNativeHostCompatibility({
    ...base,
    runtimeVersion: '9.9.9',
    protocolVersion: NATIVE_HOST_PROTOCOL_VERSION + 1,
    minSupportedProtocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
  });
  assert.equal(newerHost.compatible, true);
  assert.equal(newerHost.drifted, true);

  // Pre-protocol-field host stays compatible at baseline v1, but fails if node raises floor to v2.
  const legacyPreProto: HostIdentity = {
    runtimeVersion: RUNTIME_VERSION,
    runtimeBuild: 'legacy-build',
    pid: 1,
    token: 'tok',
    socket: '/tmp/s',
  };
  assert.equal(checkNativeHostCompatibility(legacyPreProto).compatible, true);
  const raisedFloor = checkNativeHostCompatibility(legacyPreProto, {
    nodeProtocolVersion: 2,
    nodeMinSupportedProtocolVersion: 2,
  });
  assert.equal(raisedFloor.compatible, false);
  assert.match(raisedFloor.incompatibilityReason ?? '', /host protocol v1 is below node minimum/);

  // Declared breaking protocol incompatibility (host below node floor).
  const oldProto = checkNativeHostCompatibility({ ...base, protocolVersion: 0 });
  assert.equal(oldProto.compatible, false);
  assert.match(oldProto.incompatibilityReason ?? '', /host protocol v0 is below node minimum/);

  // Declared breaking protocol incompatibility (host requires newer node protocol).
  const hostRequiresNewer = checkNativeHostCompatibility({
    ...base,
    protocolVersion: 2,
    minSupportedProtocolVersion: 2,
  });
  assert.equal(hostRequiresNewer.compatible, false);
  assert.match(
    hostRequiresNewer.incompatibilityReason ?? '',
    /node protocol v1 is below host minimum/,
  );

  // Malformed protocol declaration is refused cleanly.
  assert.equal(checkNativeHostCompatibility({ ...base, protocolVersion: -1 }).compatible, false);
});

test('warm refreshes an idle host when CODEX_LB_API_KEY or SECURITYSESSIONID drifts', async () => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  const savedCodexKey = process.env.CODEX_LB_API_KEY;
  const savedSecuritySession = process.env.SECURITYSESSIONID;
  try {
    delete process.env.CODEX_LB_API_KEY;
    process.env.SECURITYSESSIONID = '186a1';
    await client.warm();
    const hostFile = join(fixture.root, 'host.json');
    const first = readJson<HostIdentity>(hostFile);
    assert.equal(first.runtimeEnvFingerprint, currentRuntimeEnvFingerprint());
    assert.equal(nativeHostRunsCurrentRuntime(first), true);

    // Adding CODEX_LB_API_KEY drifts the fingerprint and recycles the idle supervisor.
    process.env.CODEX_LB_API_KEY = 'rotated-key';
    assert.equal(nativeHostRunsCurrentRuntime(first), false);
    await client.warm();
    const afterKey = readJson<HostIdentity>(hostFile);
    assert.notEqual(afterKey.pid, first.pid, 'idle host must recycle when provider env drifts');
    assert.equal(afterKey.runtimeEnvFingerprint, currentRuntimeEnvFingerprint());
    assert.ok(!readFileSync(hostFile, 'utf8').includes('rotated-key'));

    // Changing SECURITYSESSIONID (macOS GUI login/WindowServer restart) recycles it too.
    process.env.SECURITYSESSIONID = '186a2';
    assert.equal(nativeHostRunsCurrentRuntime(afterKey), false);
    await client.warm();
    const afterGui = readJson<HostIdentity>(hostFile);
    assert.notEqual(afterGui.pid, afterKey.pid, 'idle host must recycle when GUI session drifts');
    assert.equal(afterGui.runtimeEnvFingerprint, currentRuntimeEnvFingerprint());
  } finally {
    if (savedCodexKey === undefined) delete process.env.CODEX_LB_API_KEY;
    else process.env.CODEX_LB_API_KEY = savedCodexKey;
    if (savedSecuritySession === undefined) delete process.env.SECURITYSESSIONID;
    else process.env.SECURITYSESSIONID = savedSecuritySession;
    await stopNativeStack(fixture);
  }
});
