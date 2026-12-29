// A gateway restart can start a step before its node is back. Real node registration and waits.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { WebSocket } from 'ws';

import type { Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { isNodeTransportUnavailableError, waitForNode } from '../fleet/node-rpc.js';

import { withStepReconnectWait } from './step-reconnect.js';

const evalRun = { engineState: { evalExperiment: {} } } as Run;
const plainRun = {} as Run;

for (const [name, run, step, admits, executes] of [
  ['an eval review waits for admission only', evalRun, 'review', true, false],
  ['a monitor waits for admission only', plainRun, 'monitor', true, false],
  ['a dispatch waits throughout', plainRun, 'dispatch', true, true],
  ['any other review does not wait', plainRun, 'review', false, false],
] as const)
  test(name, async (t) => {
    const machine = `step-reconnect-${step}-${admits}`;
    const connect = () => {
      const ws = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
      }) as WebSocket;
      registerNode(machine, 1, ws);
      t.after(() => unregisterByWs(ws));
      return ws;
    };
    // As source admission does: an unbounded caller gets no wait of its own.
    const reachNode = () =>
      waitForNode(machine, 0).then(
        () => true,
        (error) => {
          if (!isNodeTransportUnavailableError(error)) throw error;
          return false;
        },
      );
    let socket: WebSocket | undefined;
    const reconnect = setTimeout(() => (socket = connect()), 150);
    t.after(() => clearTimeout(reconnect));
    const seen: boolean[] = [];
    await withStepReconnectWait(
      run,
      step,
      async (execute) => {
        seen.push(await reachNode());
        if (socket) unregisterByWs(socket);
        const again = setTimeout(connect, 50);
        t.after(() => clearTimeout(again));
        return execute();
      },
      async () => {
        seen.push(await reachNode());
      },
      () => {},
    );
    assert.deepEqual(seen, [admits, executes]);
  });

test('a run stopped during the wait leaves it', async () => {
  await assert.rejects(
    withStepReconnectWait(
      evalRun,
      'review',
      async (execute) => {
        await waitForNode('step-reconnect-never', 0);
        return execute();
      },
      async () => assert.fail('The node never admitted this run'),
      () => {
        throw new Error('Run stopped');
      },
    ),
    /Run stopped/,
  );
});
