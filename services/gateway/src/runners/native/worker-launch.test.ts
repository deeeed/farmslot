import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import {
  nativeWorkerEnvironment,
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
} from '@farmslot/agent-runtime/native/worker-launch';
import {
  findSlotByRepo,
  resolveSlotPoolDir,
  type SlotPoolFile,
} from '@farmslot/protocol/node/slot-by-repo';

import {
  retainTaskExecution,
  verifyTaskExecutionProvenance,
} from '../../../../../packages/agent-runtime/src/task-init/execution-provenance.js';

await import('../../runtime/mock-pty.test-support.js');
const exec = await import('../../core/exec.js');
const execOnSlot: typeof exec.execOnSlot = async (_vars, command) => ({
  exitCode: command.includes('/codex-home/config.toml') ? 0 : 1,
  stdout: '',
  stderr: '',
});
mock.module('../../core/exec.js', {
  namedExports: { ...exec, execOnSlot },
});
const { makeVars } = await import('../test-fixtures.js');
const { prepareNativeWorkerLaunch } = await import('./worker-launch.js');
const { modelQuestionsForRun } = await import('../launch-command.js');

interface ProviderPool extends SlotPoolFile {
  env: { PROVIDER_ROOT: string };
}

for (const [runner, model] of [
  ['claude', 'opus'],
  ['codex', 'gpt-6.1-sol'],
] as const) {
  test(`a static native ${runner} reviewer verifies its task and resolves the selected pool provider`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-review-task-home-'));
    const previous = process.env.FARMSLOT_HOME;
    const previousPool = process.env.FARMSLOT_POOL_DIR;
    t.after(() => {
      if (previous === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previous;
      if (previousPool === undefined) delete process.env.FARMSLOT_POOL_DIR;
      else process.env.FARMSLOT_POOL_DIR = previousPool;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const selectedHome = path.join(root, 'selected-home');
    const nativeHome = path.join(root, 'native-host-home');
    const distribution = path.join(root, 'cli');
    const executable = path.join(distribution, 'bin/farmslot.mjs');
    const taskDir = path.join(root, 'task');
    const selectedPool = path.join(root, 'selected-pool');
    const retiredPool = path.join(root, 'retired-pool');
    const providerRoot = path.join(root, 'providers/current');
    fs.mkdirSync(providerRoot, { recursive: true });
    for (const [poolDir, provider] of [
      [selectedPool, providerRoot],
      [retiredPool, path.join(root, 'providers/removed')],
    ] as const) {
      fs.mkdirSync(poolDir, { recursive: true });
      const pool: ProviderPool = {
        slots: [{ id: 'review-slot', repo: taskDir }],
        env: { PROVIDER_ROOT: provider },
      };
      fs.writeFileSync(path.join(poolDir, 'fixture.json'), JSON.stringify(pool));
    }
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.mkdirSync(path.join(nativeHome, 'task-pins'), { recursive: true });
    fs.writeFileSync(executable, '#!/usr/bin/env node\nconsole.log("fixture");\n');
    fs.writeFileSync(
      path.join(distribution, 'package.json'),
      JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
    );
    process.env.FARMSLOT_HOME = selectedHome;
    const receipt = await retainTaskExecution(taskDir, {
      executable,
      packageRoot: distribution,
      distributionRoot: distribution,
      bindingIdentity: null,
      inputs: [],
    });
    process.env.FARMSLOT_HOME = nativeHome;
    process.env.FARMSLOT_POOL_DIR = retiredPool;
    const { launch } = await prepareNativeWorkerLaunch({
      vars: makeVars({
        machineEnv: {
          FARMSLOT_HOME: selectedHome,
          FARMSLOT_POOL_DIR: selectedPool,
          PROVIDER_ROOT: '/unrelated/provider',
        },
      }),
      project: {},
      runner,
      model,
      role: 'review',
      reviewValidationDepth: 'static-code',
      safetyTier: 'sandboxed',
      taskDir,
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
    const environment = nativeWorkerEnvironment(launch);
    const reviewerHome = environment.FARMSLOT_HOME;
    assert.ok(reviewerHome);
    process.env.FARMSLOT_HOME = reviewerHome;
    assert.deepEqual(verifyTaskExecutionProvenance(taskDir, null), receipt);
    assert.equal(reviewerHome, selectedHome);
    assert.equal(launch.environment.set.PROVIDER_ROOT, undefined);
    const pool = resolveSlotPoolDir(environment);
    assert.ok(pool);
    const slot = await findSlotByRepo<ProviderPool>(pool.dir, fs.realpathSync(taskDir));
    assert.ok(slot);
    assert.equal(fs.realpathSync(slot.pool.env.PROVIDER_ROOT), fs.realpathSync(providerRoot));
  });
}

for (const role of ['review', 'primary', 'review-fix'] as const) {
  test(`native ${role} launch keeps its sandboxed tier and derives reviewer-only approval`, async () => {
    const { launch } = await prepareNativeWorkerLaunch({
      vars: makeVars(),
      project: {},
      runner: 'claude',
      model: 'opus',
      role,
      safetyTier: 'sandboxed',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
    assert.equal(launch.safetyTier, 'sandboxed');
    assert.equal(launch.approvalPolicy, role === 'review' ? 'never' : undefined);
    assert.equal(launch.filesystemPolicy, undefined);
  });
}

test('a native launch records whether `ambient` is the host login or an account of that name', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'native-ambient-account-'));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const seat = path.join(home, 'seat');
  const launch = async () => {
    const recorded: unknown[] = [];
    const prepared = await prepareNativeWorkerLaunch({
      vars: makeVars(),
      project: {},
      runner: 'claude',
      model: 'opus',
      role: 'dev',
      safetyTier: 'dangerous',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: true,
      recordAccount: async (...account) => void recorded.push(account),
    });
    return { recorded, config: prepared.launch.environment.set.CLAUDE_CONFIG_DIR };
  };
  assert.deepEqual(await launch(), { recorded: [['ambient', true]], config: undefined });
  fs.writeFileSync(
    path.join(home, 'provider-accounts.json'),
    JSON.stringify({
      version: 1,
      accounts: { ambient: { provider: 'claude', authPath: seat } },
      activeProfiles: { claude: 'ambient' },
    }),
  );
  assert.deepEqual(await launch(), { recorded: [['ambient', false]], config: seat });
});

test('only an autonomous run launches its native worker with model questions off', async () => {
  for (const runMode of ['autonomous', 'interactive', 'validation', undefined] as const) {
    const { launch } = await prepareNativeWorkerLaunch({
      vars: makeVars(),
      project: {},
      runner: 'codex',
      model: 'gpt-6.1-sol',
      role: 'primary',
      modelQuestions: modelQuestionsForRun({ mode: runMode }),
      safetyTier: 'sandboxed',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
    assert.equal(launch.modelQuestions, runMode === 'autonomous' ? 'off' : undefined, runMode);
  }
});

for (const [runner, model, effort, executable] of [
  ['grok', 'grok-4.7', 'medium', '/usr/local/bin/grok'],
  ['cursor', 'composer-2.5', undefined, '/usr/local/bin/cursor-agent'],
  ['claude', 'opus', undefined, '/usr/local/bin/claude'],
  ['codex', 'gpt-6.1-sol', undefined, '/usr/local/bin/codex'],
] as const) {
  test(`a native ${runner} worker launches through the runner's native adapter`, async () => {
    const prepare = (vars: ReturnType<typeof makeVars>) =>
      prepareNativeWorkerLaunch({
        vars,
        project: {},
        runner,
        model,
        effort,
        role: 'primary',
        safetyTier: 'sandboxed',
        taskDir: 'tasks/proof',
        leaseId: 'proof-lease',
        sessionId: 'proof-session',
        prepareAccount: false,
      });
    const configured = (await prepare(makeVars())).launch;
    assert.equal(configured.executable, executable);
    if (effort) assert.equal(configured.effort, effort);
    // With no configured path the host starts the adapter's own executable, as for chat.
    const unconfigured = (
      await prepare(makeVars({ grokPath: '', cursorPath: '', claudePath: ' ', codexPath: '' }))
    ).launch;
    assert.equal(unconfigured.executable, undefined);
  });
}

test('a claude review launch keeps a selected medium effort', async () => {
  const { launch } = await prepareNativeWorkerLaunch({
    vars: makeVars(),
    project: {},
    runner: 'claude',
    model: 'opus',
    effort: 'medium',
    role: 'review',
    safetyTier: 'sandboxed',
    taskDir: 'tasks/proof',
    leaseId: 'proof-lease',
    sessionId: 'proof-session',
    prepareAccount: false,
  });
  assert.equal(launch.effort, 'medium');
});

test('review launch identity ignores unrelated pool selections and keeps explicit project settings', async () => {
  const prepare = (
    version: string,
    role: 'review' | 'primary' = 'review',
    reviewValidationDepth: 'static-code' | 'full-live' = 'static-code',
  ) =>
    prepareNativeWorkerLaunch({
      vars: makeVars({
        machineEnv: {
          PROVIDER_ROOT: `/providers/${version}`,
          PROVIDER_BIN: `/providers/${version}/bin/provider`,
        },
      }),
      project: { command_env: { set: { REVIEW_PROJECT_SETTING: 'pinned' } } },
      runner: 'claude',
      model: 'opus',
      role,
      reviewValidationDepth,
      safetyTier: 'sandboxed',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
  const before = (await prepare('old')).launch;
  const after = (await prepare('new')).launch;
  assert.equal(before.environment.set.REVIEW_PROJECT_SETTING, 'pinned');
  assert.equal(after.environment.set.PROVIDER_ROOT, undefined);
  assert.equal(nativeWorkerLaunchDigest(before), nativeWorkerLaunchDigest(after));
  assert.notEqual(
    nativeWorkerLaunchDigest((await prepare('old', 'primary')).launch),
    nativeWorkerLaunchDigest((await prepare('new', 'primary')).launch),
  );
  assert.equal(
    nativeWorkerLaunchDigest((await prepare('old', 'review', 'full-live')).launch),
    nativeWorkerLaunchDigest((await prepare('new', 'review', 'full-live')).launch),
  );
});

test('a static reviewer gets the pool root and binary of the provider its project declares', async () => {
  const prepare = (version: string, declared = true) =>
    prepareNativeWorkerLaunch({
      vars: makeVars({
        machineEnv: {
          MM_HARNESS_PACKAGE_ROOT: `/providers/${version}`,
          MM_HARNESS_BIN: `/providers/${version}/bin/mm-harness`,
          OTHER_PACKAGE_ROOT: '/unrelated/provider',
        },
      }),
      project: declared
        ? {
            recipe: {
              provider: {
                module: '@example/harness/provider',
                package: '@example/harness',
                root: { env: 'MM_HARNESS_PACKAGE_ROOT' },
              },
            },
          }
        : {},
      runner: 'claude',
      model: 'opus',
      role: 'review',
      reviewValidationDepth: 'static-code',
      safetyTier: 'sandboxed',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
  const before = (await prepare('old')).launch;
  const environment = nativeWorkerEnvironment(before);
  assert.equal(environment.MM_HARNESS_PACKAGE_ROOT, '/providers/old');
  assert.equal(environment.MM_HARNESS_BIN, '/providers/old/bin/mm-harness');
  assert.equal(before.environment.set.OTHER_PACKAGE_ROOT, undefined);
  // A provider upgrade must not strand a retained reviewer.
  assert.equal(
    nativeWorkerLaunchDigest(before),
    nativeWorkerLaunchDigest((await prepare('new')).launch),
  );
  // Without the declaration the launch is what static reviewers got before they had a provider.
  const original = (await prepare('old', false)).launch;
  assert.equal(original.environment.set.MM_HARNESS_PACKAGE_ROOT, undefined);
  const legacyDigest = nativeWorkerLaunchDigest({
    ...original,
    reviewerEnvironmentKeys: undefined,
  });
  assert.equal(nativeWorkerLaunchMatchesDigest(legacyDigest, before), true);
});

test('legacy review launches retain their pool environment without a captured depth', async () => {
  const { launch } = await prepareNativeWorkerLaunch({
    vars: makeVars({ machineEnv: { PROVIDER_ROOT: '/providers/pinned' } }),
    project: {},
    runner: 'claude',
    model: 'opus',
    role: 'review',
    safetyTier: 'sandboxed',
    taskDir: 'tasks/proof',
    leaseId: 'proof-lease',
    sessionId: 'proof-session',
    prepareAccount: false,
  });
  assert.equal(launch.environment.set.PROVIDER_ROOT, '/providers/pinned');
});

test('a bound worker launch resolves RECIPE_LIBRARY_PATH to its pinned libraries', async () => {
  const pin = '/home/.farmslot/task-pins/ba9f77/inputs/39/recipe-perps';
  const { launch } = await prepareNativeWorkerLaunch({
    vars: makeVars(),
    project: { command_env: { set: { RECIPE_LIBRARY_PATH: 'perps=/dev/recipe-perps:/plain' } } },
    runner: 'claude',
    model: 'opus',
    role: 'primary',
    safetyTier: 'sandboxed',
    taskDir: 'tasks/proof',
    taskLibraries: new Map([['perps', pin]]),
    leaseId: 'proof-lease',
    sessionId: 'proof-session',
    prepareAccount: false,
  });
  assert.equal(launch.environment.set.RECIPE_LIBRARY_PATH, `perps=${pin}:/plain`);
});

test('a native trial worker gets only its selected libraries', async () => {
  const { launch } = await prepareNativeWorkerLaunch({
    vars: makeVars(),
    project: { command_env: { set: { RECIPE_LIBRARY_PATH: 'core=/dev/core:perps=/dev/perps' } } },
    runner: 'claude',
    model: 'opus',
    role: 'primary',
    safetyTier: 'sandboxed',
    taskDir: 'tasks/proof',
    selectedLibraries: { names: ['core'], bound: new Map([['core', '/pin/core']]) },
    leaseId: 'proof-lease',
    sessionId: 'proof-session',
    prepareAccount: false,
  });
  assert.equal(launch.environment.set.RECIPE_LIBRARY_PATH, 'core=/pin/core');
});

test('a blind native trial worker gets its selected libraries and never the pool list', async () => {
  const project = {
    command_env: {
      set: {
        RECIPE_LIBRARY_PATH: 'core=/dev/core:perps=/dev/perps',
        MM_HARNESS_LIBRARIES: 'core,perps',
      },
    },
  };
  const launchFor = async (runner: string, model: string, names?: string[]) =>
    (
      await prepareNativeWorkerLaunch({
        vars: makeVars(),
        project,
        runner,
        model,
        role: 'primary',
        safetyTier: 'dangerous',
        taskDir: 'tasks/proof',
        ...(names ? { selectedLibraries: { names, bound: new Map([['core', '/pin/core']]) } } : {}),
        leaseId: 'proof-lease',
        sessionId: 'proof-session',
        prepareAccount: false,
        blind: {
          capsule: '/capsule',
          baseSha: 'a'.repeat(40),
          ...(names ? { recipeLibraries: names.join(',') } : {}),
        },
      })
    ).launch;
  for (const [runner, model] of [
    ['pi', 'litellm/glm-5.3'],
    ['claude', 'opus'],
    ['codex', 'gpt-6.1-sol'],
    ['cursor', 'auto'],
    ['grok', 'grok-build'],
    ['opencode', 'litellm/glm-5.3'],
    ['antigravity', 'gemini-3.8-flash-low'],
  ] as const) {
    const selected = await launchFor(runner, model, ['core']);
    // As on the node: the capsule's own values go over the launch's.
    const worker = { ...selected.environment.set, ...selected.blind?.environment };
    assert.equal(worker.RECIPE_LIBRARY_PATH, 'core=/pin/core', runner);
    assert.equal(worker.MM_HARNESS_LIBRARIES, 'core', runner);
    for (const name of ['RECIPE_LIBRARY_PATH', 'MM_HARNESS_LIBRARIES'])
      assert.ok(selected.blind?.environmentNames.includes(name), `${runner} ${name}`);
    const plain = await launchFor(runner, model);
    assert.equal(plain.environment.set.MM_HARNESS_LIBRARIES, undefined, runner);
    assert.equal(plain.blind?.environmentNames.includes('MM_HARNESS_LIBRARIES'), false, runner);
  }
});

test("a blind trial's reviewer gets the /tmp guard without changing its launch identity", async () => {
  const guard = { FARMSLOT_BLIND_CLAUDE_GUARD: '/capsule/boundary/claude-tmp-guard.mjs' };
  const reviewer = async (blindReviewer?: Record<string, string>) =>
    (
      await prepareNativeWorkerLaunch({
        vars: makeVars(),
        project: {},
        runner: 'claude',
        model: 'opus',
        role: 'review',
        safetyTier: 'sandboxed',
        taskDir: 'tasks/proof',
        ...(blindReviewer ? { blindReviewer } : {}),
        leaseId: 'proof-lease',
        sessionId: 'proof-session',
        prepareAccount: false,
      })
    ).launch;
  const guarded = await reviewer(guard);
  const name = 'FARMSLOT_BLIND_CLAUDE_GUARD';
  assert.equal(nativeWorkerEnvironment(guarded)[name], guard[name]);
  assert.equal((await reviewer()).environment.set[name], undefined);
  assert.equal(
    nativeWorkerLaunchDigest(guarded),
    nativeWorkerLaunchDigest(await reviewer()),
    'a retained reviewer still resumes',
  );
  // Reviewers retained from before reviewer digests bound their complete environment.
  const legacy = nativeWorkerLaunchDigest({
    ...(await reviewer()),
    reviewerEnvironmentKeys: undefined,
  });
  assert.equal(nativeWorkerLaunchMatchesDigest(legacy, guarded), true);
});

test('native pi workers carry pool reasoning limits after project defaults and unsets', async () => {
  const name = 'FARMSLOT_PI_LITELLM_MODEL_LIMITS';
  const limits = JSON.stringify({ 'glm-5p3-flash': { reasoning: true } });
  const { launch } = await prepareNativeWorkerLaunch({
    vars: makeVars({ machineEnv: { [name]: limits } }),
    project: { command_env: { unset: [name], set: { [name]: '{}' } } },
    runner: 'pi',
    model: 'litellm/glm-5p3-flash',
    effort: 'medium',
    role: 'primary',
    safetyTier: 'sandboxed',
    taskDir: 'tasks/proof',
    leaseId: 'proof-lease',
    sessionId: 'proof-session',
    prepareAccount: false,
  });
  assert.equal(launch.effort, 'medium');
  assert.equal(launch.environment.set[name], limits);
  assert.ok(!launch.environment.unset.includes(name));
  assert.equal(nativeWorkerEnvironment(launch)[name], limits);
});

test('warm reviewer compatibility ignores ASDF pool changes while keeping the reviewer tool environment', async () => {
  const prepare = (machineEnv: Record<string, string>) =>
    prepareNativeWorkerLaunch({
      vars: makeVars({ machineEnv }),
      project: {},
      runner: 'claude',
      model: 'opus',
      role: 'review',
      reviewValidationDepth: 'full-live',
      safetyTier: 'sandboxed',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
  const before = (await prepare({ ANTHROPIC_API_KEY: 'synthetic-key' })).launch;
  const toolEnvironments: Record<string, string>[] = [
    { ASDF_DATA_DIR: '/tools/asdf', ASDF_CONFIG_FILE: '/tools/asdfrc' },
    { ASDF_DATA_DIR: '/other/asdf', ASDF_CONFIG_FILE: '/other/asdfrc' },
    {},
  ];
  for (const toolEnv of toolEnvironments) {
    const after = (await prepare({ ANTHROPIC_API_KEY: 'synthetic-key', ...toolEnv })).launch;
    for (const [name, value] of Object.entries(toolEnv))
      assert.equal(after.environment.set[name], value);
    assert.equal(nativeWorkerLaunchDigest(after), nativeWorkerLaunchDigest(before));
  }
  const changedCredential = (await prepare({ ANTHROPIC_API_KEY: 'different-synthetic-key' }))
    .launch;
  assert.notEqual(nativeWorkerLaunchDigest(changedCredential), nativeWorkerLaunchDigest(before));
});

test('Claude cloud-provider identity binds selected cloud credentials and provider switches', async () => {
  const prepare = async (machineEnv: Record<string, string>) =>
    (
      await prepareNativeWorkerLaunch({
        vars: makeVars({ machineEnv }),
        project: {},
        runner: 'claude',
        model: 'opus',
        role: 'review',
        reviewValidationDepth: 'full-live',
        safetyTier: 'sandboxed',
        taskDir: 'tasks/proof',
        leaseId: 'proof-lease',
        sessionId: 'proof-session',
        prepareAccount: false,
      })
    ).launch;
  const cases = [
    { selector: 'CLAUDE_CODE_USE_BEDROCK', credential: 'AWS_PROFILE' },
    { selector: 'CLAUDE_CODE_USE_BEDROCK', credential: 'AWS_SECRET_ACCESS_KEY' },
    { selector: 'CLAUDE_CODE_USE_VERTEX', credential: 'GOOGLE_APPLICATION_CREDENTIALS' },
    { selector: 'CLAUDE_CODE_USE_FOUNDRY', credential: 'ANTHROPIC_FOUNDRY_API_KEY' },
  ];
  for (const { selector, credential } of cases) {
    const before = await prepare({ [selector]: '1', [credential]: 'old-account' });
    const changed = await prepare({ [selector]: '1', [credential]: 'new-account' });
    assert.notEqual(
      nativeWorkerLaunchDigest(before),
      nativeWorkerLaunchDigest(changed),
      credential,
    );
    assert.notEqual(
      nativeWorkerLaunchDigest(before),
      nativeWorkerLaunchDigest(await prepare({ [credential]: 'old-account' })),
      selector,
    );
    assert.equal(
      nativeWorkerLaunchDigest(before),
      nativeWorkerLaunchDigest(
        await prepare({
          [selector]: '1',
          [credential]: 'old-account',
          ASDF_DATA_DIR: '/tool-update',
        }),
      ),
    );
  }
  assert.equal(
    nativeWorkerLaunchDigest(await prepare({ AWS_PROFILE: 'unselected-old' })),
    nativeWorkerLaunchDigest(await prepare({ AWS_PROFILE: 'unselected-new' })),
  );
});

test('static reviewer compatibility survives the recorded project ASDF setting', async () => {
  const prepare = (set: Record<string, string>) =>
    prepareNativeWorkerLaunch({
      vars: makeVars(),
      project: { command_env: { set } },
      runner: 'codex',
      model: 'gpt-6.1-sol',
      role: 'review',
      reviewValidationDepth: 'static-code',
      safetyTier: 'dangerous',
      effort: 'high',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    });
  const before = (await prepare({})).launch;
  const after = (await prepare({ ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY: 'latest_installed' }))
    .launch;
  assert.equal(after.environment.set.ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY, 'latest_installed');
  assert.equal(
    nativeWorkerEnvironment(after).ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY,
    'latest_installed',
  );
  assert.equal(nativeWorkerLaunchDigest(after), nativeWorkerLaunchDigest(before));
});

test('antigravity native launch accepts unset effort against Claude project defaults and rejects explicit unsupported effort', async () => {
  const project = {
    defaults: {
      dev: { runner: 'claude', model: 'opus', effort: 'high' },
    },
  };
  const { launch } = await prepareNativeWorkerLaunch({
    vars: makeVars(),
    project,
    runner: 'antigravity',
    model: 'gemini-4-neon-high',
    effort: undefined,
    role: 'primary',
    safetyTier: 'sandboxed',
    taskDir: 'tasks/proof',
    leaseId: 'proof-lease',
    sessionId: 'proof-session',
    prepareAccount: false,
  });
  assert.equal(launch.effort, undefined);

  await assert.rejects(
    prepareNativeWorkerLaunch({
      vars: makeVars(),
      project,
      runner: 'antigravity',
      model: 'gemini-4-neon-high',
      effort: 'high',
      role: 'primary',
      safetyTier: 'sandboxed',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      prepareAccount: false,
    }),
    /Selected native runner\/model does not support this effort/,
  );
});

test('a blind trial launch carries its capsule, filters the pool and starts without Seatbelt', async () => {
  const prepare = (blind?: { capsule: string; baseSha: string }) =>
    prepareNativeWorkerLaunch({
      vars: { ...makeVars(), machineEnv: { GH_TOKEN: 'pool-token', OPENAI_API_KEY: 'model-key' } },
      project: { command_env: { set: { PRIVATE_REGISTRY_TOKEN: 'registry-token' } } },
      runner: 'codex',
      model: 'gpt-6.1-sol',
      role: 'primary',
      safetyTier: 'dangerous',
      taskDir: 'tasks/proof',
      leaseId: 'proof-lease',
      sessionId: 'proof-session',
      stateDirectory: '/state/worker',
      prepareAccount: false,
      blind,
    });
  const ordinary = (await prepare()).launch;
  assert.equal(ordinary.blind, undefined);
  assert.equal(ordinary.environment.set.CODEX_HOME, '/state/worker/codex-home');
  const { launch } = await prepare({ capsule: '/capsule', baseSha: 'a'.repeat(40) });
  assert.equal(launch.blind?.capsule, '/capsule');
  assert.equal(launch.blind?.seatbelt, false);
  assert.deepEqual(Object.keys(launch.environment.set).sort(), ['CODEX_HOME', 'OPENAI_API_KEY']);
  assert.match(
    launch.environment.set.CODEX_HOME!,
    /\/\.farmslot-runtime\/[^/]+\/\.agent\/native-workers\/proof-session\/codex-home$/,
  );
  assert.notEqual(nativeWorkerLaunchDigest(launch), nativeWorkerLaunchDigest(ordinary));
});
