// Opt-in: the real `farmslot eval coverage` process against a real gateway socket on a disposable farm.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';

import '../runtime/mock-pty.test-support.js';

import type { CliEnvelope } from '../../../../packages/cli/src/envelope.js';

import { COVERAGE_PROJECT, createCoverageFarm } from './native-coverage.test-support.js';

const cli = path.resolve(import.meta.dirname, '../../../../packages/cli/src/entry.ts');

test('the CLI gates a split on real host answers', async (t) => {
  const farm = createCoverageFarm();
  t.after(farm.dispose);
  const { createGatewayAuthRuntime } = await import('../security/auth.js');
  const { createWebSocketServer, disposeServerResourceObservations } = await import('../server.js');
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
  const principal = auth.writer.createPrincipal({ type: 'service', displayName: 'coverage' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const credential = auth.writer.issueCredential(principal.id, 'Disposable coverage proof');
  const server = createServer();
  const wss = createWebSocketServer(server, auth);
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    disposeServerResourceObservations();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');

  const url = `ws://127.0.0.1:${address.port}`;
  // The CLI only sends a credential it holds in a stored profile for the same URL.
  const cliHome = path.join(farm.root, 'cli-home');
  mkdirSync(cliHome, { mode: 0o700 });
  writeFileSync(
    path.join(cliHome, 'gateways.json'),
    JSON.stringify({
      gateways: { canary: { url, authMode: 'token', secret: credential.secret } },
    }),
    { mode: 0o600 },
  );

  const { nativeV1, jsOnV1, jsOnV2 } = farm.commits;
  farm.addBuild('alpha', '101', nativeV1);
  const split = path.join(farm.root, 'holdout.json');
  writeFileSync(
    split,
    JSON.stringify([
      { id: 'holdout-1', baseSha: jsOnV1 },
      { id: 'holdout-2', baseSha: jsOnV2 },
    ]),
  );
  const check = () =>
    new Promise<{ code: number | null; envelope: CliEnvelope }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', cli, '--json', '--timeout', '50', '--url', url].concat([
          'eval',
          'coverage',
          '--project',
          COVERAGE_PROJECT,
          '--cases',
          split,
        ]),
        {
          env: { ...process.env, FARMSLOT_HOME: cliHome },
          stdio: ['ignore', 'pipe', 'inherit'],
          timeout: 40_000,
        },
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        try {
          resolve({ code, envelope: JSON.parse(stdout) });
        } catch (cause) {
          reject(new Error(`farmslot printed no envelope: ${stdout}`, { cause }));
        }
      });
    });

  const refused = await check();
  assert.equal(refused.code, 1);
  assert.equal(refused.envelope.error?.code, 'NATIVE_BUILD_MISSING');
  assert.match(refused.envelope.error?.message ?? '', /^1 of 2 cases/u);

  farm.addBuild('beta', '202', jsOnV2);
  const passed = await check();
  assert.equal(passed.code, 0);
  assert.equal(passed.envelope.status, 'ok');
});
