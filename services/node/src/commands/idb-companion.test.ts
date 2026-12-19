import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { privateSocketPath } from './idb-companion.js';

test('the companion socket lives in a 0700 directory and fits sun_path', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'idb-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const short = await mkdtemp('/tmp/idb-');
  t.after(() => rm(short, { recursive: true, force: true }));
  for (const stateDir of [short, path.join(root, 'x'.repeat(80))]) {
    const { socket, dispose } = await privateSocketPath(stateDir);
    assert.ok(Buffer.byteLength(socket) <= 103, socket);
    assert.equal(socket.startsWith(stateDir), stateDir === short);
    assert.equal((await stat(path.dirname(socket))).mode & 0o777, 0o700);
    await dispose();
  }
});
