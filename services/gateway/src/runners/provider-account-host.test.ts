import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import type { SlotVars } from '@farmslot/slot-config';

import { withSlotCommandExecutor } from '../core/exec-scope.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { resourceRevisions } from '../resources/revisions.js';

import {
  hostIdentityInspectionCommand,
  hostListEligibleLabels,
  hostMarkAccountExhausted,
  hostProbeIdentity,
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

  const executed: string[] = [];
  const listed = await withSlotCommandExecutor(
    async (_vars, cmd) => {
      executed.push(cmd);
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
  assert.ok(
    executed[0]!.includes(`'${devNodeDir}/scripts/provider-account-cli.mjs'`),
    `expected dev node CLI path, got: ${executed[0]}`,
  );
  assert.ok(!executed[0]!.includes('/farmslot-node/scripts/'));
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

test('write operations do not retry on ENOENT returned by the launched CLI', async () => {
  let invocations = 0;
  await assert.rejects(
    () =>
      withSlotCommandExecutor(
        async () => {
          invocations += 1;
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
});
