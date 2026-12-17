import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { NodeLinkFailure } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

type LinkedTargetStub = {
  nodeId: string;
  session: string;
  target: string;
  workerPaneId?: string;
  assertCurrent?: () => void | Promise<void>;
};

const ptyTargets = new Map<string, LinkedTargetStub>();
let directWriteResult = true;
const directWrites: Array<{ key: string; target: string; data: string }> = [];
const fallbackWrites: Array<{ target: string; data: string }> = [];
let nodeLinkEnabled = true;

mock.module('../runtime/pty-stream.js', {
  namedExports: {
    hasPty: (key: string) => ptyTargets.has(key),
    getLinkedPtyTarget: (key: string) => ptyTargets.get(key),
    writeLinkedPty: async (
      key: string,
      expected: { nodeId: string; session: string; target: string },
      data: string,
    ) => {
      if (!directWriteResult) return false;
      directWrites.push({ key, target: expected.target, data });
      return true;
    },
    subscribePty: async () => ({ joined: false }),
    unsubscribePty: () => undefined,
    unsubscribeAllPty: () => undefined,
    writePty: () => undefined,
    resizePty: () => undefined,
    redrawPty: async () => undefined,
    reinitTmuxSession: async () => true,
    onPtyExit: () => () => undefined,
    ptyExitHandlerCountForTests: () => 0,
  },
});

const policy = await import('../fleet/node-link-policy.js');
mock.module('../fleet/node-link-policy.js', {
  namedExports: { ...policy, usesNodeLink: () => nodeLinkEnabled },
});

const workerStream = await import('../runtime/worker-terminal-stream.js');
mock.module('../runtime/worker-terminal-stream.js', {
  namedExports: {
    ...workerStream,
    workerNodeTypesInputOnce: () => true,
    sendWorkerTerminalInput: async (worker: { target: string }, data: string) => {
      fallbackWrites.push({ target: worker.target, data });
    },
  },
});

const registry = await import('../fleet/machine-registry.js');
const fakeNode = Symbol('connected-node');
mock.module('../fleet/machine-registry.js', {
  namedExports: { ...registry, getNode: () => fakeNode },
});

let workerAuthCalls = 0;
let workerAuthShouldFail = false;
const tmuxWorkers = await import('./tmux-workers.js');
mock.module('./tmux-workers.js', {
  namedExports: {
    ...tmuxWorkers,
    assertTmuxWorkerControlAllowed: async () => {
      workerAuthCalls += 1;
      if (workerAuthShouldFail) {
        throw new Error('worker is filtered out by pool tmuxWorkers policy');
      }
    },
  },
});

const { linkedSlotInputLanding, resolveAttachedLinkedSlot } = await import('./terminal-linked.js');
const { terminalWorkerInput } = await import('./terminal-worker.js');

function resetState() {
  ptyTargets.clear();
  directWriteResult = true;
  directWrites.length = 0;
  fallbackWrites.length = 0;
  nodeLinkEnabled = true;
  workerAuthCalls = 0;
  workerAuthShouldFail = false;
}

test('linkedSlotInputLanding skips remote assertReady when a live linked PTY passes local authority fence', async () => {
  resetState();
  let authorityChecks = 0;
  let readyProbes = 0;
  ptyTargets.set('slot-1', {
    nodeId: 'remote-node',
    session: 'slot-1',
    target: '%660',
    assertCurrent: () => {
      authorityChecks += 1;
    },
  });

  const verifiedAttached = await resolveAttachedLinkedSlot('slot-1');
  assert.equal(verifiedAttached?.nodeId, 'remote-node');
  assert.equal(authorityChecks, 1);

  const landing = await linkedSlotInputLanding({
    slotId: 'slot-1',
    machine: 'remote-node',
    bareKey: 'slot-1',
    cleaned: 'x',
    scrollScope: 'slot:slot-1',
    verifiedAttached,
    resolveTarget: async () => ({
      target: '%660',
      session: 'slot-1',
      key: 'slot-1',
      ptyKey: 'slot-1',
    }),
    assertReady: async () => {
      readyProbes += 1;
    },
  });

  await landing.write(() => undefined, undefined);
  assert.equal(readyProbes, 0, 'live linked PTY fast-path must not run remote assertReady probe');
  assert.deepEqual(directWrites, [{ key: 'slot-1', target: '%660', data: 'x' }]);
  assert.equal(fallbackWrites.length, 0);
});

test('linkedSlotInputLanding runs assertReady when falling back, unattached, target changed, or authority stale', async () => {
  resetState();
  let readyProbes = 0;
  ptyTargets.set('slot-1', {
    nodeId: 'remote-node',
    session: 'slot-1',
    target: '%660',
    assertCurrent: () => undefined,
  });

  // Case 1: direct write declines -> fallback runs assertReady before tmux.send
  directWriteResult = false;
  const fallbackLanding = await linkedSlotInputLanding({
    slotId: 'slot-1',
    machine: 'remote-node',
    bareKey: 'slot-1',
    cleaned: 'f',
    scrollScope: 'slot:slot-1',
    resolveTarget: async () => ({
      target: '%660',
      session: 'slot-1',
      key: 'slot-1',
      ptyKey: 'slot-1',
    }),
    assertReady: async () => {
      readyProbes += 1;
    },
  });
  assert.equal(readyProbes, 0, 'assertReady deferred until fallback is taken');
  await fallbackLanding.write(() => undefined, undefined);
  assert.equal(readyProbes, 1, 'fallback must verify assertReady before tmux.send');
  assert.deepEqual(fallbackWrites, [{ target: '%660', data: 'f' }]);

  // Case 2: target changed -> upfront assertReady, never writes stale PTY
  directWriteResult = true;
  readyProbes = 0;
  directWrites.length = 0;
  fallbackWrites.length = 0;
  const changedLanding = await linkedSlotInputLanding({
    slotId: 'slot-1',
    machine: 'remote-node',
    bareKey: 'slot-1',
    cleaned: 'c',
    scrollScope: 'slot:slot-1',
    resolveTarget: async () => ({
      target: '%777',
      session: 'slot-1',
      key: 'slot-1',
      ptyKey: 'slot-1',
    }),
    assertReady: async () => {
      readyProbes += 1;
    },
  });
  assert.equal(readyProbes, 1);
  await changedLanding.write(() => undefined, undefined);
  assert.equal(directWrites.length, 0);
  assert.deepEqual(fallbackWrites, [{ target: '%777', data: 'c' }]);

  // Case 3: authority fence reports STALE_AUTHORITY -> upfront assertReady, never writes stale PTY
  readyProbes = 0;
  directWrites.length = 0;
  fallbackWrites.length = 0;
  ptyTargets.set('slot-1', {
    nodeId: 'remote-node',
    session: 'slot-1',
    target: '%660',
    assertCurrent: () => {
      throw new GatewayMethodError('STALE_AUTHORITY', 'Terminal slot lease changed');
    },
  });
  assert.equal(await resolveAttachedLinkedSlot('slot-1'), undefined);
  const staleLanding = await linkedSlotInputLanding({
    slotId: 'slot-1',
    machine: 'remote-node',
    bareKey: 'slot-1',
    cleaned: 's',
    scrollScope: 'slot:slot-1',
    resolveTarget: async () => ({
      target: '%660',
      session: 'slot-1',
      key: 'slot-1',
      ptyKey: 'slot-1',
    }),
    assertReady: async () => {
      readyProbes += 1;
    },
  });
  assert.equal(readyProbes, 1);
  await staleLanding.write(() => undefined, undefined);
  assert.equal(directWrites.length, 0);
  assert.deepEqual(fallbackWrites, [{ target: '%660', data: 's' }]);
});

test('terminalWorkerInput reuses verified linked PTY authority and re-checks on policy change or fallback', async () => {
  resetState();
  const worker = { nodeId: 'remote-node', session: 'work', window: '0', pane: '0', target: '%42' };
  const key = `${worker.nodeId}:${worker.target}`;
  let stalePolicy = false;
  ptyTargets.set(key, {
    nodeId: worker.nodeId,
    session: worker.session,
    target: worker.target,
    workerPaneId: worker.target,
    assertCurrent: () => {
      if (stalePolicy) throw new GatewayMethodError('STALE_AUTHORITY', 'Worker policy changed');
    },
  });

  // Live linked worker PTY with unchanged local fence: zero remote tmux.panes probes
  await terminalWorkerInput({ worker, data: 'k' });
  assert.equal(workerAuthCalls, 0);
  assert.deepEqual(directWrites, [{ key, target: '%42', data: 'k' }]);

  // Direct write declines -> fallback must re-check assertTmuxWorkerControlAllowed before tmux.send
  directWriteResult = false;
  await terminalWorkerInput({ worker, data: 'b' });
  assert.equal(workerAuthCalls, 1);
  assert.deepEqual(fallbackWrites, [{ target: '%42', data: 'b' }]);

  // Pool policy changes -> local fence reports STALE_AUTHORITY -> full re-verification rejects filtered worker
  directWriteResult = true;
  stalePolicy = true;
  workerAuthShouldFail = true;
  await assert.rejects(() => terminalWorkerInput({ worker, data: 'z' }), /filtered out/);
  assert.equal(workerAuthCalls, 2);

  // Socket rotation -> STALE_SOCKET triggers full re-verification too
  ptyTargets.set(key, {
    nodeId: worker.nodeId,
    session: worker.session,
    target: worker.target,
    workerPaneId: worker.target,
    assertCurrent: () => {
      throw new NodeLinkFailure('STALE_SOCKET', 'Node reconnected');
    },
  });
  workerAuthShouldFail = false;
  directWrites.length = 0;
  fallbackWrites.length = 0;
  await terminalWorkerInput({ worker, data: 'r' });
  assert.equal(workerAuthCalls, 3);
  assert.equal(directWrites.length, 0);
  assert.deepEqual(fallbackWrites, [{ target: '%42', data: 'r' }]);
});
