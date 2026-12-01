import assert from 'node:assert/strict';
import { test } from 'node:test';

import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { handleNodeResponse } from '../fleet/node-rpc.js';

import {
  terminalWorkerInput,
  terminalWorkerResize,
  terminalWorkerScroll,
  terminalWorkerSnapshot,
  terminalWorkerSubscribe,
  terminalWorkerUnsubscribeKey,
} from './terminal-worker.js';

function fakeNode(
  methodReplies: Record<string, unknown>,
  id?: string,
  terminalInputSequence = false,
) {
  const sent: Array<{ id: string; method: string; params: unknown }> = [];
  const ws = {
    readyState: 1 as number,
    send(raw: string) {
      const frame = JSON.parse(raw) as { id: string; method: string; params: unknown };
      sent.push(frame);
      queueMicrotask(() => {
        const reply = methodReplies[frame.method];
        if (reply instanceof Error) handleNodeResponse(frame.id, false, undefined, reply.message);
        else handleNodeResponse(frame.id, true, reply);
      });
    },
  };
  const nodeId = id ?? `test-node-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  registerNode(
    nodeId,
    1234,
    ws as never,
    '0.6.0',
    '0.6.0',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    terminalInputSequence,
  );
  return { nodeId, sent, ws };
}

test('worker terminal snapshot/input/resize route to node tmux RPC by worker ref', async () => {
  const node = fakeNode({
    'tmux.capture': { lines: ['hello'] },
    'tmux.send': { sent: true },
    'tmux.resize': { resized: true },
  });
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%42' };

  try {
    const snapshot = await terminalWorkerSnapshot({ worker, lines: 5 });
    assert.deepEqual(snapshot.worker, worker);
    assert.deepEqual(snapshot.lines, ['hello']);
    assert.equal(typeof snapshot.timestamp, 'number');
    await terminalWorkerInput({ worker, data: 'ls\r' });
    await terminalWorkerResize({ worker, cols: 100, rows: 30 });

    assert.deepEqual(
      node.sent.map((frame) => ({ method: frame.method, params: frame.params })),
      [
        { method: 'tmux.capture', params: { session: '%42', lines: 5 } },
        { method: 'tmux.send', params: { session: '%42', text: 'ls\r', enter: false } },
        { method: 'tmux.resize', params: { target: '%42', cols: 100, rows: 30 } },
      ],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

// A batch the phone resends after a lost reply must not be typed into the pane twice.
test('worker terminal input writes each sequenced batch once', async () => {
  const node = fakeNode({ 'tmux.send': { sent: true } }, undefined, true);
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%43' };
  try {
    await terminalWorkerInput({ worker, data: 'make deploy\r', seq: { stream: 'q1', n: 1 } });
    await terminalWorkerInput({ worker, data: 'make deploy\r', seq: { stream: 'q1', n: 1 } });
    await terminalWorkerInput({ worker, data: 'ls\r', seq: { stream: 'q1', n: 2 } });
    assert.deepEqual(
      node.sent.map((frame) => (frame.params as { text: string }).text),
      ['make deploy\r', 'ls\r'],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

// Input that never left the gateway (its node was gone) is written by the resend once it is back.
test('worker input refused for a disconnected node is written by its resend', async () => {
  const nodeId = `test-node-gone-${Date.now()}`;
  const worker = { nodeId, session: 's', window: '0', pane: '0', target: '%44' };
  await assert.rejects(
    terminalWorkerInput({ worker, data: 'ls\r', seq: { stream: 'q2', n: 1 } }),
    /not connected/,
  );
  const node = fakeNode({ 'tmux.send': { sent: true } }, nodeId, true);
  try {
    await terminalWorkerInput({ worker, data: 'ls\r', seq: { stream: 'q2', n: 1 } });
    assert.deepEqual(
      node.sent.map((frame) => (frame.params as { text: string }).text),
      ['ls\r'],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

// A node still registered while its socket closes: nothing left the gateway, so nothing is uncertain.
test('worker input refused by a closing node socket is written by its resend', async () => {
  const node = fakeNode({ 'tmux.send': { sent: true } }, undefined, true);
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%45' };
  try {
    node.ws.readyState = 2;
    await assert.rejects(
      terminalWorkerInput({ worker, data: 'pwd\r', seq: { stream: 'q3', n: 1 } }),
    );
    node.ws.readyState = 1;
    await terminalWorkerInput({ worker, data: 'pwd\r', seq: { stream: 'q3', n: 1 } });
    assert.deepEqual(
      node.sent.map((frame) => (frame.params as { text: string }).text),
      ['pwd\r'],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

// A node predating `terminalInputSequence` keeps no record: after a gateway restart a batch could
// be a resend of one it typed, so numbered input this process has no memory of is refused.
test('older node: numbered input with no record here is refused; unnumbered input goes', async () => {
  const node = fakeNode({ 'tmux.send': { sent: true } });
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%46' };
  try {
    await assert.rejects(
      terminalWorkerInput({ worker, data: 'make deploy\r', seq: { stream: 'q4', n: 1 } }),
      (error: unknown) => (error as { code?: string }).code === 'TERMINAL_INPUT_UNSUPPORTED',
    );
    await terminalWorkerInput({ worker, data: 'ls\r' });
    assert.deepEqual(
      node.sent.map((frame) => (frame.params as { text: string }).text),
      ['ls\r'],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

// A node that types each number once gets `seq`, so the gateway sends a lost batch again.
test('capable node: worker input that failed after the node took it is sent again with seq', async () => {
  let replies = 0;
  const node = fakeNode({}, undefined, true);
  node.ws.send = (raw: string) => {
    const frame = JSON.parse(raw) as { id: string; method: string; params: unknown };
    node.sent.push(frame);
    queueMicrotask(() =>
      replies++ === 0
        ? handleNodeResponse(frame.id, false, undefined, 'Request tmux.send timed out')
        : handleNodeResponse(frame.id, true, { sent: true, repeat: true }),
    );
  };
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%47' };
  try {
    const input = { worker, data: 'make deploy\r', seq: { stream: 'q5', n: 1 } };
    await assert.rejects(terminalWorkerInput(input), /timed out/);
    await terminalWorkerInput(input);
    // Repeats the node acknowledged are not sent a third time.
    await terminalWorkerInput(input);
    assert.deepEqual(
      node.sent.map((frame) => frame.params),
      [
        { session: '%47', text: 'make deploy\r', enter: false, seq: { stream: 'q5', n: 1 } },
        { session: '%47', text: 'make deploy\r', enter: false, seq: { stream: 'q5', n: 1 } },
      ],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

test('worker terminal subscribe requires pool config before PTY attach', async () => {
  const node = fakeNode({});
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%43' };

  try {
    await assert.rejects(
      () => terminalWorkerSubscribe({ worker, lines: 10 }, () => undefined),
      /pool config for tmux worker node .* was not found/,
    );
    assert.equal(terminalWorkerUnsubscribeKey({ worker }), `${node.nodeId}:%43`);
  } finally {
    unregisterByWs(node.ws as never);
  }
});

test('worker terminal input strips DA/OSC/focus/mouse reports and skips tmux.send when empty', async () => {
  const node = fakeNode({ 'tmux.send': { sent: true } }, undefined, true);
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%48' };

  try {
    // Pure terminal-client protocol flood must never generate a tmux.send RPC.
    await terminalWorkerInput({
      worker,
      data: '\x1b[?1;2c\x1b[>0;276;0c\x1b]10;rgb:e0e0/e0e0/e8e8\x1b\\\x1b]11;rgb:1212/1212/1a1a\x1b\\\x1b[I\x1b[O\x1b[<35;95;14M\x1b[<0;117;19m',
      seq: { stream: 'q-strip', n: 1 },
    });
    assert.equal(node.sent.length, 0);

    // Mixed payload strips reports and delivers genuine control/navigation keys intact.
    await terminalWorkerInput({
      worker,
      data: '\x1b[I\x15\x7f\x03\x1b[A\x1b[Z\x1b[<35;107;14Mhi\r',
      seq: { stream: 'q-strip', n: 2 },
    });
    // Standalone Escape and bracketed paste pass through untouched.
    await terminalWorkerInput({
      worker,
      data: '\x1b',
      seq: { stream: 'q-strip', n: 3 },
    });
    await terminalWorkerInput({
      worker,
      data: '\x1b[I\x1b[200~\x1b[?1;2c\x1b[201~\x1b[O',
      seq: { stream: 'q-strip', n: 4 },
    });

    assert.deepEqual(
      node.sent.map((frame) => (frame.params as { text: string }).text),
      ['\x15\x7f\x03\x1b[A\x1b[Zhi\r', '\x1b', '\x1b[200~\x1b[?1;2c\x1b[201~'],
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});

test('worker terminal scroll routes to node tmux.scroll and validates params', async () => {
  const node = fakeNode({ 'tmux.scroll': { scrolled: true } });
  const worker = { nodeId: node.nodeId, session: 's', window: '0', pane: '0', target: '%49' };

  try {
    assert.deepEqual(await terminalWorkerScroll({ worker, direction: 'up', lines: 5 }), {
      scrolled: true,
    });
    assert.deepEqual(await terminalWorkerScroll({ worker, direction: 'down', lines: 3 }), {
      scrolled: true,
    });
    assert.deepEqual(
      node.sent.map((frame) => ({ method: frame.method, params: frame.params })),
      [
        { method: 'tmux.scroll', params: { session: '%49', direction: 'up', lines: 5 } },
        { method: 'tmux.scroll', params: { session: '%49', direction: 'down', lines: 3 } },
      ],
    );

    await assert.rejects(
      terminalWorkerScroll({ worker, direction: 'left' as 'up', lines: 3 }),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
    );
    await assert.rejects(
      terminalWorkerScroll({ worker, direction: 'up', lines: 0 }),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
    );
    await assert.rejects(
      terminalWorkerScroll({ worker, direction: 'up', lines: 51 }),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
    );
  } finally {
    unregisterByWs(node.ws as never);
  }
});
