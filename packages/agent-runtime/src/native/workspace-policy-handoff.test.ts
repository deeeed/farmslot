import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { fixture } from '../../test/native-filesystem-fixture.mjs';

import { decodeRequest } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import {
  NATIVE_WORKER_TRANSFER,
  type NativeWorkerFilesystemPolicy,
  type NativeWorkerLaunch,
} from './worker-launch.js';

test('stopped read-only workspace session transfers to a sibling task directory and resumes', async () => {
  const f = await fixture(true);
  const workspace = join(f.root, 'runs', 'ws-1');
  const source = join(workspace, 'source');
  const task1 = join(workspace, 'task');
  const artifacts1 = join(task1, 'artifacts');
  const task2 = join(workspace, 'tasks', 'run-2');
  const artifacts2 = join(task2, 'artifacts');
  const outside = join(f.root, 'outside');
  await mkdir(source, { recursive: true });
  await mkdir(artifacts1, { recursive: true });
  await mkdir(artifacts2, { recursive: true });
  await mkdir(outside, { recursive: true });

  const manager = new NativeSessionManager(join(f.root, 'state'));
  const sessionId = randomUUID();
  const lease1 = randomUUID();
  const lease2 = randomUUID();
  const previousPolicy: NativeWorkerFilesystemPolicy = {
    readOnlyRoots: [source],
    writableRoots: [task1, artifacts1],
  };
  const nextPolicy: NativeWorkerFilesystemPolicy = {
    readOnlyRoots: [source],
    writableRoots: [task2, artifacts2],
  };
  const launch1: NativeWorkerLaunch = {
    leaseId: lease1,
    executable: f.executable,
    safetyTier: 'sandboxed',
    effort: 'high',
    reviewerEnvironmentKeys: ['CODEX_HOME', 'HOME'],
    environment: { set: { CODEX_HOME: join(f.root, 'codex') }, unset: [] },
    filesystemPolicy: previousPolicy,
  };
  const launch2: NativeWorkerLaunch = {
    ...launch1,
    leaseId: lease2,
    filesystemPolicy: nextPolicy,
  };

  try {
    const first = await manager.ensure(
      'owner',
      { sessionId, cwd: source, runner: 'codex' },
      launch1,
    );

    // Live process cannot change filesystem grants mid-flight.
    assert.throws(
      () =>
        manager.transferWorker(
          'owner',
          sessionId,
          first.generation,
          lease1,
          launch2,
          previousPolicy,
        ),
      /preserve generation and launch configuration/,
    );

    await manager.cancelWorker('owner', sessionId, lease1, first.generation);

    // Tampered effort, safety tier, env, outside writable root, or dropped cwd must refuse.
    const invalidTransfers: Array<[string, NativeWorkerLaunch, NativeWorkerFilesystemPolicy]> = [
      ['effort mismatch', { ...launch2, effort: 'medium' }, previousPolicy],
      ['safetyTier escalation', { ...launch2, safetyTier: 'dangerous' }, previousPolicy],
      [
        'credential env mismatch',
        { ...launch2, environment: { set: { CODEX_HOME: '/foreign' }, unset: [] } },
        previousPolicy,
      ],
      [
        'writable root escapes workspace',
        { ...launch2, filesystemPolicy: { readOnlyRoots: [source], writableRoots: [outside] } },
        previousPolicy,
      ],
      [
        'cwd dropped from next readOnlyRoots',
        {
          ...launch2,
          filesystemPolicy: { readOnlyRoots: [outside], writableRoots: [task2, artifacts2] },
        },
        previousPolicy,
      ],
      [
        'wrong previousFilesystemPolicy',
        launch2,
        { readOnlyRoots: [source], writableRoots: [task2] },
      ],
    ];
    for (const [label, badLaunch, badPrev] of invalidTransfers) {
      assert.throws(
        () =>
          manager.transferWorker('owner', sessionId, first.generation, lease1, badLaunch, badPrev),
        /preserve generation and launch configuration/,
        label,
      );
    }

    // IPC decoder accepts and validates previousFilesystemPolicy.
    const decoded = decodeRequest({
      method: NATIVE_WORKER_TRANSFER,
      owner: 'owner',
      id: sessionId,
      generation: first.generation,
      leaseId: lease1,
      launch: launch2,
      previousFilesystemPolicy: previousPolicy,
    });
    assert.equal(decoded.method, NATIVE_WORKER_TRANSFER);
    if (decoded.method !== NATIVE_WORKER_TRANSFER) throw new Error('Unexpected decoded method');
    assert.deepEqual(decoded.previousFilesystemPolicy, previousPolicy);

    const transferred = manager.transferWorker(
      'owner',
      sessionId,
      first.generation,
      lease1,
      launch2,
      previousPolicy,
    );
    assert.equal(transferred.workerLeaseId, lease2);
    assert.equal(transferred.generation, first.generation);
    assert.equal(transferred.processStopped, true);

    // Idempotent retry after transfer succeeds against the upgraded digest.
    const retried = manager.transferWorker(
      'owner',
      sessionId,
      first.generation,
      lease1,
      launch2,
      previousPolicy,
    );
    assert.equal(retried.workerLeaseId, lease2);

    const resumed = await manager.resumeWorker(
      'owner',
      {
        sessionId,
        cwd: source,
        runner: 'codex',
        resumeSessionId: first.nativeSessionId,
        generation: first.generation,
        commandId: 'warm-command-2',
      },
      launch2,
    );
    assert.equal(resumed.nativeSessionId, first.nativeSessionId);
    assert.notEqual(resumed.generation, first.generation);
    assert.equal(resumed.workerLeaseId, lease2);
    assert.equal(resumed.cwd, source);
  } finally {
    await manager.close('owner', sessionId);
    await rm(f.root, { recursive: true, force: true });
  }
});

test('missing-journal handoff cancel requires explicit stoppedAt proof on the source marker', async () => {
  const f = await fixture(true);
  const stateRoot = join(f.root, 'state');
  const manager = new NativeSessionManager(stateRoot);
  const markerDir = join(stateRoot, 'cancelled-workers');
  await mkdir(markerDir, { recursive: true, mode: 0o700 });
  const sessionId = randomUUID();
  const lease1 = randomUUID();
  const lease2 = randomUUID();
  const markerPath = join(markerDir, `${sessionId}.json`);
  try {
    // Interrupted cancel before closeSession finished lacks stoppedAt -> must NOT confirm stop.
    await writeFile(
      markerPath,
      JSON.stringify({ owner: 'owner', leaseId: lease1, generation: 'gen-1' }),
      { mode: 0o600 },
    );
    await assert.rejects(
      manager.cancelWorker('owner', sessionId, lease2, 'gen-1', lease1),
      /belongs to another owner or task lease|stop cannot be confirmed/,
    );

    // Completed cancel after closeSession finished records stoppedAt -> reconciles cleanly.
    await writeFile(
      markerPath,
      JSON.stringify({
        owner: 'owner',
        leaseId: lease1,
        generation: 'gen-1',
        stoppedAt: '2026-11-18T00:01:00Z',
      }),
      { mode: 0o600 },
    );
    const reconciled = await manager.cancelWorker('owner', sessionId, lease2, 'gen-1', lease1);
    assert.equal(reconciled.cancelled, true);
    assert.equal(reconciled.leaseId, lease2);
    assert.equal(reconciled.generation, 'gen-1');
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
