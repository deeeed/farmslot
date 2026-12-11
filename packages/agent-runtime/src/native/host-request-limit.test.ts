import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from './client.js';
import { nativeStack, setup, stopNativeStack } from './durability.test-support.js';
import type { HostIdentity } from './ipc.js';
import { requestHost } from './ipc-transport.js';
import { readJson } from './storage.js';

/** The host reads at most 1 MiB per request, counted in bytes on the wire. */
const REQUEST_LIMIT = 1024 * 1024;
/** Startup and both requests end by then. */
const WORK_BUDGET_MS = 3500;
/** Startup, requests and confirmed teardown together finish inside the 5 s test timeout. */
const TEST_BUDGET_MS = 4800;
const START_LIMITS = { timeoutMs: 3000, noProgressMs: 3000, progressMs: 3000 };

/** Rejects once the shared deadline passes, so a stalled step falls through to teardown. */
function by<T>(deadline: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('host request test exceeded its budget')),
      deadline - Date.now(),
    );
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

test(
  'the host answers a request of exactly its byte limit and drops one byte more',
  { timeout: 5000 },
  async () => {
    const fixture = setup();
    const started = Date.now();
    try {
      const deadline = started + WORK_BUDGET_MS;
      const client = new NativeSessionClient(
        fixture.root,
        'local',
        undefined,
        undefined,
        START_LIMITS,
      );
      await by(deadline, client.warm());
      const host = readJson<HostIdentity>(join(fixture.root, 'host.json'));
      // A two-byte character in the owner makes the byte count differ from the string length.
      const sized = (bytes: number) => {
        const base = Buffer.byteLength(
          `${JSON.stringify({ token: host.token, request: { method: 'list', owner: 'é' } })}\n`,
        );
        return { method: 'list' as const, owner: `é${'x'.repeat(bytes - base)}` };
      };
      assert.deepEqual(await by(deadline, requestHost(host, sized(REQUEST_LIMIT))), []);
      await assert.rejects(
        by(deadline, requestHost(host, sized(REQUEST_LIMIT + 1))),
        (error: Error) => {
          assert.equal(Reflect.get(error, 'code'), 'NATIVE_HOST_REPLY_UNKNOWN');
          return true;
        },
      );
    } finally {
      await stopNativeStack(fixture, started + TEST_BUDGET_MS);
    }
  },
);

test('teardown kills a live stack even when its deadline has already passed', async () => {
  const fixture = setup();
  // A detached process carrying the fixture home in its argv, as the supervisor does.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', fixture.root], {
    detached: true,
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    assert.deepEqual(nativeStack(fixture.root), [child.pid]);
    await stopNativeStack(fixture, Date.now() - 1);
    await exited;
  } finally {
    child.kill('SIGKILL');
  }
});
