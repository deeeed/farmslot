import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket, WebSocketServer } from 'ws';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import type { SlotVars } from '@farmslot/slot-config';

import { withSlotCommandExecutor } from '../core/exec-scope.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';
import {
  NodeSupportPendingError,
  pendingDeliveryTimeoutResult,
} from '../node-support/delivery-wait.js';
import { resourceRevisions } from '../resources/revisions.js';

import {
  hostIdentityInspectionCommand,
  hostListEligibleLabels,
  hostMarkAccountExhausted,
  hostProbeIdentity,
  hostSelectProviderAccount,
} from './provider-account-host.js';

const remoteVars: SlotVars = {
  slotId: 'dev-slot-1',
  machine: 'dev-remote-node',
  host: 'dev-remote-node.invalid',
  platform: 'cli',
  sshUser: 'test',
  osType: 'darwin',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  repo: '/repo',
  session: 'dev-slot-1',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: 'dev-remote-node.invalid',
  remoteRepo: '/repo',
  projectName: 'test',
  machineEnv: {},
  resourceVars: {},
};

test('cooling probe uses connected legacy dev node install dir instead of ~/farmslot-node', async (t) => {
  const devNodeDir = '/Users/deeeed/farmslot-node-dev';
  const report = resolveFarmPaths({
    role: 'node',
    home: '/Users/deeeed/.farmslot-dev',
    checkoutRoot: devNodeDir,
    env: {},
    instanceConfig: null,
  });
  const socket: unknown = Reflect.construct(WebSocket, [null, undefined, {}]);
  assert.ok(socket instanceof WebSocket);
  t.after(() => {
    unregisterByWs(socket);
    resourceRevisions.dispose();
  });
  registerNode(
    remoteVars.machine,
    1,
    socket,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { node: {}, farmPaths: report },
  );

  const executed: Array<{ cmd: string; selectNodeSupport?: boolean }> = [];
  const listed = await withSlotCommandExecutor(
    async (_vars, cmd, opts) => {
      executed.push({ cmd, selectNodeSupport: opts.selectNodeSupport });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          eligible: ['work'],
          all: ['work', 'personal'],
          earliestExpiry: null,
        }),
        stderr: '',
      };
    },
    () => hostListEligibleLabels({ vars: remoteVars, provider: 'codex' }),
  );

  assert.deepEqual(listed, {
    eligible: ['work'],
    all: ['work', 'personal'],
    earliestExpiry: null,
  });
  assert.equal(executed.length, 1);
  assert.equal(executed[0]!.selectNodeSupport, false);
  assert.ok(
    executed[0]!.cmd.includes(`'${devNodeDir}/scripts/provider-account-cli.mjs'`),
    `expected dev node CLI path, got: ${executed[0]!.cmd}`,
  );
  assert.ok(!executed[0]!.cmd.includes('/farmslot-node/scripts/'));
});

test('cooling probe resolves ~/farmslot-node-dev when dev gateway sets FARMSLOT_STATE_DIR', async (t) => {
  const prior = process.env;
  process.env = { ...prior, FARMSLOT_STATE_DIR: '~/.farmslot-dev' };
  delete process.env.FARMSLOT_HOME;
  delete process.env.FARMSLOT_NODE_DIR;
  t.after(() => {
    process.env = prior;
  });

  const executed: string[] = [];
  await withSlotCommandExecutor(
    async (_vars, cmd) => {
      executed.push(cmd);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, eligible: [], all: [], earliestExpiry: null }),
        stderr: '',
      };
    },
    () => hostListEligibleLabels({ vars: remoteVars, provider: 'codex' }),
  );

  assert.equal(executed.length, 1);
  assert.ok(
    executed[0]!.includes('farmslot-node-dev/scripts/provider-account-cli.mjs'),
    `expected dev suffix CLI path, got: ${executed[0]}`,
  );
});

test('local provider-account-cli falls back to active gateway checkout when FARMSLOT_ROOT lacks it', async (t) => {
  const emptyRoot = mkdtempSync(path.join(tmpdir(), 'empty-farmslot-root-'));
  const prior = process.env;
  process.env = { ...prior, FARMSLOT_ROOT: emptyRoot };
  delete process.env.FARMSLOT_HOME;
  t.after(() => {
    process.env = prior;
    rmSync(emptyRoot, { recursive: true, force: true });
  });

  const localVars: SlotVars = {
    ...remoteVars,
    machine: hostname(),
    host: 'localhost',
  };
  const expectedCli = fileURLToPath(
    new URL('../../../../scripts/provider-account-cli.mjs', import.meta.url),
  );
  const executed: string[] = [];
  const probed = await withSlotCommandExecutor(
    async (_vars, cmd) => {
      executed.push(cmd);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          loggedIn: true,
          email: 'dev@example.com',
          planType: 'plus',
          authMode: 'oauth',
          displayName: null,
        }),
        stderr: '',
      };
    },
    () => hostProbeIdentity({ vars: localVars, provider: 'codex' }),
  );

  assert.equal(probed.loggedIn, true);
  assert.equal(probed.email, 'dev@example.com');
  assert.equal(executed.length, 1);
  assert.ok(
    executed[0]!.includes(`'${expectedCli}'`),
    `expected fallback to active gateway checkout CLI (${expectedCli}), got: ${executed[0]}`,
  );
});

test('local inspection command falls back to active gateway checkout when layout-2 node dir lacks helper', (t) => {
  const layoutHome = mkdtempSync(path.join(tmpdir(), 'layout2-local-inspect-'));
  const prior = process.env;
  process.env = { ...prior, FARMSLOT_HOME: layoutHome };
  delete process.env.FARMSLOT_ROOT;
  t.after(() => {
    process.env = prior;
    rmSync(layoutHome, { recursive: true, force: true });
  });
  const configDir = path.join(layoutHome, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, 'instance.json'), '{"layout":2}');

  const localVars: SlotVars = {
    ...remoteVars,
    machine: hostname(),
    host: 'localhost',
  };
  const expectedCli = fileURLToPath(
    new URL('../../../../scripts/provider-account-cli.mjs', import.meta.url),
  );
  const cmd = hostIdentityInspectionCommand(localVars, 'codex');
  assert.ok(
    cmd.includes(`'${expectedCli}'`),
    `expected local inspection command to resolve active checkout CLI (${expectedCli}), got: ${cmd}`,
  );
});

test('write operations do not retry on ENOENT returned by the launched CLI and keep selectNodeSupport disabled', async () => {
  let invocations = 0;
  let observedSelect: boolean | undefined;
  await assert.rejects(
    () =>
      withSlotCommandExecutor(
        async (_vars, _cmd, opts) => {
          invocations += 1;
          observedSelect = opts.selectNodeSupport;
          return {
            exitCode: 1,
            stdout: JSON.stringify({ ok: false, error: 'ENOENT: auth file missing' }),
            stderr: '',
          };
        },
        () =>
          hostMarkAccountExhausted({
            vars: remoteVars,
            label: 'work',
            provider: 'codex',
          }),
      ),
    /ENOENT: auth file missing/,
  );
  assert.equal(invocations, 1);
  assert.equal(observedSelect, false);
});

test('a support bundle still being delivered is reported as pending, not as bad CLI output', async () => {
  const pending = new NodeSupportPendingError(
    'node support bundle 7da76488 for dev-slot-1 still being delivered after 15000ms (activating; 0 of 10619672 bytes left to send, 1223 files)',
  );
  await assert.rejects(
    withSlotCommandExecutor(
      async () => pendingDeliveryTimeoutResult(124, pending),
      () =>
        hostSelectProviderAccount({
          vars: remoteVars,
          slotId: remoteVars.slotId,
          provider: 'claude',
        }),
    ),
    (error) => error === pending,
  );
});

test('unreported connected node probe prefers configured candidate and exposes discovered root for bundle remapping', async (t) => {
  const prior = process.env;
  process.env = { ...prior, FARMSLOT_STATE_DIR: '~/.farmslot-dev' };
  delete process.env.FARMSLOT_HOME;
  delete process.env.FARMSLOT_NODE_DIR;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    process.env = prior;
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');

  let probeReply = 'configured';
  let observedConfiguredArg = '';
  const serverConnection = once(server, 'connection');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const [[peer]] = await Promise.all([serverConnection, once(socket, 'open')]);
  peer.on('message', (raw: Buffer) => {
    const frame = JSON.parse(raw.toString('utf8')) as {
      id: string;
      params?: { argv?: string[] };
    };
    observedConfiguredArg = frame.params?.argv?.[3] ?? '';
    handleNodeResponse(
      frame.id,
      true,
      { exitCode: 0, stdout: probeReply, stderr: '' },
      undefined,
      undefined,
      socket,
    );
  });
  t.after(() => {
    unregisterByWs(socket);
    resourceRevisions.dispose();
  });
  registerNode(remoteVars.machine, 1, socket);

  // 1. Configured candidate exists: keep configured dev path, no extraFarmRoots override.
  const firstRun: Array<{
    cmd: string;
    extraFarmRoots?: readonly string[];
    selectNodeSupport?: boolean;
  }> = [];
  await withSlotCommandExecutor(
    async (_vars, cmd, opts) => {
      firstRun.push({
        cmd,
        extraFarmRoots: opts.extraFarmRoots,
        selectNodeSupport: opts.selectNodeSupport,
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, eligible: [], all: [], earliestExpiry: null }),
        stderr: '',
      };
    },
    () => hostListEligibleLabels({ vars: remoteVars, provider: 'codex' }),
  );
  assert.equal(observedConfiguredArg, '~/farmslot-node-dev/scripts/provider-account-cli.mjs');
  assert.equal(firstRun.length, 1);
  assert.equal(firstRun[0]!.selectNodeSupport, false);
  assert.equal(firstRun[0]!.extraFarmRoots, undefined);
  assert.ok(firstRun[0]!.cmd.includes('farmslot-node-dev/scripts/provider-account-cli.mjs'));

  // 2. Configured candidate missing: fall back to node daemon cwd and pass extraFarmRoots.
  probeReply = JSON.stringify({
    cli: '/opt/fallback-node/scripts/provider-account-cli.mjs',
    root: '/opt/fallback-node',
  });
  const secondRun: Array<{
    cmd: string;
    extraFarmRoots?: readonly string[];
    selectNodeSupport?: boolean;
  }> = [];
  await withSlotCommandExecutor(
    async (_vars, cmd, opts) => {
      secondRun.push({
        cmd,
        extraFarmRoots: opts.extraFarmRoots,
        selectNodeSupport: opts.selectNodeSupport,
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, eligible: [], all: [], earliestExpiry: null }),
        stderr: '',
      };
    },
    () => hostListEligibleLabels({ vars: remoteVars, provider: 'codex' }),
  );
  assert.equal(secondRun.length, 1);
  assert.equal(secondRun[0]!.selectNodeSupport, false);
  assert.deepEqual(secondRun[0]!.extraFarmRoots, ['/opt/fallback-node']);
  assert.ok(secondRun[0]!.cmd.includes("'/opt/fallback-node/scripts/provider-account-cli.mjs'"));
});
