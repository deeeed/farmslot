// @farmslot:serial. Uses an owned detached host and OS process cleanup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack } from './durability.test-support.js';
import type { HostIdentity } from './ipc.js';
import { readJson } from './storage.js';
import type { NativeWorkerLaunch } from './worker-launch.js';

test('a blind launch or resume is refused by the host it reaches, a worker that host has is not', async () => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  try {
    await client.warm();
    const launch: NativeWorkerLaunch = {
      leaseId: randomUUID(),
      safetyTier: 'sandboxed',
      environment: { set: {}, unset: [] },
    };
    const blind: NativeWorkerLaunch = {
      ...launch,
      blind: {
        capsule: join(fixture.root, 'capsule'),
        seatbelt: false,
        environmentNames: ['PATH'],
        environment: {},
      },
    };
    const params = { runner: 'codex', cwd: fixture.cwd };
    const live = await client.ensureWorker('owner', { ...params, sessionId: randomUUID() }, launch);
    assert.equal(live.nativeHost, undefined, 'only a blind launch names its host');
    const ended = await client.ensureWorker(
      'owner',
      { ...params, sessionId: randomUUID() },
      launch,
    );
    await client.closeWorker('owner', {
      sessionId: ended.id,
      generation: ended.generation,
      leaseId: launch.leaseId,
    });

    // A protocol-compatible host on another capsule version: the live worker keeps it running.
    const hostFile = join(fixture.root, 'host.json');
    const before = readJson<HostIdentity>(hostFile);
    for (const evalCapsuleVersion of [2, undefined]) {
      writeFileSync(
        hostFile,
        JSON.stringify({ ...before, runtimeBuild: 'older', evalCapsuleVersion }),
      );
      const refused = {
        code: 'NATIVE_HOST_VERSION_SKEW',
        message: /upgrade required for eval capsule version 1/,
      };
      const fresh = { ...params, sessionId: randomUUID() };
      await assert.rejects(client.ensureWorker('owner', fresh, blind), refused);
      const resume = {
        ...params,
        sessionId: ended.id,
        resumeSessionId: ended.nativeSessionId,
        generation: ended.generation,
        commandId: randomUUID(),
      };
      await assert.rejects(client.resumeWorker('owner', resume, blind), refused);
      const listed = await client.list('owner');
      assert.ok(!listed.some(({ id }) => id === fresh.sessionId), 'nothing was launched');
      assert.equal(listed.find(({ id }) => id === ended.id)?.generation, ended.generation);
      // Another worker may still launch there; a blind request for a live one reaches the host,
      // which answers it: here it refuses the changed launch, not the version.
      await client.ensureWorker('owner', { ...params, sessionId: live.id }, launch);
      await assert.rejects(
        client.ensureWorker('owner', { ...params, sessionId: live.id }, blind),
        (error: Error & { code?: string }) => error.code !== refused.code,
      );
      assert.equal(readJson<HostIdentity>(hostFile).pid, before.pid);
    }
  } finally {
    await stopNativeStack(fixture);
  }
});
