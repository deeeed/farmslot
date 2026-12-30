import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { getHttpCredential } from './auth.js';
import { applyGatewayCors } from './origin.js';

const COOKIE = 'farmslot_gateway_credential=browser-token';

/** Sends one request the way a browser page would and reports what the gateway made of it. */
async function send(port: number, headers: Record<string, string>) {
  return new Promise<{ status: number; credentialed: boolean; token: string }>(
    (resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, headers }, (res) => {
        let token = '';
        res.on('data', (chunk) => (token += chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            credentialed: res.headers['access-control-allow-credentials'] === 'true',
            token,
          }),
        );
      });
      req.on('error', reject);
      req.end();
    },
  );
}

test('only trusted pages may use the browser cookie', async (t) => {
  const names = ['FARMSLOT_DEV_UI_ORIGINS', 'VITE_PORT', 'FARMSLOT_GATEWAY_ALLOWED_ORIGINS'];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  const server = createServer((req, res) => {
    res.statusCode = applyGatewayCors(req, res) ? 200 : 403;
    res.end(res.statusCode === 200 ? (getHttpCredential(req)?.value ?? 'none') : 'refused');
  });
  t.after(() => {
    server.close();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const trusted = { status: 200, credentialed: true, token: 'browser-token' };
  const tokenOnly = { status: 200, credentialed: false, token: 'none' };

  const localPage = { cookie: COOKIE, origin: 'http://localhost:3000' };
  assert.deepEqual(await send(port, localPage), tokenOnly);
  // The desktop app serves its page from a random loopback port and sends its own token.
  assert.deepEqual(await send(port, { ...localPage, authorization: 'Bearer held-by-page' }), {
    ...tokenOnly,
    token: 'held-by-page',
  });
  assert.deepEqual(
    await send(port, { cookie: COOKIE, origin: `http://127.0.0.1:${port}` }),
    trusted,
  );
  assert.deepEqual(await send(port, { cookie: COOKIE, origin: 'https://farmslot.io' }), trusted);
  assert.equal((await send(port, { cookie: COOKIE, origin: 'https://evil.example' })).status, 403);

  // An <img> or no-cors fetch from another localhost page has no Origin header.
  const subresource = {
    cookie: COOKIE,
    'sec-fetch-site': 'same-site',
    'sec-fetch-mode': 'no-cors',
  };
  assert.equal((await send(port, subresource)).token, 'none');
  assert.equal(
    (await send(port, { ...subresource, 'sec-fetch-site': 'same-origin' })).token,
    'browser-token',
  );
  assert.equal(
    (await send(port, { ...subresource, 'sec-fetch-mode': 'navigate' })).token,
    'browser-token',
  );
  assert.equal((await send(port, { cookie: COOKIE })).token, 'browser-token');

  process.env.VITE_PORT = '3000';
  assert.deepEqual(await send(port, localPage), tokenOnly);
  process.env.FARMSLOT_DEV_UI_ORIGINS = '1';
  assert.deepEqual(await send(port, localPage), trusted);
  assert.deepEqual(
    await send(port, { cookie: COOKIE, origin: 'http://localhost:3001' }),
    tokenOnly,
  );
  delete process.env.FARMSLOT_DEV_UI_ORIGINS;
  process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS = 'http://localhost:3000';
  assert.deepEqual(await send(port, localPage), trusted);
});
