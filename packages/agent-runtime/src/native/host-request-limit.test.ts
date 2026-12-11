import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack } from './durability.test-support.js';
import type { HostIdentity } from './ipc.js';
import { requestHost } from './ipc-transport.js';
import { readJson } from './storage.js';

/** The host reads at most 1 MiB per request, counted in bytes on the wire. */
const REQUEST_LIMIT = 1024 * 1024;

test(
  'the host answers a request of exactly its byte limit and drops one byte more',
  { timeout: 5000 },
  async () => {
    const fixture = setup();
    try {
      await new NativeSessionClient(fixture.root).warm();
      const host = readJson<HostIdentity>(join(fixture.root, 'host.json'));
      // A two-byte character in the owner makes the byte count differ from the string length.
      const sized = (bytes: number) => {
        const base = Buffer.byteLength(
          `${JSON.stringify({ token: host.token, request: { method: 'list', owner: 'é' } })}\n`,
        );
        return { method: 'list' as const, owner: `é${'x'.repeat(bytes - base)}` };
      };
      assert.deepEqual(await requestHost(host, sized(REQUEST_LIMIT)), []);
      await assert.rejects(requestHost(host, sized(REQUEST_LIMIT + 1)), (error: Error) => {
        assert.equal(Reflect.get(error, 'code'), 'NATIVE_HOST_REPLY_UNKNOWN');
        return true;
      });
    } finally {
      await stopNativeStack(fixture);
    }
  },
);
