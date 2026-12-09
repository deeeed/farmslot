import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

const vars = makeVars({ slotId: 'native-slot-1', remoteRepo: '/repo' });
const runs = new Map<string, Run>();
let pushed = false;
let nativeSendOutcomes: Array<'confirmed' | 'not-attempted'> = ['confirmed'];
let tmuxTargetCalls = 0;
let tmuxSendCalls = 0;
const nativeSendCalls: Array<{
  runId: string;
  slotId: string | null;
  role?: string;
  key: string;
  text: string;
}> = [];

const originalContexts = await import('../agents/contexts.js');
const originalNativeControl = await import('../runners/native/worker-control.js');

mock.module('../runs/store.js', {
  namedExports: { getRun: (id: string) => runs.get(id) },
});

mock.module('../core/config.js', {
  namedExports: { loadSlotVars: async () => vars },
});

mock.module('../run-completion/commit-signatures.js', {
  namedExports: { assertRunCommitSignatures: async () => {} },
});

mock.module('../agents/contexts.js', {
  namedExports: {
    ...originalContexts,
    resolveAgentTarget: async () => {
      tmuxTargetCalls += 1;
      throw new Error('Use native session controls for this worker');
    },
  },
});

mock.module('../runners/registry.js', {
  namedExports: {
    normalizeRunner: (runner?: string | null) => runner ?? 'codex',
    sendRunnerInstructionSafely: async () => {
      tmuxSendCalls += 1;
      return true;
    },
  },
});

mock.module('../runners/native/worker-control.js', {
  namedExports: {
    ...originalNativeControl,
    sendNativeWorkerInstruction: async (input: {
      runId: string;
      slotId: string | null;
      role?: string;
      key: string;
      text: string;
    }) => {
      nativeSendCalls.push(input);
      const outcome = nativeSendOutcomes.shift() ?? 'confirmed';
      if (outcome === 'confirmed') pushed = true;
      return outcome;
    },
  },
});

mock.module('../core/exec.js', {
  namedExports: {
    EXEC_TIMEOUT_EXIT_CODE: 124,
    execOnSlot: async () => ({
      exitCode: 0,
      stdout: pushed ? '\0\0' : 'src/app.ts\0\0',
      stderr: '',
    }),
  },
});

const { deliverPublishNudge } = await import('./push-verification-nudge.js');
const { verifyWorkerPushedBranch } = await import('./push-verification.js');

test('deliverPublishNudge routes native-transport workers through sendNativeWorkerInstruction', async () => {
  pushed = false;
  nativeSendOutcomes = ['confirmed'];
  tmuxTargetCalls = 0;
  tmuxSendCalls = 0;
  nativeSendCalls.length = 0;

  const run: Run = {
    ...makeRun({
      flowType: 'dev',
      mode: 'autonomous',
      slotId: vars.slotId,
      branch: 'feat/example',
    }),
    transport: 'native',
    nativeOwnerPrincipalId: 'owner-1',
  };
  runs.set(run.id, run);

  const nudged = await deliverPublishNudge(run, vars.slotId, vars, 'feat/example', 'commit', {
    describeOffBranch: () => '',
    offBranchRepair: () => '',
  });

  assert.equal(nudged, 'confirmed');
  assert.equal(tmuxTargetCalls, 0);
  assert.equal(tmuxSendCalls, 0);
  assert.equal(nativeSendCalls.length, 1);
  assert.equal(nativeSendCalls[0]?.runId, run.id);
  assert.equal(nativeSendCalls[0]?.role, 'primary');
  assert.equal(nativeSendCalls[0]?.key, 'push-verification:commit:feat/example');
  assert.match(nativeSendCalls[0]?.text ?? '', /uncommitted tracked changes/);
});

test('verifyWorkerPushedBranch retries native publish nudge once worker turn finishes', async () => {
  pushed = false;
  nativeSendOutcomes = ['not-attempted', 'confirmed'];
  tmuxTargetCalls = 0;
  tmuxSendCalls = 0;
  nativeSendCalls.length = 0;

  const run: Run = {
    ...makeRun({
      flowType: 'dev',
      mode: 'autonomous',
      slotId: vars.slotId,
      branch: 'feat/example',
    }),
    transport: 'native',
    nativeOwnerPrincipalId: 'owner-1',
  };
  runs.set(run.id, run);

  const result = await verifyWorkerPushedBranch(run.id, vars.slotId, undefined, 10);

  assert.equal(result.verified, true);
  assert.equal(result.nudged, true);
  assert.equal(tmuxTargetCalls, 0);
  assert.equal(tmuxSendCalls, 0);
  assert.equal(nativeSendCalls.length, 2);
  assert.equal(nativeSendCalls[0]?.key, nativeSendCalls[1]?.key);
});

test('verifyWorkerPushedBranch stops native publish retry when aborted', async () => {
  pushed = false;
  nativeSendOutcomes = ['not-attempted', 'confirmed'];
  tmuxTargetCalls = 0;
  tmuxSendCalls = 0;
  nativeSendCalls.length = 0;

  const run: Run = {
    ...makeRun({
      flowType: 'dev',
      mode: 'autonomous',
      slotId: vars.slotId,
      branch: 'feat/example',
    }),
    transport: 'native',
    nativeOwnerPrincipalId: 'owner-1',
  };
  runs.set(run.id, run);

  const controller = new AbortController();
  controller.abort();
  const result = await verifyWorkerPushedBranch(run.id, vars.slotId, controller.signal, 10);

  assert.equal(result.verified, false);
  assert.equal(result.aborted, true);
  assert.equal(nativeSendCalls.length, 0);
});
