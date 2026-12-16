import assert from 'node:assert/strict';
import test from 'node:test';

import { WebSocket } from 'ws';

import { getNode, registerNode, unregisterByWs } from '../../fleet/machine-registry.js';
import { handleNodeResponse } from '../../fleet/node-rpc.js';

import { execNativeNodeArgv } from './node.js';

test('remote exec with stdin needs a node that declares exec stdin support', async () => {
  const machine = 'native-exec-stdin';
  const owner = 'native-owner';
  const stdin = JSON.stringify({ environment: { set: { ROUTER_KEY: 'dummy-router-key' } } });
  const argv = ['node', '-e', 'control', '/task/review-terminal.cjs'];
  const sent: Record<string, unknown>[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(raw: string) {
      const frame = JSON.parse(raw);
      sent.push(frame.params);
      handleNodeResponse(
        frame.id,
        true,
        { exitCode: 0, stdout: '', stderr: '' },
        undefined,
        undefined,
        ws,
      );
    },
  } as WebSocket;
  registerNode(
    machine,
    1,
    ws,
    undefined,
    undefined,
    { ownerPrincipalId: owner, supportsEnsure: true, supportsWorkers: true },
    { principalId: 'node-test', valid: () => true },
  );
  try {
    await assert.rejects(
      execNativeNodeArgv(owner, machine, argv, 1000, stdin),
      /Execution node native-exec-stdin cannot pass command input on stdin; upgrade and redeploy that node/,
    );
    assert.equal(sent.length, 0);
    // A credential-free command still runs on the older node.
    await execNativeNodeArgv(owner, machine, argv, 1000);
    assert.equal(sent.length, 1);
    getNode(machine)!.nativeSessions!.supportsExecStdin = true;
    await execNativeNodeArgv(owner, machine, argv, 1000, stdin);
    assert.deepEqual(sent[1], { argv, timeout: 1000, stdin });
    assert.equal(JSON.stringify(sent[1].argv).includes('dummy-router-key'), false);
  } finally {
    unregisterByWs(ws);
  }
});
