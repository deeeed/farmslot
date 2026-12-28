import assert from 'node:assert/strict';
import test from 'node:test';

import { WebSocket } from 'ws';

import type { NodeObservationCapabilities } from '@farmslot/protocol';

import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';

import { resetSupport } from './runner-seat-probe.js';

const away = { host: 'reset-away.example.test', machine: 'reset-away' };

function connect(capabilities: NodeObservationCapabilities): () => void {
  const ws: WebSocket = Object.create(WebSocket.prototype);
  registerNode(
    away.machine,
    1,
    ws,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    capabilities,
  );
  return () => void unregisterByWs(ws);
}

test('a node that predates resets asks for an update, and other runners offer nothing', () => {
  assert.equal(resetSupport(away, 'codex'), undefined, 'no node, no claim about it');
  let disconnect = connect({ runnerAccounts: 1 });
  assert.equal(resetSupport(away, 'codex'), 'node-outdated');
  disconnect();
  disconnect = connect({ runnerAccounts: 1, accountResets: 1 });
  try {
    assert.equal(resetSupport(away, 'codex'), 'ready');
    for (const runner of ['antigravity', 'grok', 'cursor', 'claude'])
      assert.equal(resetSupport(away, runner), undefined, runner);
  } finally {
    disconnect();
  }
});
