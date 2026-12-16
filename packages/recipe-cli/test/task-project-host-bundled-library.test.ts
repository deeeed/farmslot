import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import type { TaskExecutionInput } from '@farmslot/agent-runtime';
import { loadRecipeLibraries } from '@farmslot/recipe-runner';

import { retainTaskExecution } from '../../agent-runtime/src/task-init/execution-provenance.js';
import { readProject } from '../src/harness/context.js';
import { isPathWithin } from '../src/harness/paths.js';
import { projectTaskExecution, withTaskProjectHost } from '../src/harness/project-helpers.js';
import { withProjectRecipeHost } from '../src/harness/project-host.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function initGitRepo(dir: string, message: string) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Probe');
  git(dir, 'config', 'user.email', 'probe@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function stripBundledLibrary(selectedJson: string): string {
  const parsed = JSON.parse(selectedJson) as Record<string, unknown>;
  delete parsed.bundledLibrary;
  return JSON.stringify(parsed);
}

function withoutBundledLibrary(execution: TaskExecutionInput): TaskExecutionInput {
  const pinSelection = execution.pinSelection;
  return {
    ...execution,
    ...(execution.selectedConfiguration
      ? { selectedConfiguration: stripBundledLibrary(execution.selectedConfiguration) }
      : {}),
    ...(pinSelection
      ? {
          pinSelection: (copy) => {
            const pinned = pinSelection(copy);
            return {
              ...pinned,
              ...(pinned.selectedConfiguration
                ? { selectedConfiguration: stripBundledLibrary(pinned.selectedConfiguration) }
                : {}),
            };
          },
        }
      : {}),
  };
}

async function createFixture(
  t: TestContext,
  options: { gitProvider: boolean; nestedHealth: boolean },
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-bundled-lib-')));
  const previousFarmHome = process.env.FARMSLOT_HOME;
  const previousProviderRoot = process.env.FIXTURE_TEST_PROVIDER_ROOT;
  t.after(() => {
    if (previousFarmHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousFarmHome;
    if (previousProviderRoot === undefined) delete process.env.FIXTURE_TEST_PROVIDER_ROOT;
    else process.env.FIXTURE_TEST_PROVIDER_ROOT = previousProviderRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const [homeDir, checkoutDir, providerDir, packDir, poolDir, distDir] = [
    'home',
    'checkout',
    'provider-root',
    'pack',
    'pool',
    'dist',
  ].map((name) => path.join(root, name));
  const nestedHealthDir = path.join(providerDir, 'nested-health');
  for (const dir of [
    homeDir,
    checkoutDir,
    path.join(providerDir, 'library', 'actions'),
    packDir,
    poolDir,
    distDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  process.env.FARMSLOT_HOME = homeDir;

  fs.writeFileSync(path.join(checkoutDir, '.gitignore'), '.runtime\nartifacts\ntemp\n');
  fs.writeFileSync(path.join(checkoutDir, 'README.md'), 'product checkout\n');
  initGitRepo(checkoutDir, 'init product');

  fs.writeFileSync(
    path.join(providerDir, 'package.json'),
    JSON.stringify({ name: 'probe-provider', version: '1.0.0', type: 'module' }),
  );
  fs.writeFileSync(
    path.join(providerDir, 'provider.mjs'),
    `export function createProvider() {
  return {
    runtime: {
      id: 'headless', sdkVersion: 1, headless: true, packageRoot: import.meta.dirname,
      runtimeStatus: async () => ({ decision: 'ready', reasons: [] }), resolveSlotPorts() {},
      logSources: () => [], appLogSource: () => null, devServer: { portEnv: [] }, hints: {}, runtimeContext: {},
      harness: { verify: async () => ({ ok: true }) },
      launch: async () => { throw new Error('unexpected launch'); },
      actions: { manifestPath: () => '', semantic: [], cdpTarget: { transport: 'none' } },
    },
  };
}
`,
  );
  fs.writeFileSync(
    path.join(providerDir, 'library', 'package.json'),
    JSON.stringify({ name: 'probe-mobile', version: '1.0.0' }),
  );
  if (options.nestedHealth) {
    fs.mkdirSync(path.join(nestedHealthDir, 'recipes', 'headless', 'health'), { recursive: true });
    fs.writeFileSync(
      path.join(nestedHealthDir, 'package.json'),
      JSON.stringify({ name: 'health', version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(nestedHealthDir, 'recipes', 'headless', 'health', 'check.recipe.json'),
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        title: 'Nested health check',
        workflow: { entry: 'done', nodes: { done: { action: 'end', status: 'pass' } } },
      }),
    );
  }
  const providerHead = options.gitProvider ? initGitRepo(providerDir, 'init provider') : undefined;

  fs.writeFileSync(
    path.join(distDir, 'package.json'),
    JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
  );
  const cliExec = path.join(distDir, 'farmslot');
  fs.writeFileSync(cliExec, '#!/usr/bin/env node\n');

  const configPath = path.join(packDir, 'project.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      name: 'probe-mobile',
      repoUrl: '',
      paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
      recipe: {
        adapter: 'headless',
        provider: { module: 'provider.mjs', root: { env: 'FIXTURE_TEST_PROVIDER_ROOT' } },
        ...(options.nestedHealth
          ? {
              libraries: [
                {
                  name: 'health',
                  owner: 'health-team',
                  source: nestedHealthDir,
                  ...(providerHead ? { revision: providerHead } : {}),
                },
              ],
            }
          : {}),
      },
    }),
  );
  const config = readProject(configPath);
  fs.writeFileSync(
    path.join(poolDir, 'local.json'),
    JSON.stringify({
      host: 'localhost',
      project: 'probe-mobile',
      env: { FIXTURE_TEST_PROVIDER_ROOT: providerDir },
      slots: [{ id: 'slot-1', repo: checkoutDir }],
    }),
  );

  const execution = await withProjectRecipeHost(
    {
      command: 'task',
      cwd: checkoutDir,
      tokens: ['--project', 'probe-mobile', '--target', checkoutDir],
      projects: [{ root: packDir, config }],
      slotPoolDir: poolDir,
      load: { env: { ...process.env, FIXTURE_TEST_PROVIDER_ROOT: providerDir } },
    },
    (host) =>
      projectTaskExecution(host, {
        distributionRoot: distDir,
        packageRoot: distDir,
        executable: cliExec,
      }),
  );

  const retain = (name: string, legacy: boolean) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const receipt = retainTaskExecution(dir, legacy ? withoutBundledLibrary(execution) : execution);
    if (legacy) {
      const binding = JSON.parse(
        fs.readFileSync(path.join(dir, 'inputs/recipe-binding.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(binding.bundledLibrary, undefined);
    }
    return { dir, receipt };
  };

  return {
    homeDir,
    checkoutDir,
    providerReal: fs.realpathSync(providerDir),
    providerHead,
    poolDir,
    execution,
    retain,
  };
}

test('re-attaches a provider-bundled library from a git pool checkout and retained pin without SOURCE_REVISION_MISSING', async (t) => {
  const f = await createFixture(t, { gitProvider: true, nestedHealth: false });
  assert.equal(f.execution.bindingIdentity?.libraries[0]?.name, 'probe-mobile');
  assert.equal(f.execution.bindingIdentity?.libraries[0]?.head, f.providerHead);
  assert.equal(
    isPathWithin(f.providerReal, f.execution.bindingIdentity?.libraries[0]?.path ?? ''),
    true,
  );

  const { dir: taskDir, receipt } = f.retain('task-current', false);
  const retainedProvider = receipt.retainedInputs.find(
    (entry) => path.resolve(entry.source) === f.providerReal,
  );
  assert.ok(retainedProvider);
  const { dir: legacyDir } = f.retain('task-legacy', true);

  delete process.env.FIXTURE_TEST_PROVIDER_ROOT;
  for (const [dir, overrideEnv, authorized, expectedRoot] of [
    [taskDir, undefined, undefined, f.providerReal],
    [
      taskDir,
      { FIXTURE_TEST_PROVIDER_ROOT: retainedProvider.path },
      ['provider.mjs'],
      fs.realpathSync(retainedProvider.path),
    ],
    [legacyDir, undefined, undefined, f.providerReal],
  ] as const) {
    const result = await withTaskProjectHost(
      {
        command: 'mark',
        cwd: f.checkoutDir,
        tokens: [],
        projects: [],
        slotPoolDir: f.poolDir,
        ...(authorized ? { authorizedProviders: [...authorized] } : {}),
        load: { env: { ...process.env, FARMSLOT_HOME: f.homeDir, ...(overrideEnv ?? {}) } },
      },
      dir,
      async (host) => ({
        providerRoot: host.context.project?.provider.root,
        bundled: host.librarySources.find((lib) => lib.name === 'probe-mobile'),
      }),
    );
    assert.equal(result.providerRoot, expectedRoot);
    assert.equal(result.bundled?.provenance?.kind, 'bundled');
    assert.equal(result.bundled?.provenance?.trust, 'trusted');
  }
});

for (const gitProvider of [true, false]) {
  test(`preserves separately registered nested libraries inside provider.root (gitProvider=${gitProvider})`, async (t) => {
    const f = await createFixture(t, { gitProvider, nestedHealth: true });
    const selected = JSON.parse(f.execution.selectedConfiguration ?? '{}') as Record<
      string,
      unknown
    >;
    assert.equal(selected.bundledLibrary, 'probe-mobile');

    const current = f.retain('task-new-nested', false);
    const legacy = f.retain('task-legacy-nested', true);

    delete process.env.FIXTURE_TEST_PROVIDER_ROOT;
    for (const { dir, receipt } of [current, legacy]) {
      const result = await withTaskProjectHost(
        {
          command: 'mark',
          cwd: f.checkoutDir,
          tokens: [],
          projects: [],
          slotPoolDir: f.poolDir,
          load: { env: { ...process.env, FARMSLOT_HOME: f.homeDir } },
        },
        dir,
        async (host) => {
          const loaded = await loadRecipeLibraries(host.librarySources, { adapter: 'headless' });
          return {
            bundled: host.librarySources.find((lib) => lib.name === 'probe-mobile'),
            nested: host.librarySources.find((lib) => lib.name === 'health'),
            recipeNames: [...loaded.recipes.keys()],
          };
        },
      );
      assert.equal(result.bundled?.provenance?.kind, 'bundled');
      assert.equal(result.bundled?.provenance?.trust, 'trusted');
      assert.equal(result.nested?.provenance?.kind, 'library');
      assert.equal(result.nested?.provenance?.trust, 'unknown');
      assert.equal(isPathWithin(receipt.pin, result.nested?.root ?? ''), true);
      assert.ok(result.recipeNames.includes('health.check'));
    }
  });
}
