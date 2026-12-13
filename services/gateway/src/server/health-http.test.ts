import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { serveHealth } from './health-http.js';

test('/health names its process and leaves failure detail out', async (t) => {
  const server = createServer((_req, res) =>
    serveHealth(res, {
      state: 'restarting',
      since: '2026-12-13T00:00:00.000Z',
      restarts: 2,
      failures: {
        'fleet.probeMachine': {
          count: 1,
          message: 'private detail',
          at: '2026-12-13T00:00:00.000Z',
        },
      },
      exec: {},
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const read = async () =>
    (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`)).text();
  const [first, second] = [await read(), await read()];
  const { status, instance, background } = JSON.parse(first);
  assert.equal(status, 'ok');
  assert.match(instance, /^[0-9a-f-]{36}$/u);
  assert.equal(JSON.parse(second).instance, instance);
  assert.deepEqual(background, {
    state: 'restarting',
    since: '2026-12-13T00:00:00.000Z',
    restarts: 2,
  });
  assert.doesNotMatch(first, /private detail/u);
});
