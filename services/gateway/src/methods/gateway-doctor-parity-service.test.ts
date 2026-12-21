// End to end on the gateway's own host: the real parity section and probe, and a loopback node running
// the production exec handler. The gateway and that node service point CAPTURE_HELPER_PATH at
// different helpers; the doctor must report the one the node service runs.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
const { handleNodeResponse } = await import('../fleet/node-rpc.js');
const { nodeParitySection } = await import('./gateway-doctor-parity.js');

test('the doctor reports the helper the node service on the gateway host runs', async (t) => {
  const install = path.join(root, 'install');
  await nodeInstall(install);
  await helper(path.join(root, 'service/capture-helper'), '0.4.7');
  await helper(path.join(root, 'gateway/capture-helper'), '9.9.9');
  // A login profile on the node host that points elsewhere: the service's own variables win.
  await helper(path.join(root, 'login/capture-helper'), '8.8.8');
  const profile = `export CAPTURE_HELPER_PATH=${path.join(root, 'login/capture-helper')}\n`;
  for (const file of ['.zprofile', '.profile']) await put(path.join(root, 'home', file), profile);
  // `localhost` makes this machine the gateway's own host: its slot commands run in this process.
  const slots = [{ id: 'parity-probe-1', repo: root, session: 'parity-probe-1' }];
  const pool = { machine, host: 'localhost', ssh_user: 'fixture', platform: 'cli', slots };
  await writeFile(path.join(privatePool, `${machine}.json`), JSON.stringify(pool));

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const farmPaths = currentFarmPaths('node', { FARMSLOT_HOME: path.join(root, 'home') }, install);
  const registered = new Promise<void>((resolve) => {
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
  const node = fork(
    new URL('../host-services/workspace-metadata-node.test-support.ts', import.meta.url),
    [`ws://127.0.0.1:${address.port}`, machine],
    {
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        CAPTURE_HELPER_PATH: path.join(root, 'service/capture-helper'),
      },
    },
  );
  t.after(() => node.kill());
  await registered;

  const check = (await nodeParitySection()).checks.find(({ id }) => id === 'capture-helper');
  assert.equal(check?.detail, '0.4.7 on 1 node(s)');
});
