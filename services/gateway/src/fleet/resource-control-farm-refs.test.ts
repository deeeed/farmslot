import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { WebSocket } from 'ws';

// A resource whose health hook calls a farm script, on a remote slot, while
// that script's bundle is still on its way to the node (ledger F15). Shutdown
// first asks health whether the resource runs; a pending delivery must not
// read as "not running", or cleanup skips the hook and drops ownership of a
// resource that is still alive.

class NodeSupportPendingError extends Error {}
const sent: string[] = [];
const sentTimeouts: number[] = [];
const transportTimeouts: Array<number | undefined> = [];
let deliveryPending: boolean | 'hook' = true;
let hookLost = false;
let hookRefused = false;
let socketClosed = false;
let deliveryMs = 0;
let now = 0;

// Real exports spread in, so every other importer of these modules still loads.
const realConfig = await import('../core/config.js');
const realRegistry = await import('./machine-registry.js');
const realRpc = await import('./node-rpc.js');
const { NodeRequestNotAcceptedError } = await import('./node-transport-errors.js');
const closedNode = {
  machine: 'mini',
  pid: 1,
  connectedAt: 'now',
  ws: { readyState: WebSocket.CLOSED } as WebSocket,
};
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    resolveSlot: async () => ({
      pool: { project: 'p-farm' },
      slot: { id: 'mini-p-1', project: 'p-farm', resources: { probe: {} } },
    }),
    loadProjectVars: async () => ({
      projectJson: {
        slot_actions: {
          retain: {
            label: 'Retain browser',
            command: 'bash ~/farmslot-node/projects/p-farm/scripts/stop-viewers.sh',
            refresh: ['none'],
          },
        },
        resources: {
          probe: {
            type: 'process',
            hooks: {
              health: 'bash ~/farmslot-node/projects/p-farm/scripts/health.sh',
              shutdown: 'bash ~/farmslot-node/projects/p-farm/scripts/stop.sh',
            },
          },
        },
      },
    }),
    loadSlotVars: async () => ({
      slotId: 'mini-p-1',
      host: 'mini.local',
      machine: 'mini',
      repo: '/r',
      remoteRepo: '/r',
      resourceVars: {},
    }),
  },
});
mock.module('./machine-registry.js', {
  namedExports: { ...realRegistry, getNode: () => ({}), getAllNodes: () => [] },
});
mock.module('./node-rpc.js', {
  namedExports: {
    ...realRpc,
    getSlotLocality: async () => ({ isLocal: false, machine: 'mini' }),
    sendNodeRequest: async (
      _node: unknown,
      method: string,
      params: { cmd: string; timeout: number },
      options?: { timeout?: number; onRequestId?: (id: string) => void },
    ) => {
      // The real sender refuses a closed socket before it hands out a request id.
      if (socketClosed && params.cmd.endsWith('/stop.sh'))
        return realRpc.sendNodeRequest(closedNode, method, params, options);
      options?.onRequestId?.('gw-fixture');
      sent.push(params.cmd);
      sentTimeouts.push(params.timeout);
      transportTimeouts.push(options?.timeout);
      if (hookRefused && params.cmd.endsWith('/stop.sh'))
        throw new NodeRequestNotAcceptedError('mini', 'draining');
      if (hookLost && params.cmd.endsWith('/stop.sh')) throw new Error('node disconnected');
      if (options?.timeout === 1) throw new realRpc.NodeRpcTimeoutError('mini', 1);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  },
});
const resolve = async (_target: unknown, cmd: string) => {
  if (deliveryPending === true || (deliveryPending === 'hook' && cmd.endsWith('/stop.sh')))
    throw new NodeSupportPendingError('bundle still being delivered');
  now += deliveryMs;
  return cmd.replaceAll('~/farmslot-node/', '~/farmslot-node/support/h/');
};
mock.module('../node-support/remote-command.js', {
  namedExports: {
    NodeSupportPendingError,
    resolveRemoteFarmCommand: resolve,
    resolveSlotFarmCommand: resolve,
  },
});

const { executeResourceControl } = await import('./resource-manager.js');
const { slotActionRun } = await import('../methods/slot-actions.js');
const { ResourceCommandUnavailableError } = await import('../core/resource-command-error.js');
const { shutdownSlotResource } = await import('./slot-cleanup.js');

test('shutdown during a pending delivery is unavailable, never "already stopped"', async () => {
  await assert.rejects(
    executeResourceControl('mini-p-1', 'probe', 'shutdown'),
    ResourceCommandUnavailableError,
  );
  assert.deepEqual(sent, [], 'neither the health probe nor the hook ran from the stale copy');
});

test('a stop whose machine never got the hook says so, and one that ran does not', async () => {
  const stop = () => shutdownSlotResource('mini-p-1', 'probe', true, true, []);
  const pending = await stop();
  assert.equal(pending.torn, false);
  assert.equal(pending.hookSent, false, 'the health check before the hook could not run');
  assert.equal(sent.length, 0);

  deliveryPending = 'hook';
  const hookPending = await stop();
  assert.equal(hookPending.hookSent, false, 'the hook itself was still being delivered');
  assert.equal(hookPending.reason, 'bundle still being delivered');
  assert.equal(
    sent.some((cmd) => cmd.endsWith('/stop.sh')),
    false,
  );

  deliveryPending = false;
  hookLost = true;
  const lost = await stop();
  hookLost = false;
  assert.equal(lost.torn, false);
  assert.equal(lost.hookSent, undefined, 'the node may have run a hook whose reply was lost');

  hookRefused = true;
  const refused = await stop();
  hookRefused = false;
  assert.equal(refused.hookSent, false, 'a draining node refuses the hook without running it');

  socketClosed = true;
  const closed = await stop();
  socketClosed = false;
  assert.equal(closed.reason, 'Node mini WebSocket not open');
  assert.equal(closed.hookSent, false, 'nothing was written to a socket that had closed');
});

test('once delivered, health and shutdown both run from the bundle', async () => {
  deliveryPending = false;
  sent.length = 0;
  const result = await executeResourceControl('mini-p-1', 'probe', 'shutdown');
  assert.equal(result.ok, true);
  assert.deepEqual(sent, [
    "export FARMSLOT_MACHINE='mini' && bash ~/farmslot-node/support/h/projects/p-farm/scripts/health.sh",
    "export FARMSLOT_MACHINE='mini' && bash ~/farmslot-node/support/h/projects/p-farm/scripts/stop.sh",
  ]);
});

test('a slow support resolution leaves health and control their execution timeouts', async (t) => {
  deliveryPending = false;
  deliveryMs = 31_000;
  now = 1_000;
  t.mock.method(Date, 'now', () => now);
  t.after(() => {
    deliveryMs = 0;
  });
  sent.length = 0;
  sentTimeouts.length = 0;
  transportTimeouts.length = 0;
  await executeResourceControl('mini-p-1', 'probe', 'shutdown');
  const { resourceControlTimeoutMs, pollSlotResources } = await import('./resource-manager.js');
  // A post-control health poll can finish before these assertions.
  await pollSlotResources('mini-p-1');
  const budget = resourceControlTimeoutMs('process', 'shutdown');
  const hookIndex = sent.findIndex((command) => command.endsWith('/scripts/stop.sh'));
  assert(hookIndex >= 0);
  const hookTimeout = sentTimeouts[hookIndex];
  assert.equal(sentTimeouts[0], 5_000);
  assert.equal(hookTimeout, budget);
  assert.equal(transportTimeouts[hookIndex], budget + 10_000);
});

test('browser release keeps its command and RPC timeouts after slow support resolution', async (t) => {
  deliveryPending = false;
  deliveryMs = 31_000;
  now = 1_000;
  t.mock.method(Date, 'now', () => now);
  t.after(() => {
    deliveryMs = 0;
  });
  sentTimeouts.length = 0;
  transportTimeouts.length = 0;
  const result = await slotActionRun({ slotId: 'mini-p-1', actionId: 'slot:retain' });
  assert.equal(result.ok, true);
  assert.deepEqual(sentTimeouts, [30_000]);
  assert.deepEqual(transportTimeouts, [30_000]);
});
