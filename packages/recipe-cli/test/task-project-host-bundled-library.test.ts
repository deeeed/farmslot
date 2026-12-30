import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { loadRecipeLibraries } from '@farmslot/recipe-runner';

import { retainTaskExecution } from '../../agent-runtime/src/task-init/execution-provenance.js';
import { readProject } from '../src/harness/context.js';
import { isPathWithin } from '../src/harness/paths.js';
import { projectTaskExecution, withTaskProjectHost } from '../src/harness/project-helpers.js';
import { type ProjectRecipeHost, withProjectRecipeHost } from '../src/harness/project-host.js';

const PROVIDER_MJS =
  "export const createProvider = () => ({ runtime: { id: 'headless', sdkVersion: 1, headless: true, packageRoot: import.meta.dirname, runtimeStatus: async () => ({ decision: 'ready', reasons: [] }), resolveSlotPorts() {}, logSources: () => [], appLogSource: () => null, devServer: { portEnv: [] }, hints: {}, runtimeContext: {}, harness: { verify: async () => ({ ok: true }) }, launch: async () => { throw new Error('unexpected launch'); }, actions: { manifestPath: () => '', semantic: [], cdpTarget: { transport: 'none' } } } });\n";

const writeFile = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
const parseBundled = (json: string) =>
  (JSON.parse(json) as { bundledLibrary?: string }).bundledLibrary;

function initGitRepo(dir: string, message: string) {
  const g = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  'init -q -b main|config user.name P|config user.email p@x|config commit.gpgsign false|add .'
    .split('|')
    .forEach((c) => g(...c.split(' ')));
  g('commit', '-qm', message);
  return g('rev-parse', 'HEAD');
}

function stripBundled<T extends { selectedConfiguration?: string }>(v: T): T {
  if (!v.selectedConfiguration) return v;
  const parsed = JSON.parse(v.selectedConfiguration) as Record<string, unknown>;
  delete parsed.bundledLibrary;
  return { ...v, selectedConfiguration: JSON.stringify(parsed) };
}

function writeProvider(dir: string, gitProvider: boolean, nestedHealth: boolean) {
  fs.mkdirSync(path.join(dir, 'library/actions'), { recursive: true });
  writeJson(path.join(dir, 'package.json'), { name: 'probe', version: '1.0.0', type: 'module' });
  writeFile(path.join(dir, 'provider.mjs'), PROVIDER_MJS);
  writeJson(path.join(dir, 'library/package.json'), { name: 'probe-mobile', version: '1.0.0' });
  if (nestedHealth) {
    writeJson(path.join(dir, 'nested-health/package.json'), { name: 'health', version: '1.0.0' });
    writeFile(
      path.join(dir, 'nested-health/recipes/headless/health/check.recipe.json'),
      '{"$schema":"https://farmslot.io/schemas/recipe-v1.schema.json","title":"Check","workflow":{"entry":"done","nodes":{"done":{"action":"end","status":"pass"}}}}',
    );
  }
  return gitProvider ? initGitRepo(dir, 'init provider') : undefined;
}

async function createFixture(t: TestContext, gitProvider: boolean, nestedHealth: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-bundled-lib-')));
  const prevHome = process.env.FARMSLOT_HOME;
  const prevRoot = process.env.FIXTURE_TEST_PROVIDER_ROOT;
  t.after(() => {
    if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.FIXTURE_TEST_PROVIDER_ROOT;
    else process.env.FIXTURE_TEST_PROVIDER_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sub = (n: string) => path.join(root, n);
  fs.mkdirSync(sub('home'));
  const checkout = sub('checkout');
  const provider = sub('provider-root');
  const nested = path.join(provider, 'nested-health');
  process.env.FARMSLOT_HOME = sub('home');
  writeFile(path.join(checkout, '.gitignore'), '.runtime\nartifacts\ntemp\n');
  writeFile(path.join(checkout, 'README.md'), 'product checkout\n');
  initGitRepo(checkout, 'init product');
  const head = writeProvider(provider, gitProvider, nestedHealth);

  const dist = sub('dist');
  writeJson(path.join(dist, 'package.json'), { name: '@farmslot/cli', version: '1.0.0' });
  writeFile(path.join(dist, 'farmslot'), '#!/usr/bin/env node\n');

  const cfgPath = path.join(sub('pack'), 'project.json');
  const lib = { name: 'health', owner: 'health', source: nested, ...(head && { revision: head }) };
  const provCfg = { module: 'provider.mjs', root: { env: 'FIXTURE_TEST_PROVIDER_ROOT' } };
  writeJson(cfgPath, {
    name: 'probe-mobile',
    repoUrl: '',
    paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
    recipe: { adapter: 'headless', provider: provCfg, ...(nestedHealth && { libraries: [lib] }) },
  });
  const poolFile = path.join(sub('pool'), 'local.json');
  const setPool = (r: string) =>
    writeJson(poolFile, {
      host: 'localhost',
      project: 'probe-mobile',
      env: { FIXTURE_TEST_PROVIDER_ROOT: r },
      slots: [{ id: 'slot-1', repo: checkout }],
    });
  setPool(provider);

  const exec = await withProjectRecipeHost(
    {
      command: 'task',
      cwd: checkout,
      tokens: ['--project', 'probe-mobile', '--target', checkout],
      projects: [{ root: sub('pack'), config: readProject(cfgPath) }],
      slotPoolDir: sub('pool'),
      load: { env: { ...process.env, FIXTURE_TEST_PROVIDER_ROOT: provider } },
    },
    (h) =>
      projectTaskExecution(h, {
        distributionRoot: dist,
        packageRoot: dist,
        executable: path.join(dist, 'farmslot'),
      }),
  );
  const retain = async (name: string, legacy: boolean) => {
    const dir = sub(name);
    fs.mkdirSync(dir, { recursive: true });
    const pin = exec.pinSelection;
    const pinSelection: typeof exec.pinSelection = pin ? (c) => stripBundled(pin(c)) : undefined;
    const receipt = await retainTaskExecution(
      dir,
      legacy ? stripBundled({ ...exec, pinSelection }) : exec,
    );
    const bPath = path.join(dir, 'inputs/recipe-binding.json');
    if (legacy) assert.equal(parseBundled(fs.readFileSync(bPath, 'utf8')), undefined);
    return { dir, receipt };
  };
  const reopen = (
    dir: string,
    invoke: (h: ProjectRecipeHost) => Promise<void>,
    o: { tokens?: string[]; env?: Record<string, string>; authorizedProviders?: string[] } = {},
  ) =>
    withTaskProjectHost(
      {
        command: 'mark',
        cwd: checkout,
        tokens: o.tokens ?? [],
        projects: [],
        slotPoolDir: sub('pool'),
        authorizedProviders: o.authorizedProviders,
        load: { env: { ...process.env, FARMSLOT_HOME: sub('home'), ...o.env } },
      },
      dir,
      invoke,
    );
  return { root, provider, nested, head, exec, retain, reopen, setPool };
}

test('re-attaches a provider-bundled library from a git pool checkout and retained pin without SOURCE_REVISION_MISSING', async (t) => {
  const f = await createFixture(t, true, false);
  const real = fs.realpathSync(f.provider);
  const lib = f.exec.bindingIdentity?.libraries[0];
  assert.ok(
    lib?.name === 'probe-mobile' && lib.head === f.head && isPathWithin(real, lib.path ?? ''),
  );

  const { dir: taskDir, receipt } = await f.retain('task-current', false);
  const retainedProvider = receipt.retainedInputs.find((e) => path.resolve(e.source) === real);
  assert.ok(retainedProvider);
  const { dir: legacyDir } = await f.retain('task-legacy', true);

  delete process.env.FIXTURE_TEST_PROVIDER_ROOT;
  const expectBundled = (expected: string) => async (h: ProjectRecipeHost) => {
    const b = h.librarySources.find((l) => l.name === 'probe-mobile');
    assert.equal(h.context.project?.provider.root, expected);
    assert.deepEqual([b?.provenance?.kind, b?.provenance?.trust], ['bundled', 'trusted']);
  };
  await f.reopen(taskDir, expectBundled(real));
  await f.reopen(taskDir, expectBundled(fs.realpathSync(retainedProvider.path)), {
    env: { FIXTURE_TEST_PROVIDER_ROOT: retainedProvider.path },
    authorizedProviders: ['provider.mjs'],
  });
  await f.reopen(legacyDir, expectBundled(real));

  // The receipt names the provider commit, unless the provider moved on before it was copied.
  const source = (value: typeof receipt) =>
    value.librarySources?.find(({ name }) => name === 'probe-mobile');
  assert.deepEqual(source(receipt), { name: 'probe-mobile', revision: f.head, dirty: false });
  writeFile(path.join(f.provider, 'library/rollout.md'), 'rolled out\n');
  execFileSync('git', ['-C', f.provider, 'add', '.']);
  execFileSync('git', ['-C', f.provider, 'commit', '-qm', 'rollout']);
  const raced = await f.retain('task-raced', false);
  assert.deepEqual(source(raced.receipt), {
    name: 'probe-mobile',
    revision: f.head,
    dirty: true,
  });
  assert.equal(raced.receipt.bindingIdentity?.libraries[0]?.path, lib.path);

  // Pruned-provider rollout: replacement in pool while original provider-root is deleted.
  const v2 = path.join(f.root, 'provider-v2');
  writeProvider(v2, true, false);
  f.setPool(v2);
  fs.rmSync(f.provider, { recursive: true, force: true });
  await f.reopen(taskDir, expectBundled(fs.realpathSync(v2)));
  await f.reopen(legacyDir, expectBundled(fs.realpathSync(v2)));
});

async function checkNested(h: ProjectRecipeHost, pin: string, hasCli: boolean) {
  const b = h.librarySources.find((l) => l.name === 'probe-mobile');
  const n = h.librarySources.find((l) => l.name === 'health');
  assert.deepEqual([b?.provenance?.kind, b?.provenance?.trust], ['bundled', 'trusted']);
  assert.deepEqual([n?.provenance?.kind, n?.provenance?.trust], ['library', 'unknown']);
  assert.equal(isPathWithin(pin, n?.root ?? ''), true);
  const loaded = await loadRecipeLibraries(h.librarySources, { adapter: 'headless' });
  assert.ok(loaded.recipes.has('health.check'));
  if (!hasCli) return;
  const entry = Array.isArray(h.cli.library) && h.cli.library.find((v) => v.startsWith('health='));
  assert.ok(entry && isPathWithin(pin, entry.slice(7)));
}

for (const gitProvider of [true, false]) {
  test(`preserves separately registered nested libraries inside provider.root (gitProvider=${gitProvider})`, async (t) => {
    const f = await createFixture(t, gitProvider, true);
    assert.equal(parseBundled(f.exec.selectedConfiguration ?? '{}'), 'probe-mobile');
    const current = await f.retain('task-new-nested', false);
    const legacy = await f.retain('task-legacy-nested', true);

    delete process.env.FIXTURE_TEST_PROVIDER_ROOT;
    for (const { dir, receipt } of [current, legacy])
      for (const tokens of [[], ['--library', `health=${f.nested}`]])
        await f.reopen(dir, (h) => checkNested(h, receipt.pin, tokens.length > 0), { tokens });
  });
}
