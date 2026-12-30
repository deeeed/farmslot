// `recipeLibraries` on eval.trial.start changes one variable: the recipe libraries the worker's
// task pins and its RECIPE_LIBRARY_PATH names. Real trial start, task writer, node-side project
// binding, task-init and package finalizer; only the slot transport is a local call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { taskInit } from '@farmslot/agent-runtime';
import type { EvalTrialStartParams, Principal, Run } from '@farmslot/protocol';
import { projectTaskExecution, withProjectRecipeHost } from '@farmslot/recipe-cli/harness';

import { makeEvalResultPackage } from '../run-engine/test-fixtures.js';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'eval-recipe-libraries-')));
const project = 'eval-library-farm';
const slotId = 'eval-library-slot';
const worker = path.join(root, 'worker');
const pack = path.join(root, 'projects', project);
const installed = path.join(root, 'installed');
const provider = path.join(root, 'provider');
const libraryRoots = { assets: path.join(root, 'assets'), perps: path.join(root, 'perps') };
// Declared only in its domain's RECIPE_LIBRARY_PATH, which also gives `core` a checkout.
const notesRoot = path.join(root, 'notes');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: root,
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  EVAL_LIBRARY_PROVIDER_ROOT: provider,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'eval-library-owner',
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
delete process.env.RECIPE_LIBRARY_PATH;
after(() => rm(root, { recursive: true, force: true }));

function put(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
function commitRepo(dir: string, file: string, content: string): string {
  put(path.join(dir, file), content);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
  return git('rev-parse', 'HEAD');
}

const baseSha = commitRepo(worker, 'src/value.ts', 'old\n');
const revisions = {
  assets: commitRepo(libraryRoots.assets, 'recipes/send.md', 'assets recipe\n'),
  perps: commitRepo(libraryRoots.perps, 'recipes/trade.md', 'perps recipe\n'),
};
const notesRevision = commitRepo(notesRoot, 'recipes/note.md', 'notes recipe\n');
const domainEnv = (name: 'assets' | 'perps') => ({
  set: {
    SKILL_DOMAINS: `${name},agentic`,
    MM_HARNESS_DOMAIN: name,
    MM_HARNESS_LIBRARIES: `core,${name}`,
    RECIPE_LIBRARY_PATH: `${name}=${libraryRoots[name]}`,
  },
});
const projectJson = {
  name: project,
  repoUrl: '',
  task_dir: 'tasks',
  paths: { runtimeDir: 'runtime', artifactDir: 'tasks' },
  hooks: {},
  execution_templates: { sources: [] },
  command_env: {
    domains: {
      assets: domainEnv('assets'),
      perps: domainEnv('perps'),
      notes: {
        set: {
          MM_HARNESS_LIBRARIES: 'core,notes',
          RECIPE_LIBRARY_PATH: `notes=${notesRoot}:core=${libraryRoots.perps}`,
        },
      },
    },
  },
  recipe: {
    adapter: 'headless',
    provider: { module: 'provider.mjs', root: { env: 'EVAL_LIBRARY_PROVIDER_ROOT' } },
    libraries: (['assets', 'perps'] as const).map((name) => ({
      name,
      owner: name,
      source: libraryRoots[name],
      revision: revisions[name],
      domains: [name],
    })),
  },
};
put(path.join(pack, 'project.json'), JSON.stringify(projectJson));
put(
  path.join(provider, 'package.json'),
  JSON.stringify({ private: true, type: 'module', files: ['provider.mjs'] }),
);
put(
  path.join(provider, 'provider.mjs'),
  `export const createProvider = () => ({
    runtime: { id: 'headless', sdkVersion: 1, headless: true,
      runtimeStatus: async () => ({ decision: 'ready', reasons: [] }), resolveSlotPorts() {},
      logSources: () => [], appLogSource: () => null, devServer: {}, hints: {}, runtimeContext: {},
      harness: { verify: async () => ({ ok: true }) },
      launch: async () => { throw new Error('unexpected launch'); },
      actions: { manifestPath: () => '', semantic: [], cdpTarget: { transport: 'none' } } },
    commandOptions: { task: { stepGates: [] } },
  });\n`,
);
put(
  path.join(pack, 'templates/worker/fix-bug.md'),
  '---\nplatforms: [cli]\n---\n# Fix the bug\n\nDOMAIN: {{DOMAIN}}\n\n- [ ] 1. Reproduce.\n- [ ] 2. Fix it.\n',
);
put(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: 'local',
    host: 'localhost',
    project,
    platform: 'cli',
    slots: [{ id: slotId, repo: worker, session: slotId }],
  }),
);
put(path.join(installed, 'package.json'), '{"name":"@farmslot/cli","version":"1.0.0"}');
put(path.join(installed, 'farmslot'), '#!/usr/bin/env node\n');

await import('../runtime/mock-pty.test-support.js');
const { retainTaskExecution } =
  await import('../../../../packages/agent-runtime/src/task-init/execution-provenance.js');
const store = await import('../runs/store.js');
// The last command a relaunch hands to tmux.
let respawned = '';
const tmux = await import('../core/tmux.js');
const respawn = async (_vars: unknown, _target: string, command: string) => {
  respawned = command;
};
mock.module('../core/tmux.js', {
  namedExports: {
    ...tmux,
    respawnTmuxPaneWithCommand: respawn,
    respawnTmuxWindowWithCommand: respawn,
  },
});
const support = await import('../node-support/ensure.js');
mock.module('../node-support/ensure.js', {
  namedExports: { ...support, ensureNodeSupportBundle: async () => undefined },
});
const hosted = await import('../tasks/hosted-task-init.js');
const initialize: typeof hosted.initializeHostedTaskOnSlot = async (_slot, directory, input) => {
  const execution = await withProjectRecipeHost(
    {
      command: 'task',
      cwd: worker,
      tokens: ['--project', project],
      projects: [{ root: pack, config: projectJson }],
      domain: input.task.domain,
      // As the node's `internal task-init` does.
      ...(input.recipeLibraries && {
        recipeLibraries: input.recipeLibraries.names,
        load: { env: { ...process.env, RECIPE_LIBRARY_PATH: input.recipeLibraries.path } },
      }),
    },
    (host) =>
      projectTaskExecution(host, {
        executable: path.join(installed, 'farmslot'),
        packageRoot: installed,
        distributionRoot: installed,
      }),
  );
  const { executionTemplate } = await taskInit({
    ...input.task,
    template: { sources: [], selection: input.template },
  });
  await retainTaskExecution(input.task.taskDir, execution);
  await cp(input.task.taskDir, directory, { recursive: true });
  return executionTemplate;
};
mock.module('../tasks/hosted-task-init.js', {
  namedExports: {
    ...hosted,
    initializeHostedTaskOnSlot: initialize,
    syncHostedTaskSidecars: async () => {},
  },
});
const writerModule: string = '../tasks/writer.js?eval-recipe-libraries';
const { initializeWrittenTask, writeTaskFile }: typeof import('../tasks/writer.js') = await import(
  writerModule
);
const { finalizeEvalResultPackageForRun, writeEvalExperimentManifest, writeResultPackageManifest } =
  await import('../evals/package-store.js');
const { assertTrialLibrariesBound, trialLibraryBindings, relaunchShellPrefix } =
  await import('../evals/trial-recipe-libraries.js');
const { loadProjectVars, loadSlotVars } = await import('../core/config.js');
const { captureRunEpisode } = await import('../run-completion/run-episode.js');
const { projectCommandEnvOptions, resolveProjectCommandEnv } =
  await import('../core/project-env.js');
const { boundTaskLibraries, pinnedTaskLibraries } = await import('../tasks/pinned-libraries.js');
const { blindNativeRole, blindTrialWorkerBoundary, gitSpec, withBlindTrialBoundary } =
  await import('../evals/blind-git.js');
const { blindNativeLaunch } = await import('../evals/blind-native-worker.js');
const { blindLaunchEnvironment, wrapWorkerShellCommand } =
  await import('../runners/launch-command.js');
const { respawnRetained } = await import('../runners/session-reactivation-options.js');
const { launchColdContinuationWorker } = await import('../machine-parking/cold-continuation.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { evalTrialStart } = await import('./eval.js');

const evalRoot = path.join(root, 'eval', 'case');
const experimentManifestPath = path.join(evalRoot, 'experiment-manifest.json');
{
  const headSha = 'e'.repeat(40);
  const source = { kind: 'git-ref' as const, repository: 'owner/repo', ref: headSha, baseSha };
  const referencePackagePath = path.join(evalRoot, 'reference.result-package.json');
  put(
    path.join(evalRoot, 'reference.diff'),
    'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+reference\n',
  );
  const reference = await writeResultPackageManifest(
    referencePackagePath,
    makeEvalResultPackage({
      project,
      role: 'reference',
      taskProfile: 'fix-bug',
      source,
      baseline: { source: 'local-git', baseSha, capturedAt: 'now' },
      head: { source: 'local-git', headSha, capturedAt: 'now' },
      diff: {
        source: 'artifact',
        available: true,
        kind: 'contribution',
        baseSha,
        headSha,
        files: 1,
        additions: 1,
        deletions: 1,
        artifactPath: 'case/reference.diff',
      },
      axes: { template: { path: 'templates/worker/fix-bug.md' } },
    }),
  );
  await writeEvalExperimentManifest(experimentManifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'experiment-libraries',
    experimentKey: 'experiment-key-libraries',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    project,
    familyId: 'eval-family-libraries',
    case: {
      caseId: 'case-libraries',
      source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective-libraries',
      problemStatement: 'Show the latest payment in Activity.',
      referencePackageId: reference.packageId,
      referencePackageHash: reference.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'eval-default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  });
}

const owner: Principal = {
  id: 'eval-library-owner',
  subject: { type: 'person', displayName: 'Owner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const start = (extra: Partial<EvalTrialStartParams> = {}) =>
  runWithSessionOriginator(owner, () =>
    evalTrialStart(
      {
        project,
        experimentManifestPath,
        axes: { model: { name: 'gpt-5.5' } },
        runner: 'codex',
        model: 'gpt-5.5',
        domain: 'assets',
        ...extra,
      },
      () => {},
    ),
  );

/** Starts one arm, authors its task on the slot and reads what its worker would get. */
async function arm(
  trialId: string,
  recipeLibraries?: string[],
  domain = 'assets',
  extra: Partial<EvalTrialStartParams> = {},
) {
  const started = await start({
    trialId,
    domain,
    ...(recipeLibraries ? { recipeLibraries } : {}),
    ...extra,
  });
  assert.ok(started.run);
  assert.equal(started.run.transport, 'native', 'an omitted transport is native');
  const { id } = started.run;
  store.updateRun(id, { slotId, status: 'writing-task' });
  const taskFile = await writeTaskFile(store.getRun(id)!);
  store.updateRun(id, { taskFile });
  const run = store.getRun(id)!;
  await initializeWrittenTask(run);
  const taskDir = path.dirname(taskFile);
  const json = async (file: string) => JSON.parse(await readFile(path.join(taskDir, file), 'utf8'));
  const receipt = await json('artifacts/harness-provenance.json');
  const vars = await loadSlotVars(slotId);
  const projectVars = await loadProjectVars(project);
  const { set } = resolveProjectCommandEnv(projectVars.projectJson, {
    ...projectCommandEnvOptions(vars, projectVars, run.domain),
    taskLibraries: pinnedTaskLibraries(taskDir),
    ...trialLibraryBindings(run, vars),
  });
  const {
    RECIPE_LIBRARY_PATH,
    RECIPE_LIBRARY_SELECTION: selection,
    MM_HARNESS_LIBRARIES: harness,
    ...environment
  } = set;
  const shell = wrapWorkerShellCommand('true', {
    projectJson: projectVars.projectJson,
    projectVars,
    vars,
    runDomain: run.domain,
    taskLibraries: pinnedTaskLibraries(taskDir),
    ...trialLibraryBindings(run, vars),
  });
  assert.ok(
    shell.includes(
      RECIPE_LIBRARY_PATH === undefined
        ? 'unset RECIPE_LIBRARY_PATH'
        : `export RECIPE_LIBRARY_PATH='${RECIPE_LIBRARY_PATH}'`,
    ),
  );
  return {
    started,
    run,
    taskFile,
    environment,
    libraryPath: RECIPE_LIBRARY_PATH,
    selection,
    harness,
    relaunch: await relaunchShellPrefix(vars, id),
    pin: receipt.pin as string,
    retained: (receipt.retainedInputs as Array<{ source: string }>).map(({ source }) => source),
    bound: boundTaskLibraries(taskDir)!.libraries,
    checklist: await readFile(path.join(taskDir, 'CHECKLIST.md'), 'utf8'),
    handoffDomain: (await json('inputs/handoff.json')).domain as string,
    finish: () => {
      store.updateRun(id, { status: 'cancelled' });
      return store.deleteRun(id);
    },
  };
}

async function finalized(run: Run) {
  const artifacts = path.join(path.dirname(run.taskFile!), 'artifacts');
  await mkdir(artifacts, { recursive: true });
  await writeFile(path.join(artifacts, 'report.md'), 'candidate report\n');
  await writeFile(
    path.join(artifacts, 'diff-stat.json'),
    JSON.stringify({
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
    }),
  );
  return finalizeEvalResultPackageForRun({
    ...run,
    steps: [
      {
        name: 'review',
        status: 'done',
        outputs: { skipped: true, reason: 'disabled-for-project', retryCount: 0 },
      },
    ],
  });
}

test('two arms differ only in the recipe libraries their workers get', async (t) => {
  const baseline = await arm('ab');
  t.after(baseline.finish);
  const core = await arm('ab', ['core']);
  t.after(core.finish);
  const both = await arm('ab', ['core', 'assets']);
  t.after(both.finish);
  const byName = (value: typeof core) =>
    new Map(value.bound.map((library) => [library.name, library]));

  // Everything the domain selects is the same in every arm.
  for (const value of [core, both]) {
    assert.equal(value.run.domain, 'assets');
    assert.equal(value.handoffDomain, 'assets');
    assert.deepEqual(value.environment, baseline.environment);
    assert.equal(value.environment.SKILL_DOMAINS, 'assets,agentic');
    assert.match(value.checklist, /^DOMAIN: assets$/m);
    assert.deepEqual(
      value.started.experimentManifest.rubric,
      baseline.started.experimentManifest.rubric,
    );
    assert.deepEqual(
      value.started.candidatePackage.evidenceRequirements,
      baseline.started.candidatePackage.evidenceRequirements,
    );
  }

  // The provider's bundled library is `core` to the pack and has the provider's name in the task.
  assert.deepEqual([...byName(core).keys()], [project]);
  assert.equal(core.libraryPath, `${project}=${byName(core).get(project)!.path}`);
  assert.ok(core.retained.every((source) => !source.startsWith(libraryRoots.assets)));
  assert.deepEqual([...byName(both).keys()].sort(), ['assets', project]);
  const pinnedAssets = byName(both).get('assets')!;
  assert.equal(pinnedAssets.head, revisions.assets, 'the pinned copy keeps its source commit');
  assert.ok(pinnedAssets.path.startsWith(`${both.pin}/`));
  assert.equal(byName(both).get(project)!.path, provider, 'recipe commands refuse any other root');
  assert.deepEqual(
    [core, both].map(({ selection }) => selection),
    ['core', 'core,assets'],
  );
  assert.equal(
    both.libraryPath,
    `assets=${pinnedAssets.path}:${project}=${byName(both).get(project)!.path}`,
  );
  for (const value of [core, both])
    assert.ok(value.relaunch.startsWith(`export RECIPE_LIBRARY_PATH='${value.libraryPath}' && `));

  assert.deepEqual(
    [baseline, core, both].map(({ harness }) => harness),
    ['core,assets', 'core', 'core,assets'],
    'the harness loads every bundled library when its list is unset',
  );
  assert.ok(core.relaunch.includes(`export MM_HARNESS_LIBRARIES='core' && `));

  // The start receipt names the selection and its declared sources.
  const receipt = both.started.candidatePackage.recipeLibraries;
  assert.deepEqual(receipt?.requested, ['core', 'assets']);
  assert.equal(receipt?.harnessLibraries, 'core,assets');
  assert.deepEqual(
    receipt?.resolved.map(({ name, kind, revision }) => ({ name, kind, revision })),
    [
      { name: 'assets', kind: 'library', revision: revisions.assets },
      { name: 'core', kind: 'bundled', revision: undefined },
    ],
  );
  assert.ok(
    receipt?.resolved.every(({ declarationSha256 }) => /^[a-f0-9]{64}$/.test(declarationSha256)),
  );
  assert.deepEqual(
    both.started.experimentManifest.trials.find((trial) => trial.runId === both.run.id)
      ?.recipeLibraries,
    receipt,
  );
  const fingerprints = [baseline, core, both].map(
    ({ started }) => started.candidateStrategyFingerprint,
  );
  assert.equal(new Set(fingerprints).size, 3);
  const reordered = await start({ trialId: 'ab', recipeLibraries: ['assets', 'core'] });
  assert.equal(reordered.deduped, true, 'the order of the selection is not a new trial');

  // Once its task is bound, and before the worker starts, the run records what it pinned.
  for (const value of [core, both])
    assert.deepEqual(
      store.getRun(value.run.id)?.engineState?.evalExperiment?.recipeLibraries?.pinned,
      value.bound.map(({ name, head, sourceFingerprint }) => ({ name, head, sourceFingerprint })),
    );

  // The final package adds the content each task pinned.
  for (const value of [core, both]) {
    const final = await finalized(value.run);
    assert.equal(final?.status, 'final');
    assert.deepEqual(
      final?.recipeLibraries?.pinned,
      value.bound.map(({ name, head, sourceFingerprint }) => ({ name, head, sourceFingerprint })),
    );
  }
});

test('an empty selection is a no-recipe arm of its own, with its own template', async (t) => {
  const capsule = { isolation: 'capsule' as const };
  const plain = await arm('none', undefined, 'assets', capsule);
  t.after(plain.finish);
  const core = await arm('none', ['core'], 'assets', capsule);
  t.after(core.finish);
  const none = await arm('none', [], 'assets', capsule);
  t.after(none.finish);
  const empty = { requested: [], resolved: [], harnessLibraries: '' };
  assert.deepEqual(
    [none.libraryPath, none.selection, none.harness],
    [undefined, undefined, undefined],
  );
  assert.deepEqual(none.environment, core.environment);
  assert.ok(
    none.relaunch.startsWith(
      'unset RECIPE_LIBRARY_PATH && unset RECIPE_LIBRARY_SELECTION && unset MM_HARNESS_LIBRARIES && ',
    ),
  );
  const { experimentManifest, candidatePackage } = none.started;
  assert.deepEqual(candidatePackage.recipeLibraries, empty);
  assert.deepEqual(
    experimentManifest.trials.find((trial) => trial.runId === none.run.id)?.recipeLibraries,
    empty,
  );
  const experiment = store.getRun(none.run.id)!.engineState!.evalExperiment!;
  assert.deepEqual(experiment.recipeLibraries, empty, 'it pins nothing for its worker');
  assert.equal(experiment.display?.noRecipes, true);
  assert.equal(
    new Set([plain, core, none].map(({ started }) => started.candidateStrategyFingerprint)).size,
    3,
  );

  // Only here: a second template would make every other start choose one.
  const rawTemplate = path.join(pack, 'templates/worker/fix-bug-raw.md');
  put(rawTemplate, '---\nplatforms: [cli]\n---\n# Raw baseline\n\n- [ ] 1. Fix it.\n');
  t.after(() => rm(rawTemplate));
  const raw = await arm('none', [], 'assets', {
    ...capsule,
    axes: { model: { name: 'gpt-5.5' }, template: { path: 'templates/worker/fix-bug-raw.md' } },
  });
  t.after(raw.finish);
  assert.match(raw.checklist, /Fix it/);
  assert.doesNotMatch(raw.checklist, /Reproduce/);

  const isolated = (value: typeof none) => {
    const run = structuredClone(store.getRun(value.run.id)!);
    const isolation = { slotId, slotEpoch: 1, capsulePath: '/capsule' };
    run.engineState!.evalExperiment!.blind!.isolation = isolation;
    return run;
  };
  const vars = await loadSlotVars(slotId);
  for (const [value, noRecipes] of [
    [none, true],
    [core, undefined],
    [plain, undefined],
  ] as const) {
    const run = isolated(value);
    const boundary = blindTrialWorkerBoundary(run);
    assert.equal(boundary?.noRecipes, noRecipes);
    const { blind } = run.engineState!.evalExperiment!;
    assert.equal(gitSpec(run, vars, blind!, 1, '/capsule').noRecipes, noRecipes);
    const launch = blindNativeLaunch({
      boundary,
      vars,
      runner: 'codex',
      model: 'gpt-5.5',
      environment: { set: {}, unset: [] },
    });
    for (const name of ['RECIPE_LIBRARY_PATH', 'MM_HARNESS_BIN'])
      assert.equal(launch.blind?.environmentNames.includes(name), !noRecipes, name);
    // Its reviewer keeps the recipes, and gets the trial's /tmp guard.
    assert.deepEqual(trialLibraryBindings(run, vars, 'review'), {});
    assert.deepEqual(blindNativeRole(run, 'review'), {
      blind: undefined,
      blindReviewer: {
        FARMSLOT_BLIND_CLAUDE_GUARD: '/capsule/boundary/claude-tmp-guard.mjs',
      },
    });
    // A fix turn is the same worker, so a reopened one stays in the capsule too.
    for (const role of ['fix-bug', 'review-fix'])
      assert.deepEqual(blindNativeRole(run, role), { blind: boundary, blindReviewer: {} }, role);
  }
});

test('a trial without the selector keeps every library and records nothing new', async (t) => {
  const plain = await arm('plain');
  t.after(plain.finish);
  const assets = plain.bound.find(({ name }) => name === 'assets')!;
  assert.equal(plain.libraryPath, `assets=${assets.path}`);
  assert.equal(plain.selection, undefined);
  assert.equal(plain.relaunch.includes('RECIPE_LIBRARY'), false);
  assert.equal('recipeLibraries' in plain.started.candidatePackage, false);
  assert.equal('recipeLibraries' in plain.run.engineState!.evalExperiment!, false);
  assert.equal('recipeLibraries' in plain.started.experimentManifest.trials.at(-1)!, false);
  assert.equal('recipeLibraries' in (await finalized(plain.run))!, false);
});

test('an invalid selection is refused before any run or trial exists', async () => {
  const before = await readFile(experimentManifestPath, 'utf8');
  const candidates = () => readdirSync(path.join(root, 'eval', 'candidates'));
  const runs = store.getAllRuns().length;
  const existing = candidates();
  const invalid: Array<[unknown, RegExp]> = [
    [[], /recipeLibraries \[\] needs isolation capsule/],
    ['core', /must be an array/],
    [null, /must be an array/],
    [['core', 7], /non-empty strings/],
    [['core', ' '], /non-empty strings/],
    [['core', 'core '], /lists "core" more than once/],
    [
      ['core', 'missing'],
      /names missing, not available for .*domain assets; available: assets, core/,
    ],
    [['core', 'perps'], /names perps, not available/],
    [['assets'], /must include core/],
  ];
  for (const [recipeLibraries, message] of invalid) {
    const params = {};
    Object.assign(params, { recipeLibraries });
    await assert.rejects(start(params), message);
  }
  assert.equal(store.getAllRuns().length, runs);
  assert.deepEqual(candidates(), existing);
  assert.equal(await readFile(experimentManifestPath, 'utf8'), before);
});

test('a task bound to other libraries than the trial selected is refused before its worker', async (t) => {
  const core = await arm('bound', ['core']);
  t.after(core.finish);
  const both = await arm('bound', ['core', 'assets']);
  t.after(both.finish);
  assert.doesNotThrow(() => assertTrialLibrariesBound(core.run));
  assert.throws(
    () => assertTrialLibrariesBound({ ...core.run, taskFile: path.join(root, 'none/TASK.md') }),
    /bound none/,
  );
  for (const [run, taskFile] of [
    [core.run, both.taskFile],
    [both.run, core.taskFile],
  ] as const)
    assert.throws(
      () => assertTrialLibrariesBound({ ...run, taskFile }),
      /differ from the trial's selection/,
    );
  const { evalExperiment } = both.run.engineState!;
  const selected = evalExperiment!.recipeLibraries!;
  const admitted = selected.resolved.map((source) => ({
    ...source,
    declarationSha256: 'a'.repeat(64),
  }));
  assert.throws(
    () =>
      assertTrialLibrariesBound({
        ...both.run,
        engineState: {
          ...both.run.engineState!,
          evalExperiment: {
            ...evalExperiment!,
            recipeLibraries: { ...selected, resolved: admitted },
          },
        },
      }),
    /declares recipe library assets differently/,
  );
  store.updateRun(core.run.id, {
    agentContexts: [
      {
        id: 'judge',
        role: 'review',
        label: 'Judge',
        status: 'working',
        slotId,
        runId: core.run.id,
        startedAt: 'now',
      },
    ],
  });
  const judge = await relaunchShellPrefix(await loadSlotVars(slotId), core.run.id, 'judge');
  assert.equal(judge.includes('RECIPE_LIBRARY'), false);
  assert.deepEqual(
    trialLibraryBindings(core.run, await loadSlotVars(slotId), 'review'),
    {},
    'the judge is not an arm',
  );
});

test('a relaunched worker keeps the selection, and one without a selection is unchanged', async (t) => {
  const core = await arm('relaunch', ['core']);
  t.after(core.finish);
  const plain = await arm('relaunch');
  t.after(plain.finish);
  const vars = await loadSlotVars(slotId);
  for (const value of [core, plain]) {
    const relaunches = {
      retained: () =>
        respawnRetained(
          { vars, runId: value.run.id, target: '%1', runnerId: 'codex', prompt: 'Continue' },
          'worker',
          'codex resume',
          undefined,
        ),
      cold: () =>
        launchColdContinuationWorker({
          run: value.run,
          record: {} as Parameters<typeof launchColdContinuationWorker>[0]['record'],
          handle: {
            version: 1,
            runnerId: 'codex',
            contextId: 'primary',
            sessionId: 'session',
            sessionPath: '/sessions/session.jsonl',
            target: { session: slotId, window: 'worker', paneId: '%1', target: `${slotId}:worker` },
            model: 'gpt-5.5',
            capturedAt: '2026-12-25T00:00:00.000Z',
          },
          continuationPrompt: 'Continue',
          vars,
        }),
    };
    for (const [name, relaunch] of Object.entries(relaunches)) {
      respawned = '';
      await relaunch();
      assert.ok(respawned.includes('codex'), name);
      if (value === core) assert.ok(respawned.startsWith(value.relaunch), name);
      else assert.equal(respawned.includes('RECIPE_LIBRARY_PATH'), false, name);
    }
  }
});

test("an episode names the source revision of every library a task pinned, and the case's own criteria", async (t) => {
  // Without a selection the task binds its libraries as every non-eval run does.
  const all = await arm('episode');
  t.after(all.finish);
  const both = await arm('episode', ['core', 'assets']);
  t.after(both.finish);
  // The shared checkout moves on after both tasks pinned it, and a third pins it uncommitted.
  const recipe = path.join(libraryRoots.assets, 'recipes/send.md');
  await writeFile(recipe, 'uncommitted recipe\n');
  t.after(() => writeFile(recipe, 'assets recipe\n'));
  const edited = await arm('episode-dirty', ['core', 'assets']);
  t.after(edited.finish);
  for (const [value, dirty] of [
    [all, false],
    [both, false],
    [edited, true],
  ] as const) {
    const run = { ...store.getRun(value.run.id)!, status: 'done' as const };
    const episode = await captureRunEpisode(run);
    assert.equal(episode?.provenance?.source, 'artifacts/harness-provenance.json');
    const assets = episode?.provenance?.libraries.find(({ name }) => name === 'assets');
    assert.equal(assets?.revision, revisions.assets);
    assert.equal(assets?.dirty, dirty);
    // The provider of this pack is a private directory without a version or a repository.
    assert.deepEqual(
      episode?.provenance?.libraries.filter(({ revision }) => !revision).map(({ name }) => name),
      [project],
    );
    const { task } = JSON.parse(
      await readFile(path.join(path.dirname(value.taskFile), 'inputs/handoff.json'), 'utf8'),
    );
    assert.deepEqual(task.acceptanceCriteria, ['Show the latest payment in Activity.']);
  }
});

test("a node's own library path cannot replace a selected library", async (t) => {
  process.env.RECIPE_LIBRARY_PATH = `assets=${libraryRoots.perps}`;
  t.after(() => delete process.env.RECIPE_LIBRARY_PATH);
  const both = await arm('ambient', ['core', 'assets']);
  t.after(both.finish);
  assert.equal(both.bound.find(({ name }) => name === 'assets')?.head, revisions.assets);
});

test('a library the project declares only in RECIPE_LIBRARY_PATH is pinned too', async (t) => {
  await assert.rejects(
    start({ trialId: 'path', domain: 'notes', recipeLibraries: ['notes'] }),
    /must include core/,
    'a path entry named like the bundled library does not lift its requirement',
  );
  const both = await arm('path', ['core', 'notes'], 'notes');
  t.after(both.finish);
  const notes = both.bound.find(({ name }) => name === 'notes');
  assert.equal(notes?.head, notesRevision);
  assert.ok(notes?.path.startsWith(`${both.pin}/`));
  assert.ok(both.libraryPath?.startsWith(`notes=${notes.path}:`));
  assert.equal(both.libraryPath?.includes(notesRoot), false);
});

test("a blind worker gets the trial's library list and never the host's", async (t) => {
  const both = await arm('blind', ['assets', 'core']);
  t.after(both.finish);
  const plain = await arm('blind');
  t.after(plain.finish);
  const capsule = path.join(root, 'capsule');
  await mkdir(path.join(capsule, 'boundary'), { recursive: true });
  await symlink(root, path.join(capsule, 'boundary/tmp'));
  const names = ['MM_HARNESS_LIBRARIES', 'RECIPE_LIBRARY_SELECTION'];
  const host = Object.fromEntries(names.map((name) => [name, 'core,perps,terminal']));
  const vars = await loadSlotVars(slotId);
  for (const [value, expected] of [
    [both, 'core,assets'],
    [plain, undefined],
  ] as const) {
    const run = structuredClone(store.getRun(value.run.id)!);
    run.engineState!.evalExperiment!.blind = {
      version: 1,
      baseSha,
      problemDigest: 'problem',
      referencePatchId: 'patch',
      referenceCommits: [],
      forbiddenInputs: [],
      isolation: { slotId, slotEpoch: 1, capsulePath: capsule },
    };
    const boundary = blindTrialWorkerBoundary(run);
    assert.ok(boundary);
    // The real wrapper of every tmux launch and relaunch, over a pane that carries host values.
    const output = execFileSync('/bin/sh', ['-c', withBlindTrialBoundary('env', boundary)], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', ...host },
    });
    const worker = new Map(
      output.split('\n').map((line) => [line.split('=', 1)[0], line.slice(line.indexOf('=') + 1)]),
    );
    const { blind } = blindNativeLaunch({
      boundary,
      vars,
      runner: 'codex',
      model: 'gpt-5.5',
      environment: { set: host, unset: [] },
    });
    for (const name of names) {
      assert.equal(worker.get(name), expected, name);
      assert.equal(blind?.environment[name], expected, name);
      assert.equal(blind?.environmentNames.includes(name), expected !== undefined, name);
      assert.equal(blindLaunchEnvironment(vars, 'codex', 'gpt-5.5').includes(name), false, name);
    }
  }
});

test("a pool that sets a library variable refuses a selected trial's worker", async (t) => {
  const core = await arm('pool', ['core']);
  t.after(core.finish);
  const plain = await arm('pool');
  t.after(plain.finish);
  for (const name of ['RECIPE_LIBRARY_PATH', 'MM_HARNESS_LIBRARIES']) {
    const vars = { ...(await loadSlotVars(slotId)), machineEnv: { [name]: 'pool' } };
    const refused = new RegExp(`cannot apply on local, whose pool env sets ${name}`);
    assert.throws(() => trialLibraryBindings(core.run, vars), refused);
    await assert.rejects(relaunchShellPrefix(vars, core.run.id), refused);
    assert.deepEqual(trialLibraryBindings(plain.run, vars), {});
  }
});
