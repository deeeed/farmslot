import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import { execOnSlot } from '../../core/exec.js';
import { getNode, registerNode, unregisterByWs } from '../../fleet/machine-registry.js';
import { handleNodeResponse } from '../../fleet/node-rpc.js';
import { makeVars } from '../test-fixtures.js';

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

test('a slot command with stdin skips the disk-backed node link and needs stdin support', async (t) => {
  const machine = 'slot-exec-stdin';
  const root = await mkdtemp(path.join(os.tmpdir(), 'slot-exec-stdin-'));
  const previousPool = process.env.FARMSLOT_POOL_DIR;
  process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
  t.after(async () => {
    if (previousPool === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = previousPool;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(root, 'pool'));
  await writeFile(
    path.join(root, 'pool', `${machine}.json`),
    JSON.stringify({ machine, env: { FARMSLOT_NODE_LINK_ENABLED: '1' } }),
  );
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(raw: string) {
      const frame = JSON.parse(raw);
      sent.push({ method: frame.method, params: frame.params });
      const result = { exitCode: 0, stdout: 'ok', stderr: '' };
      handleNodeResponse(frame.id, true, result, undefined, undefined, ws);
    },
  } as WebSocket;
  registerNode(
    machine,
    1,
    ws,
    undefined,
    undefined,
    { ownerPrincipalId: 'owner', supportsEnsure: true, supportsWorkers: true },
    { principalId: 'node-test', valid: () => true },
  );
  t.after(() => unregisterByWs(ws));
  const vars = makeVars({ machine, host: 'slot-exec-stdin.invalid' });
  const stdin = 'dummy-slot-secret';
  await assert.rejects(execOnSlot(vars, 'cat', { stdin }), /pass command input on stdin/);
  assert.equal(sent.length, 0);
  getNode(machine)!.nativeSessions!.supportsExecStdin = true;
  assert.equal((await execOnSlot(vars, 'cat', { stdin })).stdout, 'ok');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'exec');
  assert.equal(sent[0].params.cmd, 'cat');
  assert.equal(sent[0].params.stdin, stdin);
});
