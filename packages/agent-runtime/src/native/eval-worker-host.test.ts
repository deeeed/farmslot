// @farmslot:serial. Uses an owned detached host and OS process cleanup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack, until } from './durability.test-support.js';
import { claimSessionHost, evalHostRoot } from './eval-worker-host.js';
import { NativeHostDrainMonitor } from './host-drain.js';
import { type HostIdentity, NATIVE_HOST_EVAL_CAPSULE_VERSION } from './ipc.js';
import { readJson } from './storage.js';
import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from './worker-launch.js';
import { routeNativeWorkerSession } from './worker-service.js';

test('a trial launch or resume is refused by an eval host on another eval capsule version, a worker it has is not', async () => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const launch: NativeWorkerLaunch = {
      leaseId: randomUUID(),
      safetyTier: 'sandboxed',
      environment: { set: {}, unset: [] },
    };
    const boundary = {
      capsule: join(fixture.root, 'capsule'),
      seatbelt: false,
      environmentNames: ['PATH'],
      environment: {},
    };
    const params = { runner: 'codex', cwd: fixture.cwd };
    const version = NATIVE_HOST_EVAL_CAPSULE_VERSION;
    /** As a gateway on a release with capsule version `required` sends it to this node. */
    const route = (method: string, request: object, required?: number, blind = false) =>
      routeNativeWorkerSession(client, 'owner', method, {
        ...params,
        ...request,
        launch: blind ? { ...launch, blind: boundary } : launch,
        ...(required === undefined ? {} : { evalCapsuleVersion: required }),
      }) as Promise<{ session: NativeSessionInfo }>;
    const start = (sessionId: string, required?: number, blind = false) =>
      route(NATIVE_WORKER_ENSURE, { sessionId }, required, blind);

    const { session: nonEval } = await start(randomUUID());
    assert.equal(nonEval.nativeHost, undefined, 'only a trial worker names its host');
    // Live eval worker keeps the isolated eval host alive while we test version mismatches.
    const { session: liveEval } = await start(randomUUID(), version);
    const { session: ended } = await start(randomUUID(), version);
    const evalHostFile = join(evalHostRoot(fixture.root), 'host.json');
    const before = readJson<HostIdentity>(evalHostFile);
    // A trial without a capsule boundary has its host named too.
    assert.deepEqual(ended.nativeHost, {
      workerGeneration: ended.generation,
      hostRuntimeBuild: before.runtimeBuild,
      hostEvalCapsuleVersion: version,
      hostUpdatePending: false,
    });
    await client.closeWorker('owner', {
      sessionId: ended.id,
      generation: ended.generation,
      leaseId: launch.leaseId,
    });

    const cases: { host: Partial<HostIdentity>; required?: number }[] = [
      // The version alone, then with the build a deploy left behind; the live eval worker keeps the eval host.
      { host: { evalCapsuleVersion: version + 1 }, required: version },
      { host: { evalCapsuleVersion: undefined, runtimeBuild: 'older' }, required: version },
      // Node and host agree, on an older release than the gateway.
      { host: {}, required: version + 1 },
      // An older gateway sends a blind launch without a version: this node's own applies.
      { host: { evalCapsuleVersion: version + 1 } },
      { host: { evalCapsuleVersion: undefined, runtimeBuild: 'older' } },
    ];
    for (const { host, required } of cases) {
      writeFileSync(evalHostFile, JSON.stringify({ ...before, ...host }));
      const refused = {
        code: 'NATIVE_HOST_VERSION_SKEW',
        message: new RegExp(`needs eval capsule version ${required ?? version}`),
      };
      const fresh = randomUUID();
      await assert.rejects(start(fresh, required, required === undefined), refused);
      const resume = {
        sessionId: ended.id,
        resumeSessionId: ended.nativeSessionId,
        generation: ended.generation,
        commandId: randomUUID(),
      };
      await assert.rejects(
        route(NATIVE_WORKER_RESUME, resume, required, required === undefined),
        refused,
      );
      const listed = await client.list('owner');
      assert.ok(!listed.some(({ id }) => id === fresh), 'nothing was launched');
      assert.equal(listed.find(({ id }) => id === ended.id)?.generation, ended.generation);
      const { session: reconciled } = await start(liveEval.id, required);
      assert.equal(
        reconciled.generation,
        liveEval.generation,
        'the live eval worker is reconciled',
      );
      assert.equal(readJson<HostIdentity>(evalHostFile).pid, before.pid);
    }
  } finally {
    await stopNativeStack(fixture);
  }
});

test('unrelated active chat turns on a stale primary host do not block new eval trials or eval host upgrades', async () => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const version = NATIVE_HOST_EVAL_CAPSULE_VERSION;
    const primaryHostFile = join(fixture.root, 'host.json');
    const primaryBefore = readJson<HostIdentity>(primaryHostFile);

    // Start an active standalone chat turn on the primary host.
    const chat = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    await client.send('owner', chat.id, 'chat-turn-1', 'keep primary busy');
    await until(() => existsSync(join(fixture.cwd, '.turn-ready')));

    // Simulate deploying a new evalCapsuleVersion while the chat turn keeps the primary host on v(N-1).
    writeFileSync(
      primaryHostFile,
      JSON.stringify({
        ...primaryBefore,
        runtimeVersion: '0.53.0',
        runtimeBuild: 'older-primary-build',
        evalCapsuleVersion: version - 1,
      }),
    );
    const metaBeforeEval = client.metadata();
    assert.equal(metaBeforeEval.hostUpdatePending, true);
    assert.equal(metaBeforeEval.hostEvalCapsuleVersion, version);
    assert.equal(metaBeforeEval.hostEvalCapsuleIncompatible, false);

    // Launch a new eval trial worker immediately without waiting for or killing the active chat.
    const launch: NativeWorkerLaunch = {
      leaseId: randomUUID(),
      safetyTier: 'sandboxed',
      environment: { set: {}, unset: [] },
    };
    const trialSessionId = randomUUID();
    const { session: trial } = (await routeNativeWorkerSession(
      client,
      'owner',
      NATIVE_WORKER_ENSURE,
      {
        sessionId: trialSessionId,
        runner: 'codex',
        cwd: fixture.cwd,
        launch,
        evalCapsuleVersion: version,
      },
    )) as { session: NativeSessionInfo };

    const evalHostFile = join(evalHostRoot(fixture.root), 'host.json');
    const evalHost = readJson<HostIdentity>(evalHostFile);
    assert.notEqual(evalHost.pid, primaryBefore.pid, 'eval trial runs in its own isolated host');
    assert.equal(
      readJson<HostIdentity>(primaryHostFile).pid,
      primaryBefore.pid,
      'primary host with active chat turn was not restarted',
    );
    assert.equal(trial.nativeHost?.hostEvalCapsuleVersion, version);
    assert.equal(trial.nativeHost?.hostUpdatePending, false);

    // Session-scoped operations work across both primary and isolated eval hosts concurrently.
    assert.equal((await client.inspect('owner', trial.id)).id, trial.id);
    assert.equal((await client.inspect('owner', chat.id)).id, chat.id);
    const listed = await client.list('owner');
    assert.ok(listed.some((s) => s.id === chat.id));
    assert.ok(listed.some((s) => s.id === trial.id));
    const page = await client.readWorker('owner', trial.id, launch.leaseId);
    assert.equal(page.session.id, trial.id);

    // Close the eval trial worker so eval-host is idle, then simulate an older eval-host build
    // while primary chat is STILL busy: drain monitor must upgrade eval-host independently.
    await client.closeWorker('owner', {
      sessionId: trial.id,
      generation: trial.generation,
      leaseId: launch.leaseId,
    });
    const evalBeforeDrain = readJson<HostIdentity>(evalHostFile);
    writeFileSync(
      evalHostFile,
      JSON.stringify({
        ...evalBeforeDrain,
        runtimeVersion: '0.53.0',
        runtimeBuild: 'older-eval-build',
        evalCapsuleVersion: version - 1,
      }),
    );
    assert.equal(client.metadata().hostEvalCapsuleVersion, version - 1);
    assert.equal(client.metadata().hostEvalCapsuleIncompatible, true);

    let hostStateChanges = 0;
    const monitor = new NativeHostDrainMonitor(client, {
      pollIntervalMs: 60_000,
      onHostStateChange: () => {
        hostStateChanges += 1;
      },
    });
    monitor.arm();
    try {
      await monitor.tick();
      const evalAfterDrain = readJson<HostIdentity>(evalHostFile);
      assert.notEqual(
        evalAfterDrain.pid,
        evalBeforeDrain.pid,
        'idle eval host upgraded independently',
      );
      assert.equal(evalAfterDrain.evalCapsuleVersion, version);
      assert.equal(hostStateChanges, 1, 'host state change pushed while primary remains skewed');
      assert.equal(
        client.metadata().hostUpdatePending,
        true,
        'primary chat host still awaits drain',
      );
      assert.equal(client.metadata().hostEvalCapsuleVersion, version);
      assert.equal(client.metadata().hostEvalCapsuleIncompatible, false);
      assert.equal(
        readJson<HostIdentity>(primaryHostFile).pid,
        primaryBefore.pid,
        'primary host stayed untouched during eval host drain',
      );

      // Even when eval-host was already restored externally (e.g. keeper recovery after crash),
      // the next armed drain tick still invokes onHostStateChange so deduplicated pushes reach the gateway.
      await monitor.tick();
      assert.equal(hostStateChanges, 2, 'armed tick notifies host-state sender even without drain');
    } finally {
      monitor.dispose();
    }

    // Finish the active chat turn cleanly on the untouched primary host.
    await fixture.completeTurn();
    await until(async () => (await client.inspect('owner', chat.id)).state === 'idle');
    await client.close('owner', chat.id);
  } finally {
    await stopNativeStack(fixture);
  }
});

test('durable host claims prevent split-brain on generationless cancel, cancel-first, and standalone ensure conflicts', async () => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const version = NATIVE_HOST_EVAL_CAPSULE_VERSION;
    const launch: NativeWorkerLaunch = {
      leaseId: randomUUID(),
      safetyTier: 'sandboxed',
      environment: { set: {}, unset: [] },
    };

    // 1. Pre-journal eval claim survives a node restart (fresh client with empty in-flight map):
    // generationless cancel routes to eval-host, writes tombstone there, and blocks late launch.
    const preJournalId = randomUUID();
    assert.equal(claimSessionHost(fixture.root, preJournalId, 'eval'), 'eval');
    const restartedClient = new NativeSessionClient(fixture.root);
    const cancelled = await restartedClient.cancelWorker('owner', {
      sessionId: preJournalId,
      leaseId: launch.leaseId,
    });
    assert.equal(cancelled.cancelled, true);
    assert.equal(
      existsSync(
        join(evalHostRoot(fixture.root), 'sessions', 'cancelled-workers', `${preJournalId}.json`),
      ),
      true,
      'cancel tombstone was written on eval-host',
    );
    assert.equal(
      existsSync(join(fixture.root, 'sessions', 'cancelled-workers', `${preJournalId}.json`)),
      false,
      'primary host did not receive eval cancel tombstone',
    );
    await assert.rejects(
      routeNativeWorkerSession(restartedClient, 'owner', NATIVE_WORKER_ENSURE, {
        sessionId: preJournalId,
        runner: 'codex',
        cwd: fixture.cwd,
        launch,
        evalCapsuleVersion: version,
      }),
      /cancelled/i,
    );

    // 2. Cancel-first reservation claims primary so a late eval launch cannot bypass the tombstone.
    const cancelFirstId = randomUUID();
    const firstCancel = await client.cancelWorker('owner', {
      sessionId: cancelFirstId,
      leaseId: launch.leaseId,
    });
    assert.equal(firstCancel.cancelled, true);
    await assert.rejects(
      routeNativeWorkerSession(client, 'owner', NATIVE_WORKER_ENSURE, {
        sessionId: cancelFirstId,
        runner: 'codex',
        cwd: fixture.cwd,
        launch,
        evalCapsuleVersion: version,
      }),
      /cancelled/i,
    );
    assert.equal(
      existsSync(join(evalHostRoot(fixture.root), 'sessions', `${cancelFirstId}.journal`)),
      false,
    );

    // 3. Standalone ensure using a live, archived, or pre-claimed eval worker UUID is rejected
    // before spawning anything on primary.
    const evalWorkerId = randomUUID();
    const { session: evalWorker } = (await routeNativeWorkerSession(
      client,
      'owner',
      NATIVE_WORKER_ENSURE,
      {
        sessionId: evalWorkerId,
        runner: 'codex',
        cwd: fixture.cwd,
        launch,
        evalCapsuleVersion: version,
      },
    )) as { session: NativeSessionInfo };

    await assert.rejects(
      client.ensure('owner', { sessionId: evalWorkerId, runner: 'codex', cwd: fixture.cwd }),
      /isolated eval worker session/,
    );
    assert.equal(existsSync(join(fixture.root, 'sessions', `${evalWorkerId}.journal`)), false);

    // Archive the closed eval worker and verify standalone ensure is still rejected.
    await client.closeWorker('owner', {
      sessionId: evalWorker.id,
      generation: evalWorker.generation,
      leaseId: launch.leaseId,
    });
    const archived = await client.archiveSessions('owner', [evalWorker.id]);
    assert.equal(archived[0]?.outcome, 'archived');
    await assert.rejects(
      restartedClient.ensure('owner', {
        sessionId: evalWorkerId,
        runner: 'codex',
        cwd: fixture.cwd,
      }),
      /isolated eval worker session/,
    );
    assert.equal(existsSync(join(fixture.root, 'sessions', `${evalWorkerId}.journal`)), false);
  } finally {
    await stopNativeStack(fixture);
  }
});
