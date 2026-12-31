import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Methods } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack, until } from './durability.test-support.js';
import { refreshAndRehydrateStaleHost } from './host-drain-rehydrate.js';
import { type HostIdentity, socketDirectory } from './ipc.js';
import { routeNativeSession } from './service.js';
import { readJson } from './storage.js';
import { NATIVE_SESSION_LIST_WAITS } from './supervision.js';
import { NATIVE_WORKER_CANCEL_COMMAND, type NativeWorkerLaunch } from './worker-launch.js';
import { routeNativeWorkerSession } from './worker-service.js';

test('worker host rejects public input and accepts only leased commands and permission replies', async (t) => {
  const fixture = setup();
  const client = new NativeSessionClient(fixture.root);
  const launch: NativeWorkerLaunch = {
    leaseId: randomUUID(),
    executable: join(fixture.cwd, 'codex'),
    safetyTier: 'sandboxed',
    environment: { set: {}, unset: [] },
  };
  try {
    const session = await client.ensureWorker(
      'owner',
      { sessionId: randomUUID(), runner: 'codex', cwd: fixture.cwd },
      launch,
    );
    const target = {
      sessionId: session.id,
      generation: session.generation,
      leaseId: launch.leaseId,
    };
    // Trusted farm dispatch, monitoring and recovery read through the shared service.
    const snapshot = await routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_READ, {
      sessionId: session.id,
      limit: 1,
    });
    assert(snapshot && typeof snapshot === 'object');
    assert.equal(Reflect.get(snapshot, 'session').workerManaged, true);
    await assert.rejects(
      client.send('owner', session.id, 'unleased', 'approval'),
      /requires its run context/,
    );
    await assert.rejects(client.interrupt('owner', session.id), /requires its run context/);
    await assert.rejects(client.close('owner', session.id), /requires its run context/);
    await assert.rejects(
      client.sendWorker('owner', { ...target, leaseId: randomUUID() }, 'stale', 'approval'),
      /lease changed/,
    );
    assert.equal(existsSync(join(fixture.cwd, 'inputs')), false);
    await client.sendWorker('owner', target, 'leased-approval', 'approval');
    assert.equal((await client.sendWorker('owner', target, 'removed', 'removed')).queued, true);
    const removal = { sessionId: session.id, commandId: 'removed' };
    await assert.rejects(
      routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_CANCEL, removal),
      /requires its run context/,
    );
    await assert.rejects(
      client.cancelCommandWorker('owner', { ...target, leaseId: randomUUID() }, 'removed'),
      /lease changed/,
    );
    const leased = { ...removal, generation: session.generation, leaseId: launch.leaseId };
    assert.deepEqual(
      await routeNativeWorkerSession(client, 'owner', NATIVE_WORKER_CANCEL_COMMAND, leased),
      {
        receipt: {
          commandId: 'removed',
          generation: session.generation,
          state: 'failed',
          queued: false,
          submitted: false,
          accepted: false,
          outcome: 'cancelled',
        },
      },
    );
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    for (const attachmentId of ['queued-file', 'unsent-file'])
      await client.uploadAttachmentWorker('owner', target, {
        attachmentId,
        filename: 'shot.png',
        mimeType: 'image/png',
        byteLength: image.byteLength,
        chunkIndex: 0,
        chunkCount: 1,
        contentBase64: image.toString('base64'),
      });
    await client.sendWorker('owner', target, 'with-file', 'look', [
      { attachmentId: 'queued-file' },
    ]);
    const history = () =>
      client.readWorker('owner', session.id, launch.leaseId, undefined, 1, session.generation);
    const receipt = async () =>
      (await history()).commands.find((command) => command.commandId === 'with-file');
    assert.equal((await receipt())?.attachmentRefs?.[0]?.filename, 'shot.png');
    const readFile = (attachmentId: string, pin: Record<string, unknown> = {}) =>
      routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_ATTACHMENT_READ, {
        ...{ sessionId: session.id, attachmentId, chunkIndex: 0 },
        ...{ worker: {}, generation: session.generation, leaseId: launch.leaseId, ...pin },
      });
    assert.equal(
      Reflect.get((await readFile('queued-file')) as object, 'contentBase64'),
      image.toString('base64'),
    );
    await assert.rejects(readFile('queued-file', { leaseId: randomUUID() }), /lease changed/);
    await assert.rejects(readFile('queued-file', { worker: undefined }), /pinned run context/);
    await assert.rejects(readFile('unsent-file'), /on no waiting message/);
    await client.cancelCommandWorker('owner', target, 'with-file');
    await assert.rejects(readFile('queued-file'), /on no waiting message/);
    const { attachmentRefs, attachmentCount } = (await receipt())!;
    assert.deepEqual([attachmentRefs, attachmentCount], [undefined, undefined]);
    await until(async () => (await client.read('owner', session.id)).pendingRequests.length === 1);
    assert.deepEqual(await routeNativeSession(client, 'owner', NATIVE_SESSION_LIST_WAITS, {}), []);
    const pending = (await client.read('owner', session.id)).pendingRequests[0]!.request!.id;
    await assert.rejects(
      client.respond('owner', session.id, pending, { decision: 'approve' }),
      /requires its run context/,
    );
    await assert.rejects(
      client.respondWorker('owner', { ...target, generation: randomUUID() }, pending, {
        decision: 'approve',
      }),
      /generation.*changed/,
    );
    assert.equal((await client.read('owner', session.id)).pendingRequests.length, 1);
    await client.respondWorker('owner', target, pending, { decision: 'deny' });
    await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
    assert.equal(readFileSync(join(fixture.cwd, 'inputs'), 'utf8'), 'approval\n');
    const stateDirectory = client.prepareWorkerState('owner', session.id);
    mkdirSync(join(stateDirectory, 'codex-home'));
    writeFileSync(join(stateDirectory, 'codex-home', 'config.toml'), '');
    const source = {
      ...target,
      workerOwner: 'owner',
      runner: session.runner,
      runnerSessionId: session.nativeSessionId,
      stateDirectory,
    };
    const open = (principalId = 'operator', principalGeneration = 0) =>
      client.continueWorker({
        method: 'continueWorker',
        owner: 'operator',
        requester: { principalId, principalGeneration },
        source,
      });
    await assert.rejects(open(), /closed worker/);
    assert.equal((await client.closeWorker('owner', target)).processStopped, true);
    const journal = join(fixture.root, 'sessions', session.id + '.journal');
    const original = readFileSync(journal);
    const chat = await open();
    assert.equal(chat.reused, false);
    assert.notEqual(chat.id, session.id);
    assert.equal(chat.nativeSessionId, session.nativeSessionId);
    assert.equal(chat.ownerPrincipalId, 'operator');
    assert.equal(chat.workerManaged, undefined);
    assert.equal(chat.workerLeaseId, undefined);
    assert.equal(chat.approvalMode, 'ask');
    await assert.rejects(open(), /input owner/);
    await client.close('operator', chat.id);
    const reopened = await open('operator-2', 1);
    assert.equal(reopened.reused, true);
    assert.equal(reopened.requestedByPrincipalId, 'operator');
    assert.equal(reopened.requestedByPrincipalGeneration, 0);
    assert.equal(reopened.id, chat.id);
    assert.notEqual(reopened.generation, chat.generation);
    await t.test('repeat continuation keeps the same idle chat across host drain', async () => {
      const file = join(fixture.root, 'host.json');
      const before = readJson<HostIdentity>(file);
      writeFileSync(file, JSON.stringify({ ...before, runtimeVersion: '0.0.0' }));
      assert.equal((await refreshAndRehydrateStaleHost(client)).rehydrated, 1);
      const { session: restored, events } = await client.read('operator', reopened.id);
      assert.notEqual(restored.hostPid, reopened.hostPid);
      assert.equal(restored.id, reopened.id);
      assert.equal(restored.requestedByPrincipalId, 'operator');
      assert.equal(restored.requestedByPrincipalGeneration, 0);
      assert.ok(
        events.some(
          (event) => event.generation === chat.generation && event.type === 'session.closed',
        ),
      );
      assert.equal(restored.nativeSessionId, session.nativeSessionId);
      assert.equal(restored.nativeSessionHasInput, true);
      assert.equal(restored.state, 'idle');
    });
    await client.close('operator', chat.id);
    const resume = {
      runner: session.runner,
      cwd: fixture.cwd,
      resumeSessionId: session.nativeSessionId,
    };
    const resumed = await client.create('operator', resume);
    assert.equal(resumed.id, chat.id);
    await client.close('operator', resumed.id);
    await t.test('closed chat prevents worker recovery and handoff', async () => {
      const recovery = { ...target, ...resume, commandId: randomUUID() };
      await assert.rejects(client.resumeWorker('owner', recovery, launch), /continued in Chat/);
      await assert.rejects(
        client.transferWorker('owner', target, { ...launch, leaseId: randomUUID() }),
        /continued in Chat/,
      );
    });
    assert.deepEqual(readFileSync(journal), original);
  } finally {
    await stopNativeStack(fixture);
    rmSync(socketDirectory(fixture.root), { recursive: true, force: true });
  }
});
