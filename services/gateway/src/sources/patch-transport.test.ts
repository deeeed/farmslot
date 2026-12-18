import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { SOURCE_PATCH_MAX_BYTES, type SourceLock, sourcePatchSha256 } from '@farmslot/protocol';
import { NODE_LINK_LIMITS } from '@farmslot/protocol/transport/node-link';

import {
  sealSourceSelections,
  sourceMaterializeParams,
  sourcePatchSnapshots,
} from './patch-snapshots.js';
import { sourceTestLock } from './source.test-support.js';

const HEADER = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n';

/** A valid unified diff of exactly the per-patch byte bound. */
function maxPatch(fill: string): string {
  return `${HEADER}+${fill.repeat(SOURCE_PATCH_MAX_BYTES - HEADER.length - 2)}\n`;
}

/** Deliver one gateway request frame to a client configured exactly like the node link. */
async function deliver(frame: string): Promise<{ received?: string; gatewayCloseCode?: number }> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    let gatewayClose: Promise<number> | undefined;
    server.once('connection', (socket) => {
      gatewayClose = new Promise((resolve) => socket.once('close', resolve));
      socket.send(frame);
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}`, {
      maxPayload: NODE_LINK_LIMITS.frameBytes,
    });
    return await new Promise((resolve, reject) => {
      client.once('message', (data) => {
        resolve({ received: data.toString() });
        client.close();
      });
      // The node refuses an oversized frame; the gateway sees 1009 (message too big).
      client.once(
        'close',
        () => void gatewayClose!.then((code) => resolve({ gatewayCloseCode: code })),
      );
      client.once('error', (error) => {
        // ws reports the oversized frame as an error before closing with 1009.
        if (!/Max payload size exceeded/.test(error.message)) reject(error);
      });
    });
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
}

function patchedLock(patchShas: string[]): SourceLock {
  const base = sourceTestLock();
  return {
    ...base,
    containsLocalPatch: true,
    entries: patchShas.map((patchSha256, index) => ({
      ...base.entries[0],
      sourceId: `source-${index}`,
      patchSha256,
      baseCommit: base.entries[0].commit,
    })),
  };
}

test('two max-size patches are refused before they could overflow the 1 MiB node-link frame', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'patch-transport-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [one, two] = [maxPatch('x'), maxPatch('y')];
  const [oneSha, twoSha] = await Promise.all([sourcePatchSha256(one), sourcePatchSha256(two)]);
  const selection = (sourceId: string, patchContent: string, patchSha256: string) => ({
    sourceId,
    selection: 'local-patch' as const,
    baseCommit: 'a'.repeat(40),
    patchSha256,
    patchContent,
  });

  // Admission: one run cannot select both, so nothing is sealed.
  await assert.rejects(
    sealSourceSelections(root, [selection('one', one, oneSha), selection('two', two, twoSha)]),
    /must total at most 768 KiB/,
  );
  await assert.rejects(sourcePatchSnapshots(root).read(oneSha), { code: 'ENOENT' });

  // One max patch fits a real node-link frame with its lock and request envelope.
  await sealSourceSelections(root, [selection('one', one, oneSha)]);
  const params = await sourceMaterializeParams(root, patchedLock([oneSha]));
  const frame = JSON.stringify({ type: 'req', id: 'r1', method: 'sources.materialize', params });
  const delivered = await deliver(frame);
  assert.equal(JSON.parse(delivered.received!).params.patches[oneSha], one);

  // Both sealed (e.g. by separate runs) still never reach one request: refused before sending.
  await sealSourceSelections(root, [selection('two', two, twoSha)]);
  await assert.rejects(
    sourceMaterializeParams(root, patchedLock([oneSha, twoSha])),
    /exceed one node materialization request/,
  );
  // That refusal is necessary: the same payload sent anyway closes the node link (1009).
  const oversized = JSON.stringify({
    type: 'req',
    id: 'r2',
    method: 'sources.materialize',
    params: { lock: patchedLock([oneSha, twoSha]), patches: { [oneSha]: one, [twoSha]: two } },
  });
  assert.equal((await deliver(oversized)).gatewayCloseCode, 1009);
});
