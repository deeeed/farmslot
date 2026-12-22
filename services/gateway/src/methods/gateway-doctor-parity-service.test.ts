// End to end on the gateway's own host: the real parity section and probe, and a loopback node running
// the production exec handler. The gateway and that node service point CAPTURE_HELPER_PATH at
// different helpers; the doctor must report the one the node service runs, and keep reading the
// other facts where slot commands run (here, the gateway's environment).
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { WebSocketServer } from 'ws';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { isRecord } from '@farmslot/protocol/recipe';

import { privatePool } from '../core/private-pool.test-support.js';

import { helper, nodeInstall, put } from './gateway-doctor-parity.test-support.js';

const machine = 'parity-gateway-host';
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'node-parity-service-')));
after(() => rm(root, { recursive: true, force: true }));
// The gateway's own environment: local commands use the copy taken when its modules load.
process.env.CAPTURE_HELPER_PATH = path.join(root, 'gateway/capture-helper');
process.env.HOME = path.join(root, 'gateway-home');
await mkdir(process.env.HOME);
process.env.LITELLM_API_KEY = 'gateway-only-key';
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
const { noteNativeHostState, registerNode, unregisterByWs } =
  await import('../fleet/machine-registry.js');
const { handleNodeResponse } = await import('../fleet/node-rpc.js');
const { nodeParitySection } = await import('./gateway-doctor-parity.js');

test('the doctor reports the helper the node service on the gateway host runs', async (t) => {
  const install = path.join(root, 'install');
  await nodeInstall(install);
  await helper(path.join(root, 'service/capture-helper'), '0.4.7');
  // The gateway's helper records any run: only the node service's may execute.
  const ran = path.join(root, 'gateway-helper-ran');
  const gatewayHelper = `#!/bin/sh\ntouch ${ran}\necho '{"version" : "9.9.9"}'\n`;
  await put(path.join(root, 'gateway/capture-helper'), gatewayHelper);
  // A login profile on the node host that points elsewhere: the service's own variables win.
  await helper(path.join(root, 'login/capture-helper'), '8.8.8');
  const profile = `export CAPTURE_HELPER_PATH=${path.join(root, 'login/capture-helper')}\n`;
  for (const file of ['.zprofile', '.profile']) await put(path.join(root, 'home', file), profile);
  // `localhost` makes this machine the gateway's own host: its slot commands run in this process.
  const slot = { repo: root, enabled: true };
  const slots = [
    { ...slot, id: 'parity-probe-1', session: 'parity-probe-1' },
    { ...slot, id: 'parity-probe-3', session: 'parity-probe-3', project: 'plain-app' },
    { ...slot, id: 'parity-probe-4', session: 'parity-probe-4', project: 'gone', mode: 'disabled' },
    { ...slot, id: 'parity-probe-2', session: 'parity-probe-2', project: 'acme-app' },
  ];
  // Only one slot's project declares a recipe provider; the pool points it at a checkout.
  const checkout = path.join(root, 'checkouts/harness');
  const provider = {
    module: '@acme/harness/provider',
    package: '@acme/harness',
    root: { env: 'ACME_PACKAGE_ROOT' },
  };
  for (const [file, content] of [
    [path.join(root, 'projects/plain-app/project.json'), { name: 'plain-app' }],
    [path.join(root, 'projects/acme-app/project.json'), { name: 'acme-app', recipe: { provider } }],
    [
      path.join(checkout, 'package.json'),
      { name: '@acme/harness', version: '0.9.0', exports: { './provider': './provider.mjs' } },
    ],
  ] as const)
    await put(file, JSON.stringify(content), 0o644);
  await put(path.join(checkout, 'provider.mjs'), '', 0o644);
  const env = { ACME_PACKAGE_ROOT: checkout };
  const pool = { machine, host: 'localhost', ssh_user: 'fixture', platform: 'cli', env, slots };
  await writeFile(path.join(privatePool, `${machine}.json`), JSON.stringify(pool));

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const farmPaths = currentFarmPaths('node', { FARMSLOT_HOME: path.join(root, 'home') }, install);
  const node = fork(
    new URL('../host-services/workspace-metadata-node.test-support.ts', import.meta.url),
    [`ws://127.0.0.1:${address.port}`, machine],
    {
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        CAPTURE_HELPER_PATH: path.join(root, 'service/capture-helper'),
        LITELLM_API_KEY: '',
      },
    },
  );

  t.after(async () => {
    if (node.exitCode !== null || node.signalCode !== null) return;
    node.kill();
    await once(node, 'exit');
  });
  await new Promise<void>((resolve, reject) => {
    node.once('exit', (code) =>
      reject(new Error(`proof node exited (${code}) before registering`)),
    );
    setTimeout(() => reject(new Error('proof node did not register within 10s')), 10_000).unref();
    server.on('connection', (socket) => {
      t.after(() => unregisterByWs(socket));
      socket.on('message', (raw) => {
        const frame: unknown = JSON.parse(String(raw));
        assert.ok(isRecord(frame));
        if (typeof frame.machine !== 'string') {
          const error = typeof frame.error === 'string' ? frame.error : undefined;
          handleNodeResponse(
            String(frame.id),
            frame.ok === true,
            frame.result,
            error,
            undefined,
            socket,
          );
          return;
        }
        const [none, versions] = [undefined, { node: {}, farmPaths }];
        const pid = Number(frame.pid);
        registerNode(
          machine,
          pid,
          socket,
          none,
          none,
          none,
          none,
          none,
          true,
          none,
          none,
          none,
          none,
          versions,
        );
        resolve();
      });
    });
  });

  // The node reports its detached native host as older than its deploy.
  noteNativeHostState(machine, { nativeHostSkew: true, nativeHostRuntimeVersion: '0.53.0' });
  const { checks } = await nodeParitySection();
  const detail = (id: string) => checks.find((check) => check.id === id)?.detail;
  assert.equal(detail('capture-helper'), '0.4.7 on 1 node(s)');
  assert.equal(
    detail(`native-host-skew:${machine}`),
    `${machine}: native/host.js still runs runtime 0.53.0`,
  );
  const key = createHash('sha256').update('gateway-only-key').digest('hex').slice(0, 8);
  assert.equal(detail('litellm-key'), `${key} on 1 node(s)`);
  const providerRoot = checks.find(({ id }) => id === 'provider-root:ACME_PACKAGE_ROOT');
  assert.equal(providerRoot?.ok, false);
  assert.match(providerRoot!.detail, /is a source checkout \(@acme\/harness@0\.9\.0\)/);
  // A slot whose project has no pack fails its own check and hides nothing else about the node.
  pool.slots.push({ ...slot, id: 'parity-probe-5', session: 'parity-probe-5', project: 'gone' });
  await writeFile(path.join(privatePool, `${machine}.json`), JSON.stringify(pool));
  const { checks: partial } = await nodeParitySection();
  assert.match(
    partial.find(({ id }) => id === `provider-probe:${machine}`)?.detail ?? '',
    /Project config not found/,
  );
  assert.equal(partial.find(({ id }) => id === 'capture-helper')?.detail, '0.4.7 on 1 node(s)');
  assert.deepEqual(
    partial.find(({ id }) => id === providerRoot!.id),
    providerRoot,
  );
  assert.equal(existsSync(ran), false, 'the gateway environment never runs a capture-helper');
});
