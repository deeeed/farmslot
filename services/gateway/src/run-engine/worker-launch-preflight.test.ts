import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isRecord, type Run, type RunStep } from '@farmslot/protocol';

import type { ProjectVars } from '../core/config.js';
import { NodeStdinUnsupportedError } from '../fleet/node-exec-options.js';
import { gatewayPeerVersions } from '../fleet/peer-versions.js';
import { makeVars } from '../runners/test-fixtures.js';

import { workerEnvironmentCommand } from './worker-environment-command.js';
import type { ToolchainObservation } from './worker-toolchain-preflight.js';

await import('../runtime/mock-pty.test-support.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'launch-binding-'));
process.env.FARMSLOT_HOME = root;
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
after(() => rm(root, { recursive: true, force: true }));
const checkout = path.join(root, 'checkout');
const configuredPath = path.join(root, 'configured-checkout');
await mkdir(checkout);
await symlink(checkout, configuredPath);
const vars = makeVars({ remoteRepo: configuredPath });
const project: ProjectVars = {
  projectName: vars.projectName,
  projectConfig: path.join(root, 'project.json'),
  projectFixturesDir: path.join(root, 'fixtures'),
  projectTemplatesDir: path.join(root, 'templates'),
  projectJson: {},
  runtimeDir: 'temp/farmslot',
  artifactDir: 'artifacts',
};
const workerEnvironmentScript = fileURLToPath(
  new URL('../../../../packages/agent-runtime/scripts/native-worker-env.cjs', import.meta.url),
);
const { nativeWorkerProcessEnvironment, projectToolsFirst } = createRequire(import.meta.url)(
  workerEnvironmentScript,
) as {
  nativeWorkerProcessEnvironment(
    environment: { set: Record<string, string>; unset: string[] },
    base: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv;
  projectToolsFirst(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
};
const config = await import('../core/config.js');
const state = await import('../core/state.js');
const execution = await import('../core/exec.js');
const runtimeScript = await import('../tasks/agent-runtime-script.js');
const store = await import('../runs/store.js');
const capabilities = await import('../runtime-capabilities/registry-handle.js');
const preflight = await import('./worker-preflight.js');
const { RUNNER_OBSERVABILITY_BUNDLE_HASH } = await import('../runners/runner-observability.js');
let legacySourceReceipt = false;
let sourceFailures = 0;
let taskVerified = false;
let stdinUnsupported = false;
let helperUnavailable = false;
let observedBundleHash: string | undefined;
let retryWaits = 0;
let selectedVars = vars;
const commands: string[] = [];
/** What each command was given on stdin, index-aligned with `commands`. */
const inputs: (string | undefined)[] = [];
let currentRun: Run | undefined;
let observedToolchain: ToolchainObservation | undefined;
let nodeFailed: Record<string, unknown> | undefined;
let duringSlotRead: (() => void) | undefined;
beforeEach(() => {
  legacySourceReceipt = false;
  sourceFailures = 0;
  taskVerified = false;
  stdinUnsupported = false;
  helperUnavailable = false;
  observedBundleHash = undefined;
  retryWaits = 0;
  selectedVars = vars;
  currentRun = undefined;
  observedToolchain = undefined;
  nodeFailed = undefined;
  duringSlotRead = undefined;
  commands.length = 0;
  inputs.length = 0;
});
function runFixture(): Run {
  return {
    id: 'preflight-run',
    familyId: 'preflight-family',
    project: vars.projectName,
    flowType: 'dev',
    mode: 'interactive',
    lane: 'production',
    status: 'dispatching',
    slotId: vars.slotId,
    ticketOrPr: 'fixture',
    branch: null,
    taskFile: null,
    createdAt: '2026-10-27T00:00:00.000Z',
    updatedAt: '2026-10-27T00:00:00.000Z',
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'scripted', model: 'scripted' },
    steps: [
      {
        name: 'dispatch',
        status: 'running',
        outputs: {
          retainedOutput: true,
          subSteps: [{ name: 'earlier', outcome: 'ok', durationMs: 1 }],
        },
      },
    ],
  };
}
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async () => selectedVars,
    loadProjectVars: async () => project,
  },
});
mock.module('../core/state.js', {
  namedExports: {
    ...state,
    readSlotRow: async () => {
      duringSlotRead?.();
      return null;
    },
  },
});
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: () => currentRun,
    updateRunStep: (_id: string, name: string, patch: Partial<RunStep>) => {
      assert(currentRun);
      const step = currentRun.steps.find((entry) => entry.name === name);
      assert(step);
      Object.assign(step, patch);
      return currentRun;
    },
  },
});
mock.module('../runtime-capabilities/registry-handle.js', {
  namedExports: { ...capabilities, runtimeCapabilityStatus: async () => ({ leases: [] }) },
});
mock.module('./worker-preflight.js', {
  namedExports: {
    ...preflight,
    runLaunchPreflight: (
      probes: readonly import('./worker-preflight.js').LaunchProbe[],
      options: import('./worker-preflight.js').LaunchPreflightOptions,
    ) =>
      preflight.runLaunchPreflight(probes, {
        ...options,
        wait: async () => {
          retryWaits++;
        },
      }),
  },
});
mock.module('../tasks/agent-runtime-script.js', {
  namedExports: {
    ...runtimeScript,
    agentRuntimeScriptForSlot: async (_vars: unknown, filename: string) => {
      if (helperUnavailable) throw new Error('runtime helper unavailable');
      return filename === 'native-worker-env.cjs'
        ? workerEnvironmentScript
        : '/fixture/scripts/task-init-cli.mjs';
    },
  },
});
mock.module('../core/exec.js', {
  namedExports: {
    ...execution,
    execOnSlot: async (_vars: unknown, command: string, options?: { stdin?: string }) => {
      commands.push(command);
      inputs.push(options?.stdin);
      if (stdinUnsupported)
        throw new NodeStdinUnsupportedError(
          'UNSUPPORTED_OPERATION',
          'fixture node needs an update',
        );
      if (!command.includes('nodeMissing') && sourceFailures-- > 0)
        return { exitCode: 255, stderr: 'temporary transport failure', stdout: '' };
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify(
          command.includes('nodeMissing')
            ? ((nodeFailed && { nodeFailed }) ??
                // Only the full probe asks the package manager and reads version declarations.
                (command.includes('corepackEnv') ? observedToolchain : undefined) ?? {
                  packageManager: null,
                  requirements: [],
                  tools: {
                    node: { version: '24.22.1' },
                    packageManager: {},
                    packageManagerNode: {},
                    ruby: {},
                  },
                })
            : {
                status: legacySourceReceipt ? 'unverified' : 'verified',
                ...(legacySourceReceipt ? { retry: false } : {}),
                runnerObservabilityHash: observedBundleHash,
                ...(taskVerified ? { taskVerified } : {}),
                detail: 'fixture retained inputs match',
                peerVersions: gatewayPeerVersions,
              },
        ),
      };
    },
  },
});
const modulePath: string = './worker-launch-preflight.js?binding-regression';
const {
  admitWorkerLaunch,
  WorkerLaunchInputsChangedError,
}: typeof import('./worker-launch-preflight.js') = await import(modulePath);

test('native realpath-normalized checkout admits and still fences a later config change', async () => {
  const nativeVars = { ...vars, remoteRepo: await realpath(configuredPath) };
  assert.notEqual(nativeVars.remoteRepo, configuredPath);
  const fence = await admitWorkerLaunch({
    vars: nativeVars,
    projectVars: project,
    environment: { set: { PREFLIGHT_FIXTURE: 'native' }, unset: [] },
  });
  await fence();
  assert.equal(commands.length, 2);
  assert.ok(commands.every((command) => command.includes(nativeVars.remoteRepo)));
  selectedVars = { ...vars, remoteRepo: path.join(root, 'other-checkout') };
  await assert.rejects(
    fence(),
    (error) =>
      error instanceof WorkerLaunchInputsChangedError &&
      /Worker launch inputs changed during preflight/.test(error.message),
  );
});

test('a native launch probe resolves the same Node as the native worker environment (F318)', async (t) => {
  const nativeVars = { ...vars, remoteRepo: await realpath(configuredPath) };
  await (
    await admitWorkerLaunch({
      vars: nativeVars,
      projectVars: project,
      environment: { set: { PREFLIGHT_FIXTURE: 'native' }, unset: [] },
    })
  )();
  const probe = commands.find((command) => command.includes('nodeMissing'));
  assert.ok(probe);
  // A host like macpro: Homebrew's node first on PATH, the project's Node behind asdf's shims.
  // Homebrew's node may run the environment helper; the probe itself must not reach it.
  const home = await mkdtemp(path.join(os.tmpdir(), 'native-toolchain-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const brew = path.join(home, 'homebrew-bin');
  const shims = path.join(home, '.asdf', 'shims');
  await mkdir(brew);
  await mkdir(shims, { recursive: true });
  await writeFile(
    path.join(brew, 'node'),
    `#!/bin/sh\ncase "$*" in *native-worker-env.cjs*) exec ${process.execPath} "$@";; esac\necho homebrew node answered >&2\nexit 97\n`,
  );
  await writeFile(path.join(shims, 'node'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`);
  await chmod(path.join(brew, 'node'), 0o755);
  await chmod(path.join(shims, 'node'), 0o755);
  const host = { HOME: home, PATH: `${brew}:/usr/bin:/bin` };
  // The worker's final environment, as the native host builds it: the runner's own directory
  // (here one holding the Node it was installed with) ahead of PATH, then project tools first.
  const runnerDirectory = path.join(home, 'runner-bin');
  await mkdir(runnerDirectory);
  await writeFile(path.join(runnerDirectory, 'node'), '#!/bin/sh\nexit 98\n');
  await chmod(path.join(runnerDirectory, 'node'), 0o755);
  const workerEnvironment = nativeWorkerProcessEnvironment({ set: {}, unset: [] }, host);
  const worker = spawnSync('/bin/sh', ['-c', 'command -v node'], {
    env: projectToolsFirst({
      ...workerEnvironment,
      PATH: `${runnerDirectory}:${workerEnvironment.PATH}`,
    }),
    encoding: 'utf8',
  });
  assert.equal(worker.stdout.trim(), path.join(shims, 'node'));
  const result = spawnSync('/bin/sh', ['-c', probe], {
    env: host,
    input: inputs[commands.indexOf(probe)],
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).tools.node.version, process.version);
});

test('native probe bootstrap applies the worker alias policy before resolving partial Node', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'native-partial-node-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'checkout');
  const shims = path.join(home, '.asdf', 'shims');
  await mkdir(repo);
  await mkdir(shims, { recursive: true });
  await writeFile(path.join(repo, '.nvmrc'), 'v22');
  await writeFile(
    path.join(shims, 'node'),
    `#!/bin/sh
[ "$(cat .nvmrc)" = v22 ] || exit 99
[ "$ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY" = latest_installed ] || exit 126
[ -z "\${ASDF_NODEJS_VERSION+x}" ] || exit 125
[ "$PROBE_NOTE" = "space'quote" ] || exit 124
exec ${process.execPath} "$@"
`,
  );
  await chmod(path.join(shims, 'node'), 0o755);
  selectedVars = { ...vars, remoteRepo: repo };
  const environment = {
    set: {
      ASDF_DATA_DIR: path.join(home, '.asdf'),
      ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY: 'latest_installed',
      PROBE_NOTE: "space'quote",
    },
    unset: ['ASDF_NODEJS_VERSION'],
  };
  await (
    await admitWorkerLaunch({ vars: selectedVars, projectVars: project, environment })
  )();
  const probe = commands.find((command) => command.includes('nodeMissing'));
  assert.ok(probe);
  const host = { PATH: `${shims}:/usr/bin:/bin`, ASDF_NODEJS_VERSION: 'stale-host-version' };
  const worker = spawnSync('/bin/sh', ['-c', 'node -p process.version'], {
    cwd: repo,
    env: nativeWorkerProcessEnvironment(environment, host),
    encoding: 'utf8',
  });
  assert.equal(worker.status, 0, worker.stderr);
  const observed = spawnSync('/bin/sh', ['-c', probe], {
    cwd: repo,
    env: host,
    input: inputs[commands.indexOf(probe)],
    encoding: 'utf8',
  });
  assert.equal(observed.status, 0, observed.stderr);
  assert.equal(JSON.parse(observed.stdout).tools.node.version, worker.stdout.trim());
});

test('the native worker environment wrapper keeps a probe output, status and missing Node', () => {
  const run = (environment: { set: Record<string, string>; unset: string[] }, body: string) => {
    const shell = workerEnvironmentCommand(workerEnvironmentScript, environment, body);
    return spawnSync('/bin/sh', ['-c', shell.command], {
      env: { ...process.env, FARMSLOT_NODE_BIN: process.execPath },
      input: shell.stdin,
      encoding: 'utf8',
    });
  };
  const failed = run({ set: {}, unset: [] }, 'printf probe-output; exit 3');
  assert.equal(failed.stdout, 'probe-output');
  assert.equal(failed.status, 3);
  // A launch whose PATH holds no Node reaches the toolchain probe's own report.
  const missing = run(
    { set: { PATH: '/nonexistent', HOME: '/nonexistent' }, unset: ['ASDF_DATA_DIR'] },
    "command -v node >/dev/null 2>&1 && echo found || printf '%s' '{\"nodeMissing\":true}'",
  );
  assert.deepEqual(JSON.parse(missing.stdout), { nodeMissing: true });
  // A worker variable may share a name with the wrapper's own shell variable.
  const show = 'printf %s "${_fs_env-absent}"';
  assert.equal(run({ set: { _fs_env: 'mine' }, unset: [] }, show).stdout, 'mine');
  assert.equal(run({ set: {}, unset: ['_fs_env'] }, show).stdout, 'absent');
});

test('a node that cannot take stdin leaves launch checks unverified without a retry wait', async () => {
  stdinUnsupported = true;
  const recorded: string[] = [];
  await admitWorkerLaunch({
    vars,
    projectVars: project,
    environment: { set: {}, unset: [] },
    record: (name, detail) => recorded.push(`${name} ${detail}`),
  });
  assert.equal(commands.length, 2);
  assert.equal(retryWaits, 0);
  for (const probe of ['code', 'toolchain'])
    assert.ok(
      recorded.some((row) =>
        new RegExp(`preflight-${probe} .*unverified: fixture node needs an update`).test(row),
      ),
    );
});

test('a native launch probe receives its environment without any process argv showing it', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'native-probe-argv-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  // Quotes and a newline prove the stdin framing keeps the value intact.
  const canary = `canary-${randomUUID()}'"\n$(false)`;
  const marker = canary.slice(0, 43);
  const node = path.join(home, 'node');
  // The probe's own Node: it checks every process while the whole command tree is alive, and
  // records only what it concluded, never the listing.
  await writeFile(
    node,
    `#!${process.execPath}
const {execFileSync,spawnSync}=require('node:child_process');
const secret=process.env.PROBE_SECRET;
const processes=execFileSync('/bin/ps',['-axww','-o','args='],{encoding:'utf8',maxBuffer:16*1024*1024});
require('node:fs').writeFileSync(${JSON.stringify(path.join(home, 'seen.json'))},JSON.stringify({secret,leaked:processes.includes(secret.slice(0,43)),listed:processes.includes('nativeWorkerProcessEnvironment')}));
process.exit(spawnSync(process.execPath,process.argv.slice(2),{stdio:'inherit'}).status??1);
`,
  );
  await chmod(node, 0o755);
  await (
    await admitWorkerLaunch({
      vars,
      projectVars: project,
      environment: {
        set: { PROBE_SECRET: canary, PATH: `${home}:/usr/bin:/bin`, ASDF_DATA_DIR: home },
        unset: [],
      },
    })
  )();
  assert.equal(commands.length, 2);
  for (const command of commands) assert.equal(command.includes(marker), false);
  const probe = commands.findIndex((command) => command.includes('nodeMissing'));
  const result = await execution.execOnSlot(
    makeVars({ remoteRepo: checkout, host: 'localhost' }),
    commands[probe],
    { stdin: inputs[probe], timeout: 10_000 },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  // `listed`: the listing covers the bootstrap, so the absence of a leak is meaningful.
  assert.deepEqual(JSON.parse(await readFile(path.join(home, 'seen.json'), 'utf8')), {
    secret: canary,
    leaked: false,
    listed: true,
  });
});

test('a returned relaunch fence rejects cancellation during its last asynchronous read', async () => {
  currentRun = runFixture();
  const fence = await admitWorkerLaunch({
    runId: currentRun.id,
    vars,
    projectVars: project,
    wrapCommand: (command) => command,
  });
  duringSlotRead = () => {
    assert(currentRun);
    currentRun.status = 'cancelled';
  };
  await assert.rejects(fence(), /preflight was superseded/);
});

test('native recovery and fix relaunch outcomes survive transient detail clearing without a collector', async () => {
  currentRun = runFixture();
  currentRun.steps[0].status = 'done';
  currentRun.steps.push({ name: 'watch-worker', status: 'running' });
  await admitWorkerLaunch({
    runId: currentRun.id,
    vars: { ...vars, remoteRepo: await realpath(configuredPath) },
    projectVars: project,
    wrapCommand: (command) => command,
  });
  const step = currentRun.steps[0];
  // The watch owner replaces its own outputs when it completes.
  Object.assign(currentRun.steps[1], { status: 'done', detail: undefined, outputs: {} });
  assert.equal(step.outputs?.retainedOutput, true);
  const rows = step.outputs?.subSteps;
  assert(Array.isArray(rows));
  assert.equal(rows.length, 4);
  for (const name of ['code', 'toolchain', 'leftovers']) {
    const row: unknown = rows.find(
      (entry: unknown) => isRecord(entry) && entry.name === `preflight-${name}`,
    );
    assert(isRecord(row));
    assert.equal(row.outcome, name === 'toolchain' ? 'skipped' : 'ok');
    assert.match(String(row.detail), /attempts=1/);
  }
});

test('only the initial pr-complete dispatch defers the old branch Node pin', async () => {
  observedToolchain = {
    packageManager: null,
    requirements: [
      { tool: 'node', range: '24.16.0', source: '.nvmrc' },
      { tool: 'node', range: '^24.16.0', source: 'package.json engines.node' },
      { tool: 'node', range: '24.22.1', source: '.tool-versions' },
    ],
    tools: { node: { version: '24.22.1' }, packageManager: {}, packageManagerNode: {}, ruby: {} },
  };
  currentRun = runFixture();
  currentRun.flowType = 'pr-complete';
  const input = {
    runId: currentRun.id,
    vars,
    projectVars: project,
    wrapCommand: (command: string) => command,
    record: () => {},
  };
  await (
    await admitWorkerLaunch(input)
  )();
  currentRun.flowType = 'dev';
  await assert.rejects(admitWorkerLaunch(input), /expected 24.16.0 from \.nvmrc/);
  currentRun.flowType = 'pr-complete';
  currentRun.status = 'fixing';
  await assert.rejects(admitWorkerLaunch(input), /expected 24.16.0 from \.nvmrc/);
});

test('a blind review launches without installed dependencies; another blind trial does not', async () => {
  // What `yarn node` reports in a checkout whose dependencies prepare did not install.
  observedToolchain = {
    packageManager: 'yarn',
    requirements: [{ tool: 'node', range: '24.22.1', source: '.nvmrc' }],
    tools: {
      node: { version: '24.22.1' },
      packageManager: { version: '4.14.1' },
      packageManagerNode: { unavailable: 'probe exited 1', exitCode: 1 },
      ruby: {},
    },
  };
  const sha = 'a'.repeat(40);
  const source = { baseSha: sha, headSha: sha, treeSha: sha, diffSha256: 'b'.repeat(64) };
  const launch = async (review: boolean) => {
    currentRun = runFixture();
    currentRun.engineState = {
      evalExperiment: {
        experimentId: 'fixture',
        experimentKey: 'fixture',
        experimentManifestPath: '/fixture/experiment.json',
        packagePath: '/fixture/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'fixture',
        blind: {
          version: 1,
          baseSha: sha,
          problemDigest: 'digest',
          referenceCommits: [],
          referencePatchId: 'patch',
          forbiddenInputs: [],
          ...(review ? { reviewInput: { version: 1, source } } : {}),
        },
      },
    };
    await admitWorkerLaunch({ runId: currentRun.id, vars, projectVars: project });
  };
  await launch(true);
  await assert.rejects(launch(false), /yarnNode exited 1/);
});

test('a pinned Node that cannot start refuses a gated launch and is only reported elsewhere', async () => {
  const launch = (flowType: Run['flowType'], status: Run['status'] = 'dispatching') => {
    nodeFailed = {
      exitCode: 126,
      error: 'No version is set for command node',
      pin: 'v26.15.1',
      source: '.nvmrc',
    };
    currentRun = { ...runFixture(), flowType, status };
    return admitWorkerLaunch({ runId: currentRun.id, vars, projectVars: project });
  };
  for (const flowType of ['dev', 'fix-bug'] as const)
    await assert.rejects(launch(flowType), /toolchain: .* cannot start Node v26\.15\.1 pinned by/);
  // A branch update may still replace its pin, and a review leaves no prepared work to lose.
  for (const flowType of ['pr-complete', 'review-pr'] as const) await launch(flowType);
  // A relaunch for review fixes keeps the work the run already has.
  await launch('dev', 'fixing');
});

test('a native probe reports a project Node that cannot start instead of dying on it', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'native-broken-node-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'checkout');
  const shims = path.join(home, '.asdf', 'shims');
  await mkdir(repo);
  await mkdir(shims, { recursive: true });
  await writeFile(path.join(repo, '.nvmrc'), 'v26.15.1\n');
  await writeFile(
    path.join(shims, 'node'),
    "#!/bin/sh\necho 'No version is set for command node' >&2\nexit 126\n",
  );
  await chmod(path.join(shims, 'node'), 0o755);
  selectedVars = { ...vars, remoteRepo: repo };
  await (
    await admitWorkerLaunch({
      vars: selectedVars,
      projectVars: project,
      environment: { set: {}, unset: [] },
    })
  )();
  const probe = commands.find((command) => command.includes('nodeMissing'));
  assert.ok(probe);
  // The host's own PATH may put the shims first too; the farm's Node still runs the helper.
  const result = spawnSync('/bin/sh', ['-c', probe], {
    env: { HOME: home, PATH: `${shims}:/usr/bin:/bin`, FARMSLOT_NODE_BIN: process.execPath },
    input: inputs[commands.indexOf(probe)],
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).nodeFailed, {
    exitCode: 126,
    error: 'No version is set for command node',
    pin: 'v26.15.1',
    source: '.nvmrc',
  });
});

test('a hook worker refuses a source probe that supplied no bundle hash', async () => {
  currentRun = runFixture();
  currentRun.metrics.runner = 'pi';
  await assert.rejects(
    admitWorkerLaunch({ runId: currentRun.id, vars, projectVars: project }),
    /RUNNER_OBSERVABILITY_BUNDLE_MISMATCH/,
  );
});

test('a hook launch retries transport failures and admits only the observed bundle', async () => {
  currentRun = runFixture();
  currentRun.metrics.runner = 'pi';
  sourceFailures = 1;
  observedBundleHash = RUNNER_OBSERVABILITY_BUNDLE_HASH;
  await admitWorkerLaunch({
    runId: currentRun.id,
    vars,
    projectVars: project,
    supportDir: '/fixture/current-bundle',
  });
  assert.equal(retryWaits, 1);
  assert.equal(commands.filter((command) => !command.includes('nodeMissing')).length, 2);
});

test('a hook launch refuses when runtime helper resolution stays unavailable', async () => {
  currentRun = runFixture();
  currentRun.metrics.runner = 'pi';
  helperUnavailable = true;
  await assert.rejects(
    admitWorkerLaunch({
      runId: currentRun.id,
      vars,
      projectVars: project,
      supportDir: '/fixture/current-bundle',
    }),
    /runtime helper unavailable/,
  );
  assert.equal(retryWaits, 1);
  assert.equal(commands.length, 0);
});

test('a verified hook identity preserves the legacy receipt policy', async () => {
  currentRun = runFixture();
  currentRun.metrics.runner = 'pi';
  observedBundleHash = RUNNER_OBSERVABILITY_BUNDLE_HASH;
  legacySourceReceipt = true;
  await admitWorkerLaunch({
    runId: currentRun.id,
    vars,
    projectVars: project,
    supportDir: '/fixture/current-bundle',
  });
  assert.equal(retryWaits, 0);
});

test('a launch that still owes its task verification runs it unless the code probe already did', async () => {
  let verifications = 0;
  const admit = (verifyTask: () => Promise<void>) =>
    admitWorkerLaunch({ vars, projectVars: project, verifyTask });
  const count = async () => {
    verifications++;
  };
  taskVerified = true;
  await admit(count);
  assert.equal(verifications, 0, 'the probe hashed the pin already');
  taskVerified = false;
  await admit(count);
  assert.equal(verifications, 1, 'a verified probe that names no task check is not enough');

  // Every way the probe can end without that check still refuses a pin that fails it.
  const refuse = async () => {
    throw new Error('Retained task verification refused: TASK_INPUT_CHANGED');
  };
  for (const unproven of [
    () => (sourceFailures = 2),
    () => (legacySourceReceipt = true),
    () => (stdinUnsupported = true),
  ]) {
    unproven();
    await assert.rejects(admit(refuse), /TASK_INPUT_CHANGED/);
    sourceFailures = 0;
    legacySourceReceipt = stdinUnsupported = false;
  }
});
