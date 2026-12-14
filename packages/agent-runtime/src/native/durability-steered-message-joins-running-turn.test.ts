// @farmslot:serial. Drives live native process trees through queued turns.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { NATIVE_ATTACHMENT_MAX_COUNT } from '@farmslot/protocol';

import { setup, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

test('a steered message joins the running turn, ends with it, and never holds up the queue', async (t) => {
  const fixture = setup({ manualTurns: true });
  const manager = new NativeSessionManager(fixture.root);
  const receipt = (commandId: string) =>
    manager.read('owner', session.id).commands.find((command) => command.commandId === commandId);
  const session = await manager.create('owner', { runner: 'codex', cwd: fixture.cwd });
  try {
    assert.equal(session.capabilities.steer, true);
    // No turn runs: steering is an ordinary send, which starts one.
    assert.equal((await manager.steer('owner', session.id, 'first', 'first')).steered, undefined);
    await until(() => manager.read('owner', session.id).session.state === 'running');
    const peers = ['one', 'two', 'three', 'four', 'five'];
    for (const peer of peers) await manager.send('owner', session.id, peer, peer);
    assert.deepEqual(await manager.steer('owner', session.id, 'more', 'more'), {
      commandId: 'more',
      submitted: true,
      accepted: true,
      state: 'accepted',
      steered: true,
    });
    const merged = receipt('one')?.mergedIntoCommandId;
    assert.ok(merged && peers.every((id) => receipt(id)?.mergedIntoCommandId === merged));
    const steers = () => readFileSync(join(fixture.cwd, 'steers'), 'utf8');
    assert.equal(steers(), peers.join('\n\n---\n\n') + '\nmore\n');
    // Durable before the runner got it: the submission precedes the runner's acceptance.
    const events = manager.read('owner', session.id).events;
    const at = (type: string) =>
      events.findIndex((event) => event.type === type && event.commandId === 'more');
    assert.ok(at('command.submitted') >= 0 && at('command.submitted') < at('command.accepted'));
    for (const reason of ['overflow', 'refusal']) {
      await t.test(
        `direct steer queues behind preserved messages on ${reason}`,
        async (subtest) => {
          subtest.after(() => {
            for (const c of manager.read('owner', session.id).commands)
              if (c.queued) manager.cancelCommand('owner', session.id, c.commandId);
          });
          const ids = reason === 'overflow' ? ['batch', 'extra'] : ['refused'];
          if (reason === 'overflow') {
            const contentBase64 =
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
            const refs = Array.from({ length: NATIVE_ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({
              attachmentId: `image-${i}`,
            }));
            for (const ref of refs)
              await manager.uploadAttachment('owner', session.id, {
                ...ref,
                filename: 'pixel.png',
                mimeType: 'image/png',
                byteLength: Buffer.from(contentBase64, 'base64').length,
                chunkIndex: 0,
                chunkCount: 1,
                contentBase64,
              });
            await manager.send('owner', session.id, 'batch', 'batch', refs.slice(0, -1));
            await manager.send('owner', session.id, 'extra', 'extra', refs.slice(-1));
          } else await manager.send('owner', session.id, 'refused', 'refuse');
          const result = await manager.steer('owner', session.id, reason, 'incoming');
          assert.equal(result.queued, true);
          const queued = manager.read('owner', session.id).commands.filter((c) => c.queued);
          assert.deepEqual(
            queued.map((c) => c.commandId),
            [...ids, reason],
          );
          assert.equal(queued.at(-1)?.text, 'incoming');
        },
      );
    }
    assert.equal((await manager.send('owner', session.id, 'next', 'next')).queued, true);
    await fixture.completeTurn();
    const inputs = join(fixture.cwd, 'inputs');
    await until(() => existsSync(inputs) && readFileSync(inputs, 'utf8').includes('next'));
    assert.deepEqual(
      ['first', 'more'].map((id) => [receipt(id)?.state, receipt(id)?.steered]),
      [
        ['completed', undefined],
        ['completed', true],
      ],
    );
    assert.equal(readFileSync(inputs, 'utf8'), 'first\nnext\n');
    // A runner refusal fails the message, and it is never resent.
    await until(() => manager.read('owner', session.id).session.state === 'running');
    assert.equal((await manager.steer('owner', session.id, 'refuse', 'refuse')).state, 'failed');
    assert.equal(
      (await manager.steer('owner', session.id, 'refuse', 'refuse')).state,
      'failed',
      'a retry returns the receipt',
    );
    await fixture.completeTurn();
    await until(() => manager.read('owner', session.id).session.state === 'idle');
    assert.equal(steers(), peers.join('\n\n---\n\n') + '\nmore\nrefuse\nrefuse\n');
    assert.equal(readFileSync(inputs, 'utf8'), 'first\nnext\n');
  } finally {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
  }
});
