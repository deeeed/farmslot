// A blind eval's `pre_worker_unlock` hook runs at dispatch: after the run's runtime is ready, before
// the worker launches, the same way whatever recipe libraries the worker gets.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import type { AgentContext, Run } from '@farmslot/protocol';

import '../../core/hermetic-git.test-support.js';

import type { SlotVars } from '../../core/config.js';

await import('../../runtime/mock-pty.test-support.js');
const root = mkdtempSync(path.join(os.tmpdir(), 'worker-runtime-'));
process.env.FARMSLOT_HOME = root;
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
after(() => rmSync(root, { recursive: true, force: true }));

const repo = path.join(root, 'checkout');
const support = path.join(root, 'support');
const record = path.join(root, 'record');
const projectFile = path.join(root, 'projects/worker-runtime/project.json');
mkdirSync(repo);
mkdirSync(path.join(root, 'pool'));
mkdirSync(path.dirname(projectFile), { recursive: true });
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], {
    encoding: 'utf8',
  }).trim();
git('init', '-q', '--initial-branch=main');
writeFileSync(path.join(repo, 'README.md'), 'base\n');
git('add', '.');
git('commit', '-qm', 'base');

const owners = await import('../../security/native-worker-owner.js');
mock.module('../../security/native-worker-owner.js', {
  namedExports: {
    ...owners,
    assertNativeRunOwner: () => {},
    resolveNativeWorkerOwner: () => 'owner',
  },
});
const core = await import('../../core/index.js');
const config = await import('../../core/config.js');
const execution = await import('../../core/exec.js');
const remote = await import('../../run-engine/remote-probes.js');
const providers = await import('../../runners/status-provider.js');
const capabilities = await import('../../run-engine/declared-capabilities.js');
const snapshots = await import('../../run-engine/diff-artifacts.js');
const nodeSupport = await import('../../node-support/ensure.js');
const nativeWorker = await import('../../runners/native/worker.js');
const trials = await import('../../evals/blind-trial.js');
const trialBrowser = await import('../../evals/blind-trial-browser.js');
const { makeVars } = await import('../../runners/test-fixtures.js');
const { createRun, deleteRun, getRun, persistRunNow, updateRun } =
  await import('../../runs/store.js');

const vars = makeVars({
  projectName: 'worker-runtime',
  platform: 'cli',
  repo,
  remoteRepo: repo,
});
writeFileSync(
  path.join(root, 'pool/fixture.json'),
  JSON.stringify({
    machine: vars.machine,
    project: vars.projectName,
    platform: 'cli',
    host: 'localhost',
    slots: [{ id: vars.slotId, repo, session: vars.session, resources: {} }],
  }),
);
/** What reached each boundary, in order. The hook's own line comes from the file it writes. */
const order: string[] = [];
const stop = new Error('Fixture stops at the recipe gate, before task copy and launch');

// Only commands for the checkout run; everything else on the slot fails as on an empty host.
const execOnSlot: typeof execution.execOnSlot = async (slot, command, options) =>
  command.includes(repo) && !command.includes('tmux')
    ? execution.execOnSlot(slot, command, options)
    : { stdout: '', stderr: '', exitCode: 1 };
mock.module('../../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async () => vars,
    resolveProjectRuntimeDir: async () => 'temp/farmslot',
  },
});
mock.module('../../core/exec.js', { namedExports: { ...execution, execOnSlot } });
mock.module('../../core/index.js', {
  namedExports: { ...core, loadSlotVars: async () => vars, execOnSlot },
});
mock.module('../../run-engine/remote-probes.js', {
  namedExports: { ...remote, probeRemotePath: async () => ({ ok: true }) },
});
mock.module('../../runners/status-provider.js', {
  namedExports: { ...providers, getRunnerStatusProvider: () => undefined },
});
mock.module('../../run-engine/diff-artifacts.js', {
  namedExports: { ...snapshots, captureWorktreeHeadSha: async () => git('rev-parse', 'HEAD') },
});
mock.module('../../run-engine/worker-launch-preflight.js', {
  namedExports: {
    admitWorkerLaunch: async () => async () => {},
    WorkerLaunchInputsChangedError: class WorkerLaunchInputsChangedError extends Error {},
  },
});
mock.module('../../node-support/ensure.js', {
  namedExports: {
    ...nodeSupport,
    ensureNodeSupportBundle: async () => ({
      supportDir: support,
      hash: null,
      published: false,
      paths: [],
    }),
  },
});
let bootFails = false;
mock.module('../../fleet/runtime-ready.js', {
  namedExports: {
    ensureRunRuntimeReady: async () => {
      order.push('runtime');
      if (bootFails) throw new Error('Metro did not start');
    },
  },
});
mock.module('../../run-engine/declared-capabilities.js', {
  namedExports: {
    ...capabilities,
    prepareDispatchRunCapabilities: async () => {
      order.push('recipe-gate');
      throw stop;
    },
    prepareRetainedRunCapabilities: async () => undefined,
  },
});
mock.module('../../evals/blind-trial.js', {
  namedExports: {
    ...trials,
    verifyBlindTrialForDispatch: async (
      _run: Run,
      retained: boolean,
      launch: { vars: SlotVars },
    ) => {
      assert.equal(retained, true);
      assert.equal(launch.vars, vars, 'the checkout dispatch captured');
      order.push('verify-after-unlock');
    },
  },
});
mock.module('../../evals/blind-trial-browser.js', {
  namedExports: {
    ...trialBrowser,
    verifyBlindTrialWorkerForDispatch: async () => void order.push('verify'),
  },
});
mock.module('../../runners/native/worker.js', {
  namedExports: {
    ...nativeWorker,
    retireNativeWorkersForSlot: async () => undefined,
    dispatchNativeWorker: async (input: { beforeFreshLaunch: () => Promise<void> }) => {
      await input.beforeFreshLaunch();
      order.push('launch');
      throw stop;
    },
  },
});
// Already loaded with the real boundaries by the imports above; load it again with the mocks.
const runtimeModule: string = './worker-runtime.js?worker-runtime';
mock.module('./worker-runtime.js', {
  namedExports: (await import(runtimeModule)) as typeof import('./worker-runtime.js'),
});
const modulePath: string = './execute.js?worker-runtime';
const { dispatchExecute } = (await import(modulePath)) as typeof import('./execute.js');

/** Every value that could tell two arms apart, and where the hook ran. */
const HOOK =
  `printf 'unlock|%s|%s|%s|%s\\n' "$PWD" "{{node_support_dir}}" "$FARMSLOT_FLOW_TYPE" ` +
  `"\${MM_HARNESS_LIBRARIES-}\${RECIPE_LIBRARY_SELECTION-}\${FARMSLOT_BLIND_TRIAL-}" >> '${record}'`;
const unlocked = `unlock|${repo}|${support}|dev|\n`;

const pendingNative: NonNullable<AgentContext['nativeSession']> = {
  sessionId: 'pending-session',
  ownerPrincipalId: 'owner',
  executionNodeId: 'local',
  leaseId: 'lease',
  commandId: 'command',
  stateDirectory: '/owned/state',
  safetyTier: 'sandboxed',
};

/** Dispatch through the real `dispatchExecute`; resolves to its error, for the order it reached. */
async function dispatch(
  t: TestContext,
  options: { hook?: string; libraries?: string[]; native?: 'new' | 'reserved' } = {},
): Promise<Error> {
  order.length = 0;
  rmSync(record, { force: true });
  writeFileSync(
    projectFile,
    JSON.stringify({
      name: vars.projectName,
      hooks: { pre_worker_unlock: options.hook ?? HOOK },
    }),
  );
  const task = path.join(root, 'TASK.md');
  writeFileSync(task, '# Worker: dev\n\n**Branch:** main\n');
  const run = createRun({
    flowType: 'dev',
    project: vars.projectName,
    ticketOrPr: 'TAT-460',
    slotId: vars.slotId,
    transport: options.native ? 'native' : 'tmux',
    mode: 'autonomous',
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
  if (options.native === 'reserved')
    updateRun(run.id, {
      agentContexts: [
        {
          id: `${run.id}:worker`,
          runId: run.id,
          slotId: vars.slotId,
          label: 'Worker',
          role: 'dev',
          status: 'working',
          runner: 'claude',
          nativeSession: pendingNative,
        },
      ],
    });
  if (options.libraries)
    updateRun(run.id, {
      engineState: {
        evalExperiment: {
          experimentId: 'e',
          experimentKey: 'k',
          experimentManifestPath: path.join(root, 'experiment.json'),
          packagePath: path.join(root, 'package.json'),
          candidateStrategyFingerprint: 'f',
          trialId: run.id,
          recipeLibraries: {
            requested: options.libraries,
            resolved: [],
            harnessLibraries: options.libraries.join(),
          },
          blind: {
            version: 1,
            baseSha: git('rev-parse', 'HEAD'),
            problemDigest: 'problem',
            referenceCommits: [],
            referencePatchId: 'reference',
            forbiddenInputs: [],
          },
        },
      },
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
  return dispatchExecute(
    {
      slotId: vars.slotId,
      runId: run.id,
      taskFile: task,
      runner: 'claude',
      model: 'opus',
      mode: 'autonomous',
      skipPrepare: true,
    },
    (_event, payload) => {
      if (
        payload &&
        typeof payload === 'object' &&
        'name' in payload &&
        payload.name === 'pre_worker_unlock'
      )
        order.push('unlock');
    },
  ).then(
    () => assert.fail('the fixture stops every dispatch'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      return error;
    },
  );
}
const recorded = () => (existsSync(record) ? readFileSync(record, 'utf8') : '');
/** The hook reports its start and its end. */
const UNLOCK = ['unlock', 'unlock'];

for (const libraries of [[], ['core']]) {
  test(`a tmux trial with recipeLibraries [${libraries}] unlocks between the runtime and the launch`, async (t) => {
    assert.equal(await dispatch(t, { libraries }), stop);
    assert.deepEqual(order, ['runtime', ...UNLOCK, 'recipe-gate']);
    assert.equal(recorded().replace('/private', ''), unlocked);
  });
}

test('a native trial unlocks once, right before its host starts the worker', async (t) => {
  assert.equal(await dispatch(t, { libraries: [], native: 'new' }), stop);
  assert.deepEqual(order, ['runtime', 'recipe-gate']);
  const error = await dispatch(t, { libraries: [], native: 'reserved' });
  assert.deepEqual(
    order,
    ['verify', 'runtime', ...UNLOCK, 'verify-after-unlock', 'launch'],
    error.message,
  );
  assert.equal(recorded().replace('/private', ''), unlocked);
});

test('a run outside a blind eval ignores the hook', async (t) => {
  assert.equal(await dispatch(t), stop);
  assert.deepEqual(order, ['runtime', 'recipe-gate']);
  assert.equal(recorded(), '');
});

test('a locked app, a stopped runtime or an edited checkout stops the launch', async (t) => {
  const locked = await dispatch(t, { libraries: [], hook: 'echo still locked; exit 3' });
  assert.match(locked.message, /Pre-worker unlock failed: unlock hook exited 3: still locked/);
  assert.ok(!order.includes('recipe-gate'));

  t.after(() => git('checkout', '-q', '--', '.'));
  const edited = await dispatch(t, { libraries: [], hook: 'echo edited >> README.md' });
  assert.match(edited.message, /pre_worker_unlock hook must leave .* it changed README\.md/);
  assert.ok(!order.includes('recipe-gate'));

  bootFails = true;
  t.after(() => {
    bootFails = false;
  });
  const stopped = await dispatch(t, { libraries: [] });
  assert.match(stopped.message, /Metro did not start/);
  assert.deepEqual(order, ['runtime']);
});
