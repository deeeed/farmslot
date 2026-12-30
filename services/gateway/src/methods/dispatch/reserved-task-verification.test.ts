// A gateway that stops between reserving a native worker and launching it forgets the task
// verification that launch still owed. The retry goes through the real dispatch, worker launch and
// preflight, over a real pin; only the native host and the slot's shell are stand-ins.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import { NATIVE_WORKER_ENSURE, NATIVE_WORKER_TRANSFER } from '@farmslot/agent-runtime/native';
import { type FlowType, Methods, primaryRoleForFlow } from '@farmslot/protocol';

import '../../core/hermetic-git.test-support.js';

import {
  checkTaskExecutionReceipt,
  retainTaskExecution,
  verifyTaskExecutionProvenanceAsync,
} from '../../../../../packages/agent-runtime/src/task-init/execution-provenance.js';

await import('../../runtime/mock-pty.test-support.js');
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'reserved-task-')));
process.env.FARMSLOT_HOME = root;
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
after(() => rmSync(root, { recursive: true, force: true }));
const repo = path.join(root, 'checkout');
const project = 'reserved-task';
for (const directory of [repo, path.join(root, 'pool'), path.join(root, 'projects', project)])
  mkdirSync(directory, { recursive: true });
writeFileSync(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({ name: project }),
);
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args]);
git('init', '-q', '--initial-branch=main');
git('commit', '-q', '--allow-empty', '-m', 'base');

const { makeVars } = await import('../../runners/test-fixtures.js');
const vars = makeVars({ projectName: project, platform: 'cli', repo, remoteRepo: repo });
writeFileSync(
  path.join(root, 'pool/fixture.json'),
  JSON.stringify({
    machine: vars.machine,
    project,
    platform: 'cli',
    host: 'localhost',
    slots: [{ id: vars.slotId, repo, session: vars.session, resources: {} }],
  }),
);

const owners = await import('../../security/native-worker-owner.js');
mock.module('../../security/native-worker-owner.js', {
  namedExports: {
    ...owners,
    assertNativeRunOwner: () => {},
    resolveNativeWorkerOwner: () => 'owner',
  },
});
const config = await import('../../core/config.js');
const loadSlotVars = async () => vars;
mock.module('../../core/config.js', { namedExports: { ...config, loadSlotVars } });
// No probe reaches the slot, so no launch preflight can vouch for the task.
const execution = await import('../../core/exec.js');
const execOnSlot = async () => ({ stdout: '', stderr: 'unreachable', exitCode: 1 });
mock.module('../../core/exec.js', { namedExports: { ...execution, execOnSlot } });
const core = await import('../../core/index.js');
mock.module('../../core/index.js', { namedExports: { ...core, loadSlotVars, execOnSlot } });
const slotIO = await import('../../core/slot-io.js');
mock.module('../../core/slot-io.js', {
  namedExports: { ...slotIO, slotRealpath: async (_vars: unknown, file: string) => file },
});
const capabilities = await import('../../run-engine/declared-capabilities.js');
mock.module('../../run-engine/declared-capabilities.js', {
  namedExports: { ...capabilities, prepareRetainedRunCapabilities: async () => undefined },
});
const ready = await import('../../fleet/runtime-ready.js');
mock.module('../../fleet/runtime-ready.js', {
  namedExports: { ...ready, ensureRunRuntimeReady: async () => {} },
});
const auth = await import('../../runners/native/auth-preflight.js');
mock.module('../../runners/native/auth-preflight.js', {
  namedExports: { ...auth, assertNativeRunnerAuthReady: async () => {} },
});
mock.module('../../runners/native/worker-launch.js', {
  namedExports: {
    prepareNativeWorkerLaunch: async () => ({
      launch: { leaseId: 'lease', safetyTier: 'sandboxed', environment: { set: {}, unset: [] } },
    }),
  },
});
const calls: string[] = [];
/** Whether the native host still holds the reserved session. */
let hostHolds = false;
const node = await import('../../runners/native/node.js');
mock.module('../../runners/native/node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (_owner: string, method: string) => {
      calls.push(method);
      if (method === Methods.NATIVE_SESSION_LIST)
        return { sessions: hostHolds ? [{ id: 'pending-session' }] : [] };
      throw new Error(`Fixture stops at ${method}`);
    },
  },
});
let blindTrialSteps = 0;
const trialBrowser = await import('../../evals/blind-trial-browser.js');
mock.module('../../evals/blind-trial-browser.js', {
  namedExports: {
    ...trialBrowser,
    verifyBlindTrialWorkerForDispatch: async () => void blindTrialSteps++,
  },
});
// The real check runs in a node process on the slot; its own test does that.
const receipts = await import('../../host-services/task-receipt-check.js');
mock.module('../../host-services/task-receipt-check.js', {
  namedExports: {
    ...receipts,
    taskReceiptAdmitted: async (_vars: unknown, taskDir: string) => {
      try {
        checkTaskExecutionReceipt(taskDir);
        return true;
      } catch {
        // As on the slot: any refusal means the full verification runs instead.
        return false;
      }
    },
  },
});
const verified: string[] = [];
const hosted = await import('../../tasks/hosted-task-init.js');
mock.module('../../tasks/hosted-task-init.js', {
  namedExports: {
    ...hosted,
    verifyHostedTaskOnSlot: async (_vars: unknown, taskDir: string) => {
      verified.push(taskDir);
      await verifyTaskExecutionProvenanceAsync(taskDir, null);
    },
  },
});
// Both probe attempts run; only the wait between them is skipped.
const probes = await import('../../run-engine/worker-preflight.js');
mock.module('../../run-engine/worker-preflight.js', {
  namedExports: {
    ...probes,
    runLaunchPreflight: (...[list, options]: Parameters<typeof probes.runLaunchPreflight>) =>
      probes.runLaunchPreflight(list, { ...options, wait: async () => {} }),
  },
});
// The imports above loaded these with the real boundaries; load them again with the stand-ins.
const fresh = async (specifier: string, from: string) =>
  mock.module(specifier, { namedExports: await import(`${from}?reserved-task`) });
await fresh('./retained-task.js', './retained-task.js');
await fresh(
  '../../run-engine/worker-launch-preflight.js',
  '../../run-engine/worker-launch-preflight.js',
);
await fresh('../../runners/native/host-skew-launch.js', '../../runners/native/host-skew-launch.js');
await fresh('../../runners/native/worker.js', '../../runners/native/worker.js');
const modulePath: string = './execute.js?reserved-task';
const { dispatchExecute } = (await import(modulePath)) as typeof import('./execute.js');
const { createRun, deleteRun, getRun, persistRunNow, updateRun } =
  await import('../../runs/store.js');

/** Retries a persisted reservation whose worker never launched, after its pin was tampered with. */
async function retry(
  t: TestContext,
  flowType: FlowType,
  options: { tamper?: boolean; accepted?: boolean; hostHolds?: boolean; editReceipt?: boolean },
): Promise<string> {
  calls.length = 0;
  verified.length = 0;
  blindTrialSteps = 0;
  hostHolds = options.hostHolds ?? false;
  const flowDir = path.join(root, 'tasks', flowType);
  const gatewayTask = path.join(flowDir, 'proof');
  mkdirSync(gatewayTask, { recursive: true });
  writeFileSync(path.join(gatewayTask, 'TASK.md'), '# Worker\n\n**Branch:** main\n');
  const run = createRun({
    flowType,
    project,
    ticketOrPr: 'TAT-1',
    slotId: vars.slotId,
    transport: 'native',
    mode: 'autonomous',
  });
  const role = primaryRoleForFlow(flowType);
  const workerTask = path.join(
    config.resolveProjectTaskDirName({ name: project }),
    flowType,
    'proof',
  );
  updateRun(run.id, {
    status: 'dispatching',
    nativeOwnerPrincipalId: 'owner',
    agentContexts: [
      {
        id: role,
        runId: run.id,
        slotId: vars.slotId,
        label: 'Worker',
        role,
        status: 'launching',
        runner: 'claude',
        model: 'opus',
        taskFile: `${workerTask}/TASK.md`,
        nativeSession: {
          sessionId: 'pending-session',
          ownerPrincipalId: 'owner',
          executionNodeId: 'local',
          leaseId: 'lease',
          commandId: 'command',
          stateDirectory: '/owned/state',
          safetyTier: 'sandboxed',
          ...(options.accepted
            ? { acceptedAt: new Date().toISOString(), generation: 'generation' }
            : {}),
        },
      },
    ],
  });
  t.after(async () => {
    const closedAt = new Date().toISOString();
    updateRun(run.id, {
      agentContexts: getRun(run.id)!.agentContexts?.map((context) =>
        context.nativeSession
          ? { ...context, nativeSession: { ...context.nativeSession, closedAt } }
          : context,
      ),
    });
    await persistRunNow(updateRun(run.id, { status: 'done' }));
    await deleteRun(run.id);
  });
  await core.rewriteStatusFile(() => ({
    slots: [
      {
        slot: vars.slotId,
        current_run_id: run.id,
        slot_epoch: 1,
        lifecycle: 'ready',
        phase: null,
        agent: 'idle',
      },
    ],
  }));

  const taskDir = path.join(repo, workerTask);
  const cli = path.join(root, `cli-${run.id}`);
  const template = path.join(root, `template-${run.id}`);
  for (const directory of [cli, template, taskDir]) mkdirSync(directory, { recursive: true });
  t.after(() => rmSync(taskDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(cli, 'package.json'),
    JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
  );
  writeFileSync(path.join(cli, 'entry.cjs'), 'process.exit(0);\n');
  writeFileSync(path.join(template, 'worker.md'), 'Approved template\n');
  const receipt = await retainTaskExecution(taskDir, {
    executable: path.join(cli, 'entry.cjs'),
    packageRoot: cli,
    distributionRoot: cli,
    bindingIdentity: null,
    inputs: [template],
    selectedConfiguration: '{"identity":null}',
  });
  if (options.tamper) {
    const input = receipt.retainedInputs.find((entry) => entry.source === template)!;
    const file = path.join(input.path, 'worker.md');
    chmodSync(file, 0o644);
    writeFileSync(file, 'Tampered template\n');
  }
  if (options.editReceipt)
    writeFileSync(
      path.join(taskDir, 'artifacts/harness-provenance.json'),
      JSON.stringify({ ...receipt, entrySha256: '0'.repeat(64) }),
    );
  return dispatchExecute(
    {
      slotId: vars.slotId,
      runId: run.id,
      taskFile: path.join(gatewayTask, 'TASK.md'),
      runner: 'claude',
      model: 'opus',
      mode: 'autonomous',
      skipPrepare: true,
    },
    () => {},
  ).then(
    () => assert.fail('the fixture stops every dispatch'),
    (error: unknown) => {
      const messages: string[] = [];
      for (let at = error; at instanceof Error; at = at.cause) messages.push(at.message);
      return messages.join('\n');
    },
  );
}
const launched = () =>
  calls.filter((method) => [NATIVE_WORKER_ENSURE, NATIVE_WORKER_TRANSFER].includes(method));

for (const flowType of ['dev', 'review-pr'] as const) {
  test(`a retried ${flowType} reservation refuses a tampered pin before the host is asked to launch`, async (t) => {
    const message = await retry(t, flowType, { tamper: true });
    assert.equal(verified.length, 1, message);
    assert.match(message, /changed|TASK_INPUT_CHANGED/);
    assert.deepEqual(calls, []);
  });
}

test('a retried reservation with an intact pin is verified once and launches', async (t) => {
  const message = await retry(t, 'review-pr', { tamper: false });
  assert.equal(verified.length, 1, message);
  assert.deepEqual(launched(), [NATIVE_WORKER_ENSURE], message);
});

test('a retried reservation with an edited receipt stops before the blind-trial steps', async (t) => {
  const message = await retry(t, 'review-pr', { editReceipt: true });
  assert.equal(verified.length, 1, message);
  assert.equal(blindTrialSteps, 0, message);
  assert.deepEqual(calls, []);
});

test('an accepted worker its host still holds is reconciled without another verification', async (t) => {
  const message = await retry(t, 'review-pr', { tamper: true, accepted: true, hostHolds: true });
  assert.deepEqual(verified, [], message);
  assert.deepEqual(launched(), [NATIVE_WORKER_ENSURE], message);
});

test('an accepted worker its host lost is not launched again over a tampered pin', async (t) => {
  const message = await retry(t, 'review-pr', { tamper: true, accepted: true });
  assert.equal(verified.length, 1, message);
  assert.deepEqual(launched(), [], message);
});
