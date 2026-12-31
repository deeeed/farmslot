// @farmslot:serial. Uses an owned detached host and OS process cleanup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack } from './durability.test-support.js';
import { type HostIdentity, NATIVE_HOST_EVAL_CAPSULE_VERSION } from './ipc.js';
import { readJson } from './storage.js';
import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from './worker-launch.js';
import { routeNativeWorkerSession } from './worker-service.js';

test('a trial launch or resume is refused by a host on another eval capsule version, a worker it has is not', async () => {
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

    const { session: live } = await start(randomUUID());
    assert.equal(live.nativeHost, undefined, 'only a trial worker names its host');
    const { session: ended } = await start(randomUUID(), version);
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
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
      // The version alone, then with the build a deploy left behind; the live worker keeps the host.
      { host: { evalCapsuleVersion: version + 1 }, required: version },
      { host: { evalCapsuleVersion: undefined, runtimeBuild: 'older' }, required: version },
      // Node and host agree, on an older release than the gateway.
      { host: {}, required: version + 1 },
      // An older gateway sends a blind launch without a version: this node's own applies.
      { host: { evalCapsuleVersion: version + 1 } },
      { host: { evalCapsuleVersion: undefined, runtimeBuild: 'older' } },
    ];
    for (const { host, required } of cases) {
      writeFileSync(hostFile, JSON.stringify({ ...before, ...host }));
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
      const { session: reconciled } = await start(live.id, required);
      assert.equal(reconciled.generation, live.generation, 'the live worker is reconciled');
      assert.equal(readJson<HostIdentity>(hostFile).pid, before.pid);
    }
  } finally {
    await stopNativeStack(fixture);
  }
});
