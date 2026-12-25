import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import type { SlotVars } from '../../core/config.js';

await import('../../runtime/mock-pty.test-support.js');

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'capture-order-')));
after(() => rmSync(root, { recursive: true, force: true }));
const project = 'capture-order';
const slotId = 'capture-order-slot';
const repo = path.join(root, 'repo');
const projectDir = path.join(root, 'projects', project);
const taskFile = path.join(root, 'tasks/dev/capture-order/TASK.md');
for (const dir of [
  'pool',
  'home',
  'runs',
  path.dirname(path.relative(root, taskFile)),
  `projects/${project}/templates/prompts`,
])
  mkdirSync(path.join(root, dir), { recursive: true });
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
  NODE_TEST_CONTEXT: '1',
});
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
const retained = path.join(repo, '.task/dev/capture-order/artifacts');
mkdirSync(retained, { recursive: true });
writeFileSync(path.join(retained, 'harness-provenance.json'), '{}');
writeFileSync(taskFile, '# Worker: dev\n\n- Task profile: dev\n');
writeFileSync(path.join(root, 'status.json'), JSON.stringify({ slots: [{ slot: slotId }] }));
writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify({ name: project }));
writeFileSync(
  path.join(projectDir, 'templates/prompts/worker-dispatch.md'),
  'Read {{TASK_FILE}}.\n',
);
writeFileSync(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'fixture',
    host: 'localhost',
    project,
    platform: 'cli',
    claude_path: '/fixture/claude',
    codex_path: '/fixture/codex',
    dispatch_cmd: 'cd {repo} && {runner_path} {safety_flags}',
    slots: [{ id: slotId, repo, session: slotId, resources: {} }],
  }),
);

const order: string[] = [];
const nodeClock = Date.now() + 30_000;
let failedReads: number[] = [];
let clockReads = 0;
beforeEach(() => {
  failedReads = [];
});
const bound = { runnerSessionId: 'session-1', runnerSessionPath: '/sessions/session-1.jsonl' };

const exec = await import('../../core/exec.js');
const execOnSlot = async (vars: SlotVars, command: string) => {
  if (command.includes('time.time_ns()')) {
    clockReads += 1;
    return failedReads.includes(clockReads)
      ? { exitCode: 1, stdout: '', stderr: '' }
      : { exitCode: 0, stdout: `${nodeClock + clockReads}`, stderr: '' };
  }
  if (!/\btmux\b/i.test(command)) return exec.execOnSlot(vars, command);
  if (command.includes('respawn-window') && command.includes('launch')) order.push('launch');
  return { exitCode: 0, stdout: '%1\n', stderr: '' };
};
mock.module('../../core/exec.js', { namedExports: { ...exec, execOnSlot } });
const core = await import('../../core/index.js');
mock.module('../../core/index.js', { namedExports: { ...core, execOnSlot } });
const support = await import('../../node-support/ensure.js');
mock.module('../../node-support/ensure.js', {
  namedExports: { ...support, ensureNodeSupportBundle: async () => null },
});
const preflight = await import('../../run-engine/worker-launch-preflight.js');
mock.module('../../run-engine/worker-launch-preflight.js', {
  namedExports: { ...preflight, admitWorkerLaunch: async () => async () => undefined },
});
const capabilities = await import('../../run-engine/declared-capabilities.js');
mock.module('../../run-engine/declared-capabilities.js', {
  namedExports: { ...capabilities, prepareDispatchRunCapabilities: async () => undefined },
});
const auth = await import('../../runners/runner-auth.js');
mock.module('../../runners/runner-auth.js', {
  namedExports: { ...auth, assertRunnerAuthBeforeLaunch: async () => undefined },
});
const provider = await import('../../llm/auth-preflight.js');
mock.module('../../llm/auth-preflight.js', {
  namedExports: { ...provider, assertDispatchProviderAuth: () => undefined },
});
const hosted = await import('../../tasks/hosted-task-init.js');
mock.module('../../tasks/hosted-task-init.js', {
  namedExports: { ...hosted, verifyHostedTaskOnSlot: async () => undefined },
});
const ack = await import('../../runners/prompt-delivery-evidence.js');
mock.module('../../runners/prompt-delivery-evidence.js', {
  namedExports: {
    ...ack,
    waitForRunnerLaunchAck: async () => void order.push('prompt acknowledged'),
  },
});
const sessions = await import('../../runners/session-process.js');
mock.module('../../runners/session-process.js', {
  namedExports: {
    ...sessions,
    isRunnerAliveUnderPane: async () => order.includes('launch'),
    listRunnerSessionFiles: async () => [],
    captureRunnerSessionMetadata: async () => {
      order.push('capture');
      return bound;
    },
    recaptureRunnerSessionMetadataIfMissing: async (
      ...args: Parameters<typeof sessions.recaptureRunnerSessionMetadataIfMissing>
    ) => {
      if (!args[3].runnerSessionId) order.push('capture');
      return bound;
    },
  },
});
let acceptedSinceMs: number | null | undefined;
const registry = await import('../../runners/registry.js');
mock.module('../../runners/registry.js', {
  namedExports: {
    ...registry,
    withRunnerPromptMutationBoundary: async (
      started: () => Promise<void>,
      send: () => Promise<void>,
    ) => {
      await started();
      await send();
    },
    sendRunnerPostLaunchPrompt: async (
      ...args: Parameters<typeof registry.sendRunnerPostLaunchPrompt>
    ) => {
      acceptedSinceMs = args[6]?.promptAcceptanceBaselineMs;
      order.push('prompt sent');
    },
  },
});
// A fresh instance: the imports above already loaded one that holds the real modules.
const executeModule: string = './execute.js?capture-order';
const { dispatchExecute } = (await import(executeModule)) as typeof import('./execute.js');

const { createRun, getRun } = await import('../../runs/store.js');

/** Dispatches a fresh run and returns the node-clock boundary it saved for restart recovery. */
async function dispatch(runner: string): Promise<number | undefined> {
  order.splice(0);
  clockReads = 0;
  const { id } = createRun({
    flowType: 'dev',
    project,
    ticketOrPr: `capture-order-${runner}`,
    slotId,
    runner,
    mode: 'validation',
    taskFile,
  });
  await dispatchExecute(
    { slotId, runId: id, taskFile, runner, mode: 'validation', skipPrepare: true, force: true },
    () => undefined,
  );
  return getRun(id)?.agentContexts?.[0]?.promptDeliveryNodeClockMs;
}

test('dispatch sends the prompt before looking for the session it creates', async () => {
  await dispatch('claude');
  assert.deepEqual(order, ['launch', 'prompt sent', 'capture']);
});

test('dispatch judges and saves the prompt boundary by the node clock, whatever the runner', async () => {
  for (const runner of ['claude', 'codex']) {
    assert.equal(await dispatch(runner), nodeClock + 1, runner);
    assert.equal(acceptedSinceMs, nodeClock + 1, runner);
  }
});

test('dispatch keeps the wait before the prompt when the node clock cannot be read', async () => {
  failedReads = [1, 2];
  assert.equal(await dispatch('claude'), undefined);
  assert.deepEqual(order, ['launch', 'capture', 'prompt sent']);
  assert.equal(acceptedSinceMs, null);
});

test('one clock reading serves delivery and recovery when only the first and third fail', async () => {
  failedReads = [1, 3];
  for (const runner of ['claude', 'codex']) {
    assert.equal(await dispatch(runner), nodeClock + 2, runner);
    assert.equal(acceptedSinceMs, nodeClock + 2, runner);
    assert.deepEqual(order, ['launch', 'capture', 'prompt sent'], runner);
  }
});

test('dispatch still captures first when the launch carries the prompt', async () => {
  await dispatch('pi');
  assert.deepEqual(order, ['launch', 'capture', 'prompt acknowledged']);
});
