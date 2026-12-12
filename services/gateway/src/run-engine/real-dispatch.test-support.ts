/**
 * A real `dispatchExecute` on a disposable project, pool and slot checkout. Only tmux, the hosted
 * task install and the launch preflight are stand-ins. Import it before any other gateway module.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, type TestContext } from 'node:test';

import { taskInit } from '@farmslot/agent-runtime';

import {
  retainTaskExecution,
  verifyTaskExecutionProvenance,
} from '../../../../packages/agent-runtime/src/task-init/execution-provenance.js';
import type { SlotVars } from '../core/config.js';
import { seedRunnerObservabilityFixture } from '../node-support/support-test-fixtures.js';
import type { HostedTaskInput } from '../tasks/hosted-task-init.js';

await import('../runtime/mock-pty.test-support.js');

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'replay-cleaned-dispatch-')));
const project = 'dispatch-replay-fixture';
export const slotId = 'dispatch-replay-slot';
const repo = path.join(root, 'slot');
const environment = {
  FARMSLOT_ROOT: root,
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'fixture-status.json'),
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
  FARMSLOT_ENABLE_SCRIPTED_SCENARIOS: '1',
  NODE_TEST_CONTEXT: '1',
};
const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
Object.assign(process.env, environment);

for (const dir of ['scripts', 'services/gateway', 'pool', 'home', 'runs'])
  mkdirSync(path.join(root, dir), { recursive: true });
mkdirSync(path.join(root, 'projects', project, 'templates/worker'), { recursive: true });
mkdirSync(path.join(root, 'projects', project, 'templates/prompts'), { recursive: true });
writeFileSync(
  path.join(root, 'projects', project, 'templates/prompts/worker-dispatch.md'),
  'Read {{task_file}} and follow its checklist.\n',
);
writeFileSync(path.join(root, 'CLAUDE.md'), '# Disposable dispatch replay fixture\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
await seedRunnerObservabilityFixture(root);

const distributionRoot = path.join(root, 'installed-cli');
const executable = path.join(distributionRoot, 'bin/farmslot.mjs');
mkdirSync(path.dirname(executable), { recursive: true });
writeFileSync(executable, '#!/usr/bin/env node\nconsole.log("1.0.0");\n');
writeFileSync(
  path.join(distributionRoot, 'package.json'),
  JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
);

execFileSync('git', ['init', '-q', '-b', 'main', repo]);
execFileSync('git', ['-C', repo, 'config', 'user.name', 'Fixture']);
execFileSync('git', ['-C', repo, 'config', 'user.email', 'fixture@example.invalid']);
execFileSync('git', ['-C', repo, 'config', 'commit.gpgsign', 'false']);
writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
execFileSync('git', ['-C', repo, 'add', '.']);
execFileSync('git', ['-C', repo, 'commit', '-qm', 'test: seed']);

writeFileSync(
  path.join(root, 'projects', project, 'project.json'),
  JSON.stringify({
    name: project,
    repo_url: 'https://example.invalid/app.git',
    default_branch: 'main',
    paths: { artifact_dir: 'temp/tasks' },
    hooks: {},
    execution_templates: { sources: [] },
    prepare: { default_profile: 'git-only', profiles: { 'git-only': { phases: ['git'] } } },
  }),
);
writeFileSync(
  path.join(root, 'projects', project, 'templates/worker/dev.md'),
  '---\nplatforms: [cli]\n---\n# Worker: dev\n\n- [ ] 1. Implement the change.\n',
);
writeFileSync(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'fixture',
    host: 'localhost',
    dispatch_cmd: '{runner_path} --model {model}',
    project,
    platform: 'cli',
    slots: [{ id: slotId, repo, session: slotId, resources: {} }],
  }),
);
writeFileSync(
  environment.FARMSLOT_TEST_STATUS_FILE,
  JSON.stringify({
    checked_at: new Date().toISOString(),
    slots: [
      {
        slot: slotId,
        machine: 'fixture',
        project,
        platform: 'cli',
        branch: 'main',
        lifecycle: 'ready',
        agent: 'idle',
        current_run_id: null,
        enabled: true,
        health: { ssh: 'LOCAL' },
      },
    ],
  }),
);

export const verifiedDirs: string[] = [];
export const launchedCommands: string[] = [];
/** Every command a dispatch sent to the slot, in order. */
export const slotCommands: string[] = [];
export const stopAtTmuxLaunch = new Error('Reached worker launch after real dispatch verification');
/** What the worker's launch command does. It stops the dispatch unless a test lets it pass. */
export const launch = { passes: false, workerAlive: false };

function handleSlotCommand(vars: SlotVars, command: string) {
  slotCommands.push(command);
  if (command.includes('respawn-window') && command.includes('launch')) {
    launchedCommands.push(command);
    if (!launch.passes) throw stopAtTmuxLaunch;
    launch.workerAlive = true;
  }
  if (command.includes('TMUX_BIN') || /\btmux\b/.test(command))
    return Promise.resolve({ exitCode: 0, stdout: `${slotId}:0.0\n`, stderr: '' });
  return realExec.execOnSlot(vars, command);
}

const realExec = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: { ...realExec, execOnSlot: handleSlotCommand },
});
const realCore = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: { ...realCore, execOnSlot: handleSlotCommand },
});

const hosted = await import('../tasks/hosted-task-init.js');
mock.module('../tasks/hosted-task-init.js', {
  namedExports: {
    ...hosted,
    initializeHostedTaskOnSlot: async (
      _slot: SlotVars,
      gatewayTaskDir: string,
      input: HostedTaskInput,
    ) => {
      const result = await taskInit({
        ...input.task,
        template: { sources: [], selection: input.template },
      });
      const receipt = retainTaskExecution(input.task.taskDir, {
        executable,
        packageRoot: distributionRoot,
        distributionRoot,
        bindingIdentity: null,
        inputs: [],
        selectedConfiguration: JSON.stringify({ identity: null, project }),
      });
      writeFileSync(
        path.join(input.task.taskDir, 'mark'),
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          'DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
          `exec '${receipt.resolvedExecutable.replace(/'/g, `'"'"'`)}' task mark "$DIR" "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      await cp(input.task.taskDir, gatewayTaskDir, { recursive: true });
      return result.executionTemplate;
    },
    verifyHostedTaskOnSlot: async (_slot: SlotVars, taskDir: string) => {
      try {
        verifyTaskExecutionProvenance(taskDir, null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code =
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? `${error.code}: `
            : '';
        throw new Error(`Retained task verification refused: ${code}${message}`, { cause: error });
      }
      verifiedDirs.push(taskDir);
    },
  },
});

const capabilities = await import('./declared-capabilities.js');
mock.module('./declared-capabilities.js', {
  namedExports: {
    ...capabilities,
    prepareDispatchRunCapabilities: async () => undefined,
  },
});
mock.module('../fleet/runtime-ready.js', {
  namedExports: { ensureRunRuntimeReady: async () => undefined },
});
mock.module('./worker-launch-preflight.js', {
  namedExports: {
    admitWorkerLaunch: async () => async () => undefined,
    WorkerLaunchInputsChangedError: class WorkerLaunchInputsChangedError extends Error {},
  },
});
const providers = await import('../runners/status-provider.js');
mock.module('../runners/status-provider.js', {
  namedExports: { ...providers, getRunnerStatusProvider: () => undefined },
});

after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function workerTaskDirFor(taskFile: string): string {
  return path.join(
    repo,
    'temp/tasks',
    path.basename(path.dirname(path.dirname(taskFile))),
    path.basename(path.dirname(taskFile)),
  );
}

/** Load the dispatch under test, once the caller's own `mock.module` calls are in place. */
export async function loadRealDispatch() {
  const realDispatch = await import('../methods/dispatch.js');
  const dispatchModule: string = '../methods/dispatch/execute.js?real-dispatch-cleaned-replay';
  const { dispatchExecute } = (await import(
    dispatchModule
  )) as typeof import('../methods/dispatch/execute.js');
  mock.module('../methods/dispatch.js', {
    namedExports: { ...realDispatch, dispatchExecute },
  });

  const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
  const { updateSlotStatusIf } = await import('../core/state.js');
  const { executeWriteTaskStep } = await import('./task-steps.js');
  const { executeDispatchStep, executePrepareStep } = await import('./dispatch-lifecycle-steps.js');

  async function createInitializedRun(
    t: TestContext,
    ticket: string,
    runner: 'scripted' | 'claude' = 'scripted',
  ) {
    const run = createRun({
      flowType: 'dev',
      project,
      ticketOrPr: ticket,
      slotId,
      mode: 'autonomous',
      runner,
      ...(runner === 'scripted' ? { scripted: { mode: 'scenario', scenario: 'success' } } : {}),
      branch: `feat/${ticket.toLowerCase()}`,
      prepareProfile: 'git-only',
      ticketData: {
        source: 'manual',
        title: `Task ${ticket}`,
        description: 'Real dispatch replay after cleaned slot',
        acceptanceCriteria: ['Dispatch verifies restored provenance and reaches launch'],
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
      },
    });
    updateRun(run.id, { summary: `Task ${ticket}` });
    t.after(async () => {
      if (getRun(run.id)) {
        updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
        await deleteRun(run.id);
      }
    });
    await updateSlotStatusIf(slotId, () => true, { current_run_id: run.id });
    await executeWriteTaskStep(run.id, getRun(run.id)!, {
      broadcastFn: () => undefined,
      stepPartialIO: new Map(),
    });
    await executePrepareStep(run.id, {
      activeMonitors: new Map(),
      broadcastFn: () => undefined,
      getRunFlags: () => ({ skipPrepare: true }),
      normalizeEvalReplayForTaskWrite: async (_id, current) => current,
      stepPartialIO: new Map(),
    });
    const current = getRun(run.id)!;
    return {
      run: current,
      taskFile: current.taskFile!,
      gatewayTaskDir: path.dirname(current.taskFile!),
      slotTaskDir: workerTaskDirFor(current.taskFile!),
    };
  }

  return { createInitializedRun, executeDispatchStep };
}
