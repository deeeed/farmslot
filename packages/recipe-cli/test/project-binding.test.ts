import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createAdapterRegistry } from '@farmslot/adapter-sdk';
import type { ProjectConfig } from '@farmslot/protocol';
import { withPreparedSourceWitness } from '@farmslot/recipe-runner';

import { configureHarnessAdapters, harnessAdapters } from '../src/harness/adapters.js';
import { libraryIdentity } from '../src/harness/conformance.js';
import { loadProjectProvider, resolveProjectContext } from '../src/harness/context.js';
import {
  inputSourceSnapshot,
  providerSourceSnapshot,
  sourceSnapshot,
} from '../src/harness/execution-provenance.js';
import { configureHarnessHost, harnessHost } from '../src/harness/host.js';
import { libraryRevisions } from '../src/harness/library-provenance.js';

type ProviderDeclaration = NonNullable<ProjectConfig['recipe']>['provider'];

const roots: string[] = [];
const savedHost = harnessHost();
const savedEnv = { ...process.env };
const globals = globalThis as typeof globalThis & {
  bindingImports?: number;
  bindingHost?: unknown;
  bindingLibraries?: unknown[];
};

function root(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-binding-')));
  roots.push(directory);
  return directory;
}

function write(directory: string, file: string, value: string): void {
  fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
  fs.writeFileSync(path.join(directory, file), value);
}

function project(directory: string, extra: Partial<ProjectConfig> = {}): ProjectConfig {
  const config = {
    name: 'headless',
    repoUrl: '',
    paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
    recipe: { provider: { module: 'provider.mjs' }, adapter: 'headless' },
    ...extra,
  } as ProjectConfig;
  write(directory, 'project.json', JSON.stringify(config));
  write(
    directory,
    'provider.mjs',
    `
    globalThis.bindingImports = (globalThis.bindingImports ?? 0) + 1;
    export const providerHost = {
      name: 'original', product: 'fixture', envPrefix: 'FIXTURE', recipeEnvPrefix: 'FIXTURE_RECIPE',
      packageName: 'fixture-provider', packageRoot: ${JSON.stringify(directory)}, bin: 'bin/fixture'
    };
    export function createProvider(context) {
      globalThis.bindingHost = context.host;
      globalThis.bindingLibraries = context.libraries;
      return { runtime: {
        id: 'headless', sdkVersion: 1, headless: true, targets: ['node'],
        runtimeStatus: async () => ({decision:'ready',reasons:[]}),
        resolveSlotPorts() {}, logSources: () => [], appLogSource: () => null,
        launch: async () => 0, devServer: {}, hints: {}, harness: {}, runtimeContext: {},
        actions: {manifestPath: () => 'actions.json',semantic:[],cdpTarget:{transport:'none'}}
      }, cancel: async () => {}, finalize: async () => {} };
    }
  `,
  );
  return config;
}

beforeEach(() => {
  configureHarnessAdapters(createAdapterRegistry());
  delete process.env.RECIPE_RUNTIME_CONTEXT;
  delete process.env.RECIPE_RUNTIME_DIR;
  delete process.env.FARMSLOT_POOL_DIR;
  delete process.env.FARMSLOT_ROOT;
  delete process.env.RECIPE_LIBRARY_PATH;
  globals.bindingImports = 0;
});

afterEach(() => {
  configureHarnessAdapters(createAdapterRegistry());
  configureHarnessHost(savedHost);
  process.env = { ...savedEnv };
  for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  delete globals.bindingImports;
  delete globals.bindingHost;
  delete globals.bindingLibraries;
});

test('discovery reads metadata without importing provider or task code', async () => {
  const directory = root();
  project(directory);
  write(directory, 'task-code.mjs', 'throw new Error("task code must not load");');
  const context = await resolveProjectContext({ tokens: [], cwd: directory, load: { env: {} } });
  assert.equal(context.project?.provider.authority, 'discovered');
  assert.equal(globals.bindingImports, 0);
  await assert.rejects(loadProjectProvider(context), { code: 'PROVIDER_UNAUTHORIZED' });
  assert.equal(globals.bindingImports, 0);
});

test('configured headless provider loads and registers with provider host paths', async () => {
  const directory = root();
  const config = project(directory);
  const context = await resolveProjectContext({
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    load: { env: {} },
  });
  assert.equal(globals.bindingImports, 0);
  const provider = await loadProjectProvider(context, { command: 'doctor' });
  assert.equal(provider.runtime.headless, true);
  assert.equal(harnessAdapters().get('headless'), provider.runtime);
  assert.equal((await provider.runtime.runtimeStatus(directory)).decision, 'ready');
  assert.equal(typeof provider.cancel, 'function');
  assert.equal(typeof provider.finalize, 'function');
  assert.equal(harnessHost().name, 'farmslot recipe');
  assert.equal(harnessHost().recipeEnvPrefix, 'FIXTURE_RECIPE');
  assert.equal(harnessHost().packageRoot, directory);
});

test('installed provider package is authorized independently of discovered checkout metadata', async () => {
  const directory = root();
  project(directory);
  const code = fs.readFileSync(path.join(directory, 'provider.mjs'), 'utf8');
  write(
    directory,
    'node_modules/installed-provider/package.json',
    JSON.stringify({ name: 'installed-provider', version: '1.0.0', exports: './index.mjs' }),
  );
  write(directory, 'node_modules/installed-provider/index.mjs', code);
  project(directory, {
    recipe: {
      adapter: 'headless',
      provider: { module: 'installed-provider', package: 'installed-provider' },
    },
  });
  const context = await resolveProjectContext({ tokens: [], cwd: directory, load: { env: {} } });
  assert.equal(context.project?.provider.authority, 'installed');
  assert.equal(context.project?.provider.version, '1.0.0');
  const provider = await loadProjectProvider(context);
  assert.equal(provider.runtime.headless, true);
});

test('operator authorization loads discovered provider without authorizing discovered libraries', async () => {
  const directory = root();
  fs.mkdirSync(path.join(directory, 'team'));
  project(directory, {
    recipe: {
      adapter: 'headless',
      provider: { module: 'provider.mjs' },
      libraries: [{ name: 'team', source: 'team', owner: 'team' }],
    },
  });
  const context = await resolveProjectContext({ tokens: [], cwd: directory, load: { env: {} } });
  if (context.project?.libraries[0]) context.project.libraries[0].origin = 'flag';
  await loadProjectProvider(context, { authorizedProviders: ['provider.mjs'] });
  assert.equal(globals.bindingImports, 1);
  assert.deepEqual(globals.bindingLibraries, []);
});

test('multiple project matches refuse until explicitly selected', async () => {
  const directory = root();
  const first = project(directory);
  const second = { ...first, name: 'second' };
  const options = {
    tokens: [],
    cwd: directory,
    projects: [
      { config: first, root: directory },
      { config: second, root: directory },
    ],
    load: { env: {} },
  };
  await assert.rejects(resolveProjectContext(options), { code: 'PROJECT_AMBIGUOUS' });
  const context = await resolveProjectContext({ ...options, tokens: ['--project', 'second'] });
  assert.equal(context.project?.name, 'second');
  assert.equal(context.project?.source, 'flag');
  assert.equal(globals.bindingImports, 0);
});

test('missing provider declaration and missing installed module refuse', async () => {
  const directory = root();
  project(directory, { recipe: undefined });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory }), {
    code: 'PROVIDER_MISSING',
  });
  project(directory, { recipe: { provider: { module: './absent.mjs' } } });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory }), {
    code: 'PROVIDER_MISSING',
  });
  assert.equal(globals.bindingImports, 0);
});

test('ambiguous apps and incompatible runtime targets refuse', async () => {
  const directory = root();
  const config = project(directory, { apps: ['apps/a', 'apps/b'] });
  fs.mkdirSync(path.join(directory, 'apps/a'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'apps/b'), { recursive: true });
  const options = {
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    load: { env: {} },
  };
  await assert.rejects(resolveProjectContext(options), { code: 'APP_AMBIGUOUS' });
  await assert.rejects(resolveProjectContext({ ...options, tokens: ['--app', 'apps/c'] }), {
    code: 'APP_INCOMPATIBLE',
  });
  const context = await resolveProjectContext({
    ...options,
    tokens: ['--app', 'apps/a', '--adapter', 'unsupported'],
  });
  await assert.rejects(loadProjectProvider(context), { code: 'TARGET_INCOMPATIBLE' });
});

test('provider source drift and forged report authority refuse before import', async () => {
  process.env.FARMSLOT_RECIPE_CACHE_DIR = root();
  await withPreparedSourceWitness(async () => {
    const directory = root();
    const config = project(directory);
    const context = await resolveProjectContext({
      tokens: [],
      cwd: directory,
      projects: [{ config, root: directory }],
      load: { env: {} },
    });
    write(directory, 'provider.mjs', 'throw new Error("changed code must not execute");');
    await assert.rejects(loadProjectProvider(context), { code: 'PROVIDER_SOURCE_CHANGED' });
    await assert.rejects(loadProjectProvider(structuredClone(context)), {
      code: 'PROVIDER_MISSING',
    });
    assert.equal(globals.bindingImports, 0);
  });
});

test('a fresh binding cannot label previously imported provider code with a changed identity', async () => {
  const directory = root();
  const config = project(directory);
  const options = {
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    load: { env: {} },
  };
  await loadProjectProvider(await resolveProjectContext(options));
  write(directory, 'provider.mjs', 'throw new Error("changed source must not load");');
  const changed = await resolveProjectContext(options);
  await assert.rejects(loadProjectProvider(changed), { code: 'PROVIDER_SOURCE_CHANGED' });
  assert.equal(globals.bindingImports, 1);
});

test('provider revision and package source identity are checked without imports', async () => {
  const directory = root();
  project(directory, { recipe: { provider: { module: 'provider.mjs', revision: 'pinned-sha' } } });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory }), {
    code: 'SOURCE_REVISION_MISMATCH',
  });
  write(
    directory,
    'node_modules/installed-provider/package.json',
    JSON.stringify({ name: 'installed-provider', version: '1.0.0', exports: './index.mjs' }),
  );
  write(
    directory,
    'node_modules/installed-provider/index.mjs',
    'throw new Error("wrong package must not execute");',
  );
  project(directory, {
    recipe: { provider: { module: 'installed-provider', package: 'wrong-provider' } },
  });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory }), {
    code: 'PROVIDER_SOURCE_MISMATCH',
  });
  assert.equal(globals.bindingImports, 0);
});

test('provider package aliases bind a renamed provider root before any decoy install', async () => {
  const pack = root();
  const host = root();
  project(pack);
  const code = fs.readFileSync(path.join(pack, 'provider.mjs'), 'utf8');
  const manifest = (name: string) =>
    JSON.stringify({
      name,
      version: '2.0.0',
      type: 'module',
      exports: { './provider': './provider.mjs' },
    });
  // Node caches package.json per process, so each package name gets its own provider root.
  const checkout = (name: string, parent = host) => {
    const directory = path.join(parent, name.replace(/[@/]/gu, '_'));
    write(directory, 'package.json', manifest(name));
    write(directory, 'provider.mjs', code);
    return directory;
  };
  write(host, 'node_modules/@deeeed/probe-harness/package.json', manifest('@deeeed/probe-harness'));
  write(host, 'node_modules/@deeeed/probe-harness/provider.mjs', 'throw new Error("decoy");');
  const provider: ProviderDeclaration = {
    module: '@deeeed/probe-harness/provider',
    package: '@deeeed/probe-harness',
    root: { env: 'PROBE_HARNESS_ROOT' },
  };
  const aliased: ProviderDeclaration = { ...provider, packageAliases: ['@org/probe-harness'] };
  const bind = (declaration: ProviderDeclaration, providerRoot: string) => {
    const config = project(pack, { recipe: { adapter: 'headless', provider: declaration } });
    return resolveProjectContext({
      tokens: [],
      cwd: pack,
      projects: [{ config, root: pack }],
      load: { env: { PROBE_HARNESS_ROOT: providerRoot } },
    });
  };

  const renamedRoot = checkout('@org/probe-harness');
  const renamed = await bind(aliased, renamedRoot);
  assert.equal(renamed.project?.provider.root, renamedRoot);
  assert.equal(renamed.project?.provider.package, '@org/probe-harness');
  assert.equal(renamed.project?.provider.module, path.join(renamedRoot, 'provider.mjs'));
  assert.equal((await loadProjectProvider(renamed)).runtime.headless, true);

  const declaredRoot = checkout('@deeeed/probe-harness');
  const declared = await bind(aliased, declaredRoot);
  assert.equal(declared.project?.provider.package, '@deeeed/probe-harness');
  assert.equal(declared.project?.provider.module, path.join(declaredRoot, 'provider.mjs'));

  // Outside the decoy's tree: an unlisted package name is refused, and without the alias
  // a renamed root has no module for the declared package.
  const isolated = root();
  write(
    isolated,
    'node_modules/@deeeed/probe-harness/package.json',
    manifest('@other/probe-harness'),
  );
  write(isolated, 'node_modules/@deeeed/probe-harness/provider.mjs', 'throw new Error("decoy");');
  await assert.rejects(bind(aliased, checkout('@other/probe-harness', isolated)), {
    code: 'PROVIDER_SOURCE_MISMATCH',
    message: /not @deeeed\/probe-harness or @org\/probe-harness/u,
  });
  await assert.rejects(bind(provider, checkout('@org/probe-harness', root())), {
    code: 'PROVIDER_MISSING',
  });
  assert.equal(globals.bindingImports, 1);
});

test('provider package aliases resolve an installed renamed package and still refuse when none exist', async () => {
  const directory = root();
  project(directory);
  const code = fs.readFileSync(path.join(directory, 'provider.mjs'), 'utf8');
  const provider = {
    module: '@deeeed/probe-harness/provider',
    package: '@deeeed/probe-harness',
    packageAliases: ['@org/probe-harness'],
  };
  project(directory, { recipe: { adapter: 'headless', provider } });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory }), {
    code: 'PROVIDER_MISSING',
  });
  write(
    directory,
    'node_modules/@org/probe-harness/package.json',
    JSON.stringify({
      name: '@org/probe-harness',
      version: '2.0.0',
      exports: { './provider': './index.mjs' },
    }),
  );
  write(directory, 'node_modules/@org/probe-harness/index.mjs', code);
  const context = await resolveProjectContext({ tokens: [], cwd: directory });
  assert.equal(context.project?.provider.authority, 'installed');
  assert.equal(context.project?.provider.package, '@org/probe-harness');
});

test('a locked provider materialization never binds an alias installed outside it', async () => {
  const host = root();
  const materialized = path.join(host, 'materialized');
  const commit = 'a'.repeat(40);
  const pack = root();
  project(pack);
  const code = fs.readFileSync(path.join(pack, 'provider.mjs'), 'utf8');
  const manifest = (name: string) =>
    JSON.stringify({
      name,
      version: '2.0.0',
      type: 'module',
      exports: { './provider': './provider.mjs' },
    });
  write(host, 'node_modules/@org/probe-harness/package.json', manifest('@org/probe-harness'));
  write(host, 'node_modules/@org/probe-harness/provider.mjs', 'throw new Error("external");');
  write(materialized, 'package.json', JSON.stringify({ name: 'materialized', version: '1.0.0' }));
  const config = project(pack, {
    recipe: {
      adapter: 'headless',
      provider: {
        module: '@deeeed/probe-harness/provider',
        package: '@deeeed/probe-harness',
        packageAliases: ['@org/probe-harness'],
        root: { sourceId: 'harness', entry: '.' },
        revision: commit,
        exactRevision: true,
      },
    },
  });
  const bind = (tree: string) =>
    resolveProjectContext({
      tokens: [],
      cwd: pack,
      projects: [{ config, root: pack }],
      load: { env: {} },
      resolveSourceBinding: () => ({ root: tree, commit, lockDigest: 'b'.repeat(64) }),
    });
  await assert.rejects(bind(materialized), { code: 'PROVIDER_MISSING' });

  // Node caches package.json per process, so the in-root provider is a separate materialization.
  const complete = path.join(host, 'complete');
  write(complete, 'package.json', manifest('@org/probe-harness'));
  write(complete, 'provider.mjs', code);
  const context = await bind(complete);
  assert.equal(context.project?.provider.module, path.join(complete, 'provider.mjs'));
  assert.equal(context.project?.provider.identity.head, commit);
  assert.equal((await loadProjectProvider(context)).runtime.headless, true);
});

test('a provider package without the subpath export falls through to an alias that has it', async () => {
  const exportsOnly = (name: string, exports: Record<string, string>) =>
    JSON.stringify({ name, version: '2.0.0', type: 'module', exports });
  const provider = {
    module: '@deeeed/probe-harness/provider',
    package: '@deeeed/probe-harness',
    packageAliases: ['@org/probe-harness'],
  };
  const install = (directory: string, aliasExports: Record<string, string>) => {
    project(directory, { recipe: { adapter: 'headless', provider } });
    const code = fs.readFileSync(path.join(directory, 'provider.mjs'), 'utf8');
    for (const [name, exports] of [
      ['@deeeed/probe-harness', { '.': './index.mjs' }],
      ['@org/probe-harness', aliasExports],
    ] as const) {
      write(directory, `node_modules/${name}/package.json`, exportsOnly(name, exports));
      write(directory, `node_modules/${name}/index.mjs`, code);
      write(directory, `node_modules/${name}/provider.mjs`, code);
    }
  };
  const aliased = root();
  install(aliased, { './provider': './provider.mjs' });
  const context = await resolveProjectContext({ tokens: [], cwd: aliased });
  assert.equal(context.project?.provider.package, '@org/probe-harness');

  const neither = root();
  install(neither, { '.': './index.mjs' });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: neither }), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  });
});

test('library overrides retain ordering and configured source provenance', async () => {
  const directory = root();
  const override = root();
  const environment = root();
  fs.mkdirSync(path.join(directory, 'team'));
  fs.mkdirSync(path.join(directory, 'other'));
  const config = project(directory, {
    recipe: {
      adapter: 'headless',
      provider: { module: 'provider.mjs' },
      libraries: [
        { name: 'team', source: 'team', owner: 'team' },
        { name: 'other', source: 'other', owner: 'other' },
      ],
    },
  });
  const context = await resolveProjectContext({
    tokens: ['--library', `team=${override}`],
    cwd: directory,
    projects: [{ config, root: directory }],
    load: { env: { RECIPE_LIBRARY_PATH: `env=${environment}` } },
  });
  assert.deepEqual(
    context.project?.libraries.map((library) => library.name),
    ['team', 'env', 'other'],
  );
  assert.equal(context.project?.libraries[0]?.origin, 'flag');
  assert.equal(context.project?.libraries[0]?.overrides, path.join(directory, 'team'));
  assert.deepEqual(context.project?.libraries[0]?.overriddenSource, {
    root: path.join(directory, 'team'),
    owner: 'team',
    revision: undefined,
  });
  assert.equal(context.project?.libraries[2]?.owner, 'other');
  assert.equal(context.project?.libraries[2]?.provenance?.path, path.join(directory, 'other'));
  assert.equal(context.project?.libraries[2]?.provenance?.trust, 'unknown');
});

test('configured libraries require owners and reject unmatched revision pins', async () => {
  const directory = root();
  fs.mkdirSync(path.join(directory, 'team'));
  project(directory, {
    recipe: {
      provider: { module: 'provider.mjs' },
      libraries: [{ name: 'team', source: 'team', owner: '' }],
    },
  });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory, load: { env: {} } }), {
    code: 'LIBRARY_OWNER_MISSING',
  });
  project(directory, {
    recipe: {
      provider: { module: 'provider.mjs' },
      libraries: [{ name: 'team', source: 'team', owner: 'team', revision: 'pinned-sha' }],
    },
  });
  await assert.rejects(resolveProjectContext({ tokens: [], cwd: directory, load: { env: {} } }), {
    code: 'SOURCE_REVISION_MISMATCH',
  });
});

test('checkout runtime binding takes precedence over pool project and flags take precedence over both', async () => {
  const directory = root();
  const poolDirectory = root();
  const config = project(directory);
  const other = { ...config, name: 'pool-project' };
  write(
    directory,
    'temp/recipe/runtime/agentic-runtime.json',
    JSON.stringify({ repoRoot: directory, project: 'headless' }),
  );
  write(
    poolDirectory,
    'local.json',
    JSON.stringify({
      host: 'localhost',
      project: 'pool-project',
      slots: [{ id: 'one', repo: directory }],
    }),
  );
  const options = {
    tokens: [],
    cwd: directory,
    projects: [
      { config, root: directory },
      { config: other, root: directory },
    ],
    slotPoolDir: poolDirectory,
    load: { env: {} },
  };
  const bound = await resolveProjectContext(options);
  assert.equal(bound.project?.name, 'headless');
  assert.equal(bound.project?.source, 'binding');
  const flagged = await resolveProjectContext({
    ...options,
    tokens: ['--project', 'pool-project'],
  });
  assert.equal(flagged.project?.name, 'pool-project');
  assert.equal(flagged.project?.source, 'flag');
});

test('strict slot ambiguity and explicit selection survive project resolution', async () => {
  const directory = root();
  const poolDirectory = root();
  const config = project(directory);
  write(
    poolDirectory,
    'local.json',
    JSON.stringify({
      host: 'localhost',
      project: 'headless',
      slots: [
        { id: 'one', repo: directory },
        { id: 'two', repo: directory },
      ],
    }),
  );
  const options = {
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    slotPoolDir: poolDirectory,
    load: { env: {} },
  };
  await assert.rejects(resolveProjectContext(options), { code: 'SLOT_AMBIGUOUS' });
  const selected = await resolveProjectContext({ ...options, tokens: ['--slot', 'two'] });
  assert.equal(selected.slot?.value, 'two');
});

test('git subdirectories resolve the root and selected monorepo app', async () => {
  const directory = root();
  const config = project(directory, { apps: ['apps/a', 'apps/b'] });
  fs.mkdirSync(path.join(directory, 'apps/a/src'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'apps/b'), { recursive: true });
  write(directory, 'apps/a/src/index.ts', 'export {};');
  // A fixture-only commit gives sourceSnapshot a real HEAD.
  execFileSync('git', ['-C', directory, 'init', '-q']);
  execFileSync('git', ['-C', directory, 'add', '.']);
  execFileSync('git', [
    '-C',
    directory,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  ]);
  const context = await resolveProjectContext({
    tokens: [],
    cwd: path.join(directory, 'apps/a/src'),
    projects: [{ config, root: directory }],
    load: { env: {} },
  });
  assert.equal(context.project?.checkoutRoot, directory);
  assert.equal(context.project?.app, 'apps/a');
  assert.equal(context.target.value, path.join(directory, 'apps/a'));
  const head = execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  assert.match(head, /^[a-f0-9]{40}$/u);
  const explicit = await resolveProjectContext({
    tokens: ['--target', path.join(directory, 'apps/b')],
    cwd: os.tmpdir(),
    projects: [{ config, root: directory }],
    load: { env: {} },
  });
  assert.equal(explicit.project?.app, 'apps/b');
  assert.equal(explicit.target.value, path.join(directory, 'apps/b'));
  config.recipe!.libraries = [{ name: 'app', source: 'apps/a', owner: 'team' }];
  const options = {
    tokens: [],
    cwd: path.join(directory, 'apps/a/src'),
    projects: [{ config, root: directory }],
    load: { env: {} },
  };
  await assert.rejects(resolveProjectContext(options), { code: 'SOURCE_REVISION_MISSING' });
  config.recipe!.libraries[0]!.revision = head;
  const pinned = await resolveProjectContext(options);
  assert.equal(pinned.project?.libraries[0]?.provenance?.revision, head);
});

test('configured default resolves relative targets and registered projectsDir without imports', async () => {
  const directory = root();
  const registry = root();
  const pack = path.join(registry, 'headless');
  fs.mkdirSync(pack);
  const config = project(pack);
  write(
    pack,
    'project.json',
    JSON.stringify({
      ...config,
      repoUrl: undefined,
      repo_url: '',
      paths: { runtime_dir: '.runtime', artifact_dir: 'artifacts' },
    }),
  );
  fs.mkdirSync(path.join(directory, 'checkout'));
  const context = await resolveProjectContext({
    tokens: ['--target', 'checkout'],
    cwd: directory,
    projectsDir: registry,
    defaultProject: 'headless',
    load: { env: {} },
  });
  assert.equal(context.project?.source, 'default');
  assert.equal(context.target.value, path.join(directory, 'checkout'));
  assert.equal(context.project?.provider.authority, 'configured');
  assert.equal(context.project?.runtimeDir, 'temp/recipe/runtime');
  assert.equal(context.project?.farmRuntimeDir, '.runtime');
  assert.equal(context.project?.artifactDir, 'artifacts');
  assert.equal(globals.bindingImports, 0);
});

test('an explicit project with an incompatible checkout origin is refused', async () => {
  const directory = root();
  const config = project(directory, { repoUrl: 'https://example.invalid/correct.git' });
  execFileSync('git', ['-C', directory, 'init', '-q']);
  execFileSync('git', [
    '-C',
    directory,
    'remote',
    'add',
    'origin',
    'https://example.invalid/wrong.git',
  ]);
  await assert.rejects(
    resolveProjectContext({
      tokens: ['--project', 'headless'],
      cwd: directory,
      projects: [{ config, root: directory }],
    }),
    { code: 'PROJECT_INCOMPATIBLE' },
  );
  assert.equal(globals.bindingImports, 0);
});

test('registered project matches HTTPS and SSH origins for the same repository', async () => {
  const directory = root();
  const registered = root();
  const config = project(registered, { repoUrl: 'git@github.com:example/project.git' });
  execFileSync('git', ['init', '-q', directory]);
  execFileSync('git', [
    '-C',
    directory,
    'remote',
    'add',
    'origin',
    'https://github.com/example/project.git',
  ]);
  const context = await resolveProjectContext({
    tokens: [],
    cwd: directory,
    projects: [{ config, root: registered }],
    load: { env: {} },
  });
  assert.equal(context.project?.name, 'headless');
  assert.equal(context.project?.provider.authority, 'configured');
});

test('unmapped infrastructure slot platform leaves the project runtime default intact', async () => {
  const directory = root();
  const poolDirectory = root();
  const config = project(directory);
  write(
    poolDirectory,
    'local.json',
    JSON.stringify({
      host: 'localhost',
      project: 'headless',
      slots: [{ id: 'one', repo: directory, platform: 'cli' }],
    }),
  );
  const context = await resolveProjectContext({
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    slotPoolDir: poolDirectory,
    load: { env: {} },
  });
  assert.equal(context.adapter?.value, 'headless');
  assert.equal(context.adapter?.source, 'default');
});

test('configured pool environment roots bind external provider and library without ambient paths', async () => {
  const checkout = root();
  const pack = root();
  const providerRoot = root();
  const libraryRoot = root();
  const pool = root();
  project(providerRoot);
  write(
    providerRoot,
    'package.json',
    JSON.stringify({
      name: 'example-provider',
      type: 'module',
      exports: { './provider': './provider.mjs' },
    }),
  );
  const config = project(pack, {
    recipe: {
      adapter: 'headless',
      provider: {
        module: 'example-provider/provider',
        package: 'example-provider',
        root: { env: 'EXAMPLE_PROVIDER_ROOT' },
      },
      libraries: [{ name: 'team', source: { env: 'EXAMPLE_LIBRARY_ROOT' }, owner: 'team' }],
    },
  });
  write(
    pool,
    'local.json',
    JSON.stringify({
      host: 'localhost',
      project: 'headless',
      env: { EXAMPLE_PROVIDER_ROOT: providerRoot, EXAMPLE_LIBRARY_ROOT: libraryRoot },
      slots: [{ id: 'one', repo: checkout }],
    }),
  );
  const context = await resolveProjectContext({
    tokens: [],
    cwd: checkout,
    projects: [{ config, root: pack }],
    slotPoolDir: pool,
    load: { env: {} },
  });
  assert.equal(context.project?.provider.root, providerRoot);
  assert.equal(context.project?.libraries[0]?.root, libraryRoot);
  assert.equal(process.env.EXAMPLE_PROVIDER_ROOT, undefined);
  const provider = await loadProjectProvider(context);
  assert.equal(provider.runtime.headless, true);
  assert.equal(globals.bindingLibraries?.length, 1);
  const staleEnvironment = await resolveProjectContext({
    tokens: [],
    cwd: checkout,
    projects: [{ config, root: pack }],
    slotPoolDir: pool,
    load: { env: { EXAMPLE_PROVIDER_ROOT: path.join(providerRoot, 'missing') } },
  });
  assert.equal(staleEnvironment.project?.provider.root, providerRoot);
});

test('discovered environment root references refuse before reading operator values or importing', async () => {
  const directory = root();
  project(directory, {
    recipe: {
      adapter: 'headless',
      provider: { module: 'provider.mjs', root: { env: 'EXAMPLE_PRIVATE_VALUE' } },
    },
  });
  await assert.rejects(
    resolveProjectContext({
      tokens: [],
      cwd: directory,
      load: { env: { EXAMPLE_PRIVATE_VALUE: 'must-not-read' } },
    }),
    { code: 'SOURCE_UNAUTHORIZED' },
  );
  assert.equal(globals.bindingImports, 0);
});

test('missing declared and overridden library paths return the same structured refusal', async () => {
  const directory = root();
  const config = project(directory);
  const options = { cwd: directory, projects: [{ config, root: directory }], load: { env: {} } };
  config.recipe!.libraries = [{ name: 'team', source: 'missing', owner: 'team' }];
  await assert.rejects(resolveProjectContext({ ...options, tokens: [] }), {
    code: 'SOURCE_ROOT_MISSING',
  });
  config.recipe!.libraries = [];
  await assert.rejects(
    resolveProjectContext({ ...options, tokens: ['--library', `team=${directory}/missing`] }),
    { code: 'SOURCE_ROOT_MISSING' },
  );
});

test('project metadata without paths uses the schema defaults for farm state and artifacts', async () => {
  const directory = root();
  const config = project(directory);
  write(directory, 'project.json', JSON.stringify({ ...config, paths: undefined }));
  const context = await resolveProjectContext({ cwd: directory, tokens: [], load: { env: {} } });
  assert.equal(context.project?.farmRuntimeDir, '.agent');
  assert.equal(context.project?.artifactDir, '.task');
  assert.equal(context.project?.runtimeDir, 'temp/recipe/runtime');
});

test('ignored compiled provider bytes cannot retain a checked source identity', async () => {
  const directory = root();
  const config = project(directory, {
    recipe: { provider: { module: 'dist/provider.mjs' }, adapter: 'headless' },
    paths: { runtimeDir: 'dist/runtime', artifactDir: 'artifacts' },
  });
  write(directory, '.gitignore', 'dist/\n');
  write(
    directory,
    'dist/provider.mjs',
    fs.readFileSync(path.join(directory, 'provider.mjs'), 'utf8'),
  );
  execFileSync('git', ['init', '-q', directory]);
  execFileSync('git', ['-C', directory, 'add', '.']);
  execFileSync('git', [
    '-C',
    directory,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Fixture',
  ]);
  const context = await resolveProjectContext({
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    load: { env: {} },
  });
  const tracked = sourceSnapshot(directory).sourceFingerprint;
  write(directory, 'dist/runtime/state.json', '{}');
  await loadProjectProvider(context);
  fs.appendFileSync(path.join(directory, 'dist/provider.mjs'), '\n// Changed delivery bytes.\n');
  assert.equal(sourceSnapshot(directory).sourceFingerprint, tracked);
  await assert.rejects(loadProjectProvider(context), { code: 'PROVIDER_SOURCE_CHANGED' });
  assert.equal(globals.bindingImports, 1);
});

test('nested SDK snapshots retain ignored delivery bytes without duplicate hashing', () => {
  const repository = root();
  const sdk = path.join(repository, 'sdk');
  write(sdk, 'package.json', '{"name":"example-sdk"}');
  write(repository, '.gitignore', 'sdk/dist/\n');
  execFileSync('git', ['init', '-q', repository]);
  execFileSync('git', ['-C', repository, 'add', '.']);
  execFileSync('git', [
    '-C',
    repository,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Fixture',
  ]);
  write(sdk, 'dist/index.js', 'export const policy = "original";');
  const module = path.join(sdk, 'dist/index.js');
  const before = providerSourceSnapshot(sdk, module);
  fs.writeFileSync(module, 'export const policy = "changed";');
  const after = providerSourceSnapshot(sdk, module);
  assert.equal(before.head, after.head);
  assert.equal(before.status, after.status);
  assert.notEqual(before.sourceFingerprint, after.sourceFingerprint);
  assert.equal(after.sourceFingerprint, inputSourceSnapshot(sdk).sourceFingerprint);
  assert.equal(
    providerSourceSnapshot(sdk, module, [repository]).sourceFingerprint,
    after.sourceFingerprint,
  );
});

test('locked provider and library revisions use attested commits without Git metadata', async () => {
  const directory = root();
  const helper = root();
  const library = root();
  const commit = 'a'.repeat(40);
  project(helper);
  const config = project(directory, {
    recipe: {
      adapter: 'headless',
      provider: {
        module: 'provider.mjs',
        root: { sourceId: 'helper', entry: '.' },
        revision: commit,
      },
      libraries: [
        {
          name: 'team',
          source: { sourceId: 'library', entry: '.' },
          owner: 'team',
          revision: commit,
        },
      ],
    },
  });
  const options = {
    tokens: [],
    cwd: directory,
    projects: [{ config, root: directory }],
    load: { env: {} },
    resolveSourceBinding: (selection: { sourceId: string; entry: string }) => ({
      root: selection.sourceId === 'helper' ? helper : library,
      commit,
      lockDigest: 'b'.repeat(64),
    }),
  };
  const context = await resolveProjectContext(options);
  assert.equal(context.project?.provider.identity.head, commit);
  assert.equal(context.project?.libraries[0].identity.head, commit);
  // A binding records the unattested snapshot of the exported tree, which has no head.
  assert.deepEqual(
    await libraryRevisions([libraryIdentity('team', library, library)], context, helper),
    [{ name: 'team', revision: commit, dirty: false }],
  );
  assert.equal(globals.bindingImports, 0);
  await loadProjectProvider(context);
  assert.equal(globals.bindingImports, 1);
  fs.appendFileSync(path.join(helper, 'provider.mjs'), '\n// changed delivery bytes\n');
  await assert.rejects(loadProjectProvider(context), { code: 'PROVIDER_SOURCE_CHANGED' });
  const wrong = {
    ...config,
    recipe: {
      ...config.recipe!,
      libraries: [{ ...config.recipe!.libraries![0], revision: 'c'.repeat(40) }],
    },
  };
  await assert.rejects(
    resolveProjectContext({ ...options, projects: [{ config: wrong, root: directory }] }),
    { code: 'SOURCE_REVISION_MISMATCH' },
  );
});

test('domain-scoped recipe libraries are skipped cleanly for non-matching domains', async () => {
  const directory = root();
  const perpsLibrary = root();
  write(perpsLibrary, 'README.md', 'perps library');
  execFileSync('git', ['-C', perpsLibrary, 'init', '-q']);
  execFileSync('git', ['-C', perpsLibrary, 'add', '.']);
  execFileSync('git', [
    '-C',
    perpsLibrary,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Initial',
  ]);
  const head = execFileSync('git', ['-C', perpsLibrary, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  // Dirty the checkout and also pin a mismatched revision to prove non-matching domains skip
  // revision/existence checks completely.
  fs.appendFileSync(path.join(perpsLibrary, 'README.md'), '\ndirty\n');
  const mismatchedSha = head === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40);

  const config = project(directory, {
    recipe: {
      adapter: 'headless',
      domain: 'perps',
      provider: { module: 'provider.mjs' },
      libraries: [
        {
          name: 'perps',
          source: { env: 'PERPS_LIB_ROOT' },
          owner: 'perps',
          revision: mismatchedSha,
          domains: ['perps'],
        },
      ],
    },
  });

  const baseOptions = {
    cwd: directory,
    projects: [{ config, root: directory }],
  };

  // Skipped when active domain is "generic" or "confirmations" (via env, flag, or option),
  // even when the checkout is dirty/mismatched or its env var is missing altogether.
  const genericEnv = await resolveProjectContext({
    ...baseOptions,
    tokens: [],
    load: { env: { FARMSLOT_DOMAIN: 'generic', PERPS_LIB_ROOT: perpsLibrary } },
  });
  assert.deepEqual(genericEnv.project?.libraries, []);

  const confirmationsFlag = await resolveProjectContext({
    ...baseOptions,
    tokens: ['--domain', 'confirmations'],
    load: { env: {} },
  });
  assert.deepEqual(confirmationsFlag.project?.libraries, []);

  const explicitOption = await resolveProjectContext({
    ...baseOptions,
    tokens: [],
    domain: 'Confirmations',
    load: { env: { PERPS_LIB_ROOT: path.join(directory, 'does-not-exist') } },
  });
  assert.deepEqual(explicitOption.project?.libraries, []);

  // Still enforces revision check when active domain matches "perps" (case-insensitive, trimmed),
  // as well as when falling back to project recipe.domain ("perps").
  await assert.rejects(
    resolveProjectContext({
      ...baseOptions,
      tokens: [],
      load: { env: { FARMSLOT_DOMAIN: ' PERPS ', PERPS_LIB_ROOT: perpsLibrary } },
    }),
    { code: 'SOURCE_REVISION_MISMATCH' },
  );
  await assert.rejects(
    resolveProjectContext({
      ...baseOptions,
      tokens: [],
      load: { env: { PERPS_LIB_ROOT: perpsLibrary } },
    }),
    { code: 'SOURCE_REVISION_MISMATCH' },
  );

  // Mounts cleanly when revision matches and active domain is "perps".
  const matchingConfig = {
    ...config,
    recipe: {
      ...config.recipe!,
      libraries: [{ ...config.recipe!.libraries![0]!, revision: head }],
    },
  };
  const perpsMatched = await resolveProjectContext({
    cwd: directory,
    projects: [{ config: matchingConfig, root: directory }],
    tokens: [],
    load: { env: { FARMSLOT_DOMAIN: 'Perps', PERPS_LIB_ROOT: perpsLibrary } },
  });
  assert.equal(perpsMatched.project?.libraries.length, 1);
  assert.equal(perpsMatched.project?.libraries[0]?.name, 'perps');
});

test('recipe libraries with omitted or empty domains preserve backward-compatible loading across all domains', async () => {
  const directory = root();
  fs.mkdirSync(path.join(directory, 'shared'));
  fs.mkdirSync(path.join(directory, 'empty-domains'));
  const config = project(directory, {
    recipe: {
      adapter: 'headless',
      provider: { module: 'provider.mjs' },
      libraries: [
        { name: 'shared', source: 'shared', owner: 'core' },
        { name: 'empty-domains', source: 'empty-domains', owner: 'core', domains: [] },
        { name: 'perps-only', source: 'missing-perps', owner: 'perps', domains: ['perps'] },
      ],
    },
  });

  for (const env of [{}, { FARMSLOT_DOMAIN: 'generic' }, { FARMSLOT_DOMAIN: 'confirmations' }]) {
    const context = await resolveProjectContext({
      cwd: directory,
      projects: [{ config, root: directory }],
      tokens: [],
      load: { env },
    });
    assert.deepEqual(
      context.project?.libraries.map((library) => library.name),
      ['shared', 'empty-domains'],
    );
  }
});

test('runtime and slot domains take precedence over ambient FARMSLOT_DOMAIN and emit skip diagnostics', async () => {
  const directory = root();
  const poolDirectory = root();
  const customOverride = root();
  const config = project(directory, {
    recipe: {
      adapter: 'headless',
      domain: 'perps',
      provider: { module: 'provider.mjs' },
      libraries: [
        {
          name: 'perps',
          source: { env: 'MISSING_PERPS_ROOT' },
          owner: 'perps',
          revision: 'a'.repeat(40),
          domains: ['perps'],
        },
      ],
    },
  });
  write(
    poolDirectory,
    'local.json',
    JSON.stringify({
      host: 'localhost',
      project: 'headless',
      slots: [{ id: 'slot-1', repo: directory, domain: 'confirmations' }],
    }),
  );

  let stderr = '';
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    // Slot domain ("confirmations") overrides stale ambient FARMSLOT_DOMAIN="perps".
    const fromSlot = await resolveProjectContext({
      cwd: directory,
      projects: [{ config, root: directory }],
      slotPoolDir: poolDirectory,
      tokens: [],
      load: { env: { FARMSLOT_DOMAIN: 'perps' } },
    });
    assert.deepEqual(fromSlot.project?.libraries, []);
    assert.match(stderr, /skipping library "perps".*active domain: confirmations/);

    // Runtime binding domain ("generic") also overrides stale ambient FARMSLOT_DOMAIN="perps".
    stderr = '';
    write(
      directory,
      'temp/recipe/runtime/agentic-runtime.json',
      JSON.stringify({ repoRoot: directory, domain: 'generic' }),
    );
    const fromRuntime = await resolveProjectContext({
      cwd: directory,
      projects: [{ config, root: directory }],
      tokens: [],
      load: { env: { FARMSLOT_DOMAIN: 'perps' } },
    });
    assert.deepEqual(fromRuntime.project?.libraries, []);
    assert.match(stderr, /skipping library "perps".*active domain: generic/);

    // Explicit --library override for a skipped domain-scoped library emits a warning while keeping the override.
    stderr = '';
    const withOverride = await resolveProjectContext({
      cwd: directory,
      projects: [{ config, root: directory }],
      tokens: ['--library', `perps=${customOverride}`],
      domain: 'confirmations',
      load: { env: {} },
    });
    assert.deepEqual(
      withOverride.project?.libraries.map((library) => library.name),
      ['perps'],
    );
    assert.match(stderr, /warning: library "perps" is scoped to domain\(s\) \[perps\].*override/);
  } finally {
    process.stderr.write = originalWrite;
  }
});
