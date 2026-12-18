import assert from 'node:assert/strict';
import test from 'node:test';

import { helperSpawnEnv } from './screen-helper-process.js';

test('v2 helper gets a node-owned broker socket so a pre-v2 shared broker cannot pin it to v1', () => {
  const base = { PATH: '/usr/bin' };
  assert.equal(
    helperSpawnEnv(2, base, 501).CAPTURE_HELPER_SOCKET,
    '/tmp/capture-helper-501-node-v2.sock',
  );
  assert.equal(helperSpawnEnv(1, base, 501), base, 'v1 fallback keeps the shared default');
  const pinned = { ...base, CAPTURE_HELPER_SOCKET: '/tmp/x.sock' };
  assert.equal(helperSpawnEnv(2, pinned, 501), pinned, 'explicit socket wins');
});
