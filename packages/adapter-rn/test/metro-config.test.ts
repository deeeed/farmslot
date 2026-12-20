import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { installExpoRecipeScaffold, runExpoRecipeDoctor } from '../src/index.js';

interface MetroConfig {
  projectRoot?: string;
  watchFolders?: string[];
  cacheVersion?: string;
  resolver?: { blockList?: RegExp | RegExp[]; sourceExts?: string[] };
}
interface WrapOptions {
  projectRoot?: string;
  monorepoRoot?: string;
  roots?: string[];
  artifactDirs?: string[];
  extraDirs?: string[];
}
type HarnessMetroConfig = ((base: MetroConfig) => Promise<MetroConfig>) & {
  withFarmslotMetroConfig: (config: MetroConfig, options?: WrapOptions) => MetroConfig;
  createRecipeArtifactBlockList: (options?: WrapOptions) => RegExp[];
  DEFAULT_RECIPE_ARTIFACT_DIRS: readonly string[];
};

const require = createRequire(import.meta.url);
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(packageRoot, '../..');
const metroConfigPath = path.join(packageRoot, 'metro/metro-config.cjs');
const harnessMetroConfig = require(metroConfigPath) as HarnessMetroConfig;
const { withFarmslotMetroConfig, DEFAULT_RECIPE_ARTIFACT_DIRS } = harnessMetroConfig;

const ENV_KEYS = [
  'METRO_ADDITIONAL_ARTIFACT_DIRS',
  'RECIPE_RN_METRO_IGNORE_DIRS',
  'FARMSLOT_RECIPE_ARTIFACTS_DIR',
  'RECIPE_ARTIFACTS_DIR',
  'RECIPE_RN_METRO_PROJECT_ROOT',
  'RECIPE_RN_METRO_BASE_CONFIG',
  'RECIPE_RN_METRO_ENV_FINGERPRINT',
];

async function withEnv<T>(values: Record<string, string>, run: () => T | Promise<T>): Promise<T> {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Combines patterns exactly as Metro's createFileMap does, including its equal-flags rule. */
function isBlocked(config: MetroConfig, file: string): boolean {
  const list = config.resolver?.blockList ?? [];
  const patterns = Array.isArray(list) ? list : [list];
  const flags = patterns[0]?.flags ?? '';
  for (const pattern of patterns) assert.equal(pattern.flags, flags);
  return new RegExp(patterns.map((p) => `(${p.source})`).join('|') || '(?!)', flags).test(file);
}

async function temporaryMonorepo(run: (root: string, app: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'farmslot-metro-')));
  const app = path.join(root, 'apps/mobile');
  try {
    await mkdir(app, { recursive: true });
    await writeFile(path.join(root, 'package.json'), '{"workspaces":["apps/*"]}');
    await run(root, app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('blocks artifact directories only directly below each watched root', async () => {
  await withEnv({}, () =>
    temporaryMonorepo(async (root, app) => {
      const shared = path.join(root, 'packages/shared');
      const extra = path.join(root, 'packages/extra');
      const config = withFarmslotMetroConfig(
        { watchFolders: [path.join(root, 'node_modules'), shared] },
        { projectRoot: app, roots: [extra] },
      );
      for (const watched of [app, root, shared, extra]) {
        for (const dir of DEFAULT_RECIPE_ARTIFACT_DIRS) {
          assert.equal(isBlocked(config, path.join(watched, dir)), true);
          assert.equal(isBlocked(config, path.join(watched, dir, 'run/trace.json')), true);
        }
      }
      for (const allowed of [
        'node_modules/foo/temp/index.js',
        'node_modules/temp/index.js',
        'node_modules/artifacts/index.js',
        'apps/mobile/src/temp-helper.ts',
        'apps/mobile/src/temp/index.ts',
        'apps/mobile/temp-helper.ts',
        'temperature.ts',
      ]) {
        assert.equal(isBlocked(config, path.join(root, allowed)), false, allowed);
      }
      assert.equal(isBlocked(config, `/other${root}/temp/index.js`), false);
    }),
  );
});

test('merges with existing blockLists and keeps one flag set', async () => {
  await withEnv({}, () =>
    temporaryMonorepo(async (root, app) => {
      const single = withFarmslotMetroConfig(
        { resolver: { blockList: /\/generated\//i, sourceExts: ['ts'] } },
        { projectRoot: app },
      );
      assert.deepEqual(single.resolver?.sourceExts, ['ts']);
      assert.equal(isBlocked(single, path.join(app, 'GENERATED/a.ts')), true);
      assert.equal(isBlocked(single, path.join(root, 'TEMP/a.ts')), true);

      const list = withFarmslotMetroConfig(
        { resolver: { blockList: [/one$/, /two$/] } },
        { projectRoot: app },
      );
      assert.equal(isBlocked(list, '/x/two'), true);
      assert.equal(isBlocked(list, path.join(root, 'TEMP/a.ts')), false);
      const stateful = withFarmslotMetroConfig(
        { resolver: { blockList: /generated/gi } },
        { projectRoot: app },
      );
      const statefulList = stateful.resolver?.blockList as RegExp[];
      assert.deepEqual([...new Set(statefulList.map((pattern) => pattern.flags))], ['i']);
      const twice = withFarmslotMetroConfig(list, { projectRoot: app });
      assert.deepEqual(twice.resolver?.blockList, list.resolver?.blockList);
    }),
  );
  assert.throws(
    () => Reflect.apply(withFarmslotMetroConfig, undefined, [Promise.resolve({})]),
    /expects a resolved Metro config object/u,
  );
});

test('adds artifact directories from options and the environment', async () => {
  await temporaryMonorepo(async (root, app) => {
    await withEnv(
      {
        METRO_ADDITIONAL_ARTIFACT_DIRS: 'captures, out/recipes/',
        RECIPE_RN_METRO_IGNORE_DIRS: 'harness-out',
        FARMSLOT_RECIPE_ARTIFACTS_DIR: path.join(root, 'evidence/run-1'),
        RECIPE_ARTIFACTS_DIR: path.join(os.tmpdir(), 'elsewhere'),
      },
      () => {
        const config = withFarmslotMetroConfig(
          {},
          { projectRoot: app, artifactDirs: ['proof'], extraDirs: ['videos'] },
        );
        for (const dir of ['captures', 'out/recipes', 'harness-out', 'proof', 'videos', '.task']) {
          assert.equal(isBlocked(config, path.join(app, dir, 'a.json')), true, dir);
          assert.equal(isBlocked(config, path.join(root, dir, 'a.json')), true, dir);
        }
        assert.equal(isBlocked(config, path.join(root, 'evidence/run-1/trace.json')), true);
        assert.equal(isBlocked(config, path.join(root, 'evidence/index.ts')), false);
        assert.equal(isBlocked(config, path.join(root, 'out/index.ts')), false);
        assert.equal(isBlocked(config, path.join(os.tmpdir(), 'elsewhere/a.json')), false);
      },
    );
    const dependency = path.join(root, 'node_modules/react');
    await withEnv({ FARMSLOT_RECIPE_ARTIFACTS_DIR: dependency }, () => {
      const config = withFarmslotMetroConfig({}, { projectRoot: app });
      assert.equal(isBlocked(config, path.join(dependency, 'index.js')), false);
    });
    const workspacePackage = path.join(root, 'packages/linked');
    const link = path.join(root, 'node_modules/linked');
    await mkdir(workspacePackage, { recursive: true });
    await mkdir(path.dirname(link), { recursive: true });
    await symlink(workspacePackage, link);
    await withEnv({ FARMSLOT_RECIPE_ARTIFACTS_DIR: link }, () => {
      const config = withFarmslotMetroConfig({}, { projectRoot: app });
      assert.equal(isBlocked(config, path.join(workspacePackage, 'src/index.ts')), false);
    });
    // An artifacts dir that is, or contains, a watched root must not hide the sources.
    for (const directory of [app, path.dirname(app), root, path.dirname(root)]) {
      await withEnv({ FARMSLOT_RECIPE_ARTIFACTS_DIR: directory }, () => {
        const config = withFarmslotMetroConfig({}, { projectRoot: app });
        assert.equal(isBlocked(config, path.join(app, 'src/index.ts')), false, directory);
      });
    }
  });
});

test('rejects root, absolute and parent-traversing directories', async () => {
  for (const key of ['METRO_ADDITIONAL_ARTIFACT_DIRS', 'RECIPE_RN_METRO_IGNORE_DIRS']) {
    for (const value of [
      '..',
      '../out',
      'out/../../x',
      'a/..',
      '.',
      './',
      '/',
      '/abs/out',
      'node_modules',
      'a/node_modules/b',
      'NODE_MODULES',
    ]) {
      await withEnv({ [key]: value }, () =>
        assert.throws(
          () => withFarmslotMetroConfig({}, { projectRoot: packageRoot }),
          new RegExp(`${key} accepts only non-root checkout-relative`, 'u'),
          value,
        ),
      );
    }
  }
});

test('never blocks a checkout that lives below an artifact-named directory', async () => {
  await withEnv({}, () =>
    temporaryMonorepo(async (root) => {
      const app = path.join(root, 'temp/app');
      const config = withFarmslotMetroConfig({}, { projectRoot: app });
      assert.equal(isBlocked(config, path.join(app, 'src/index.ts')), false);
      assert.equal(isBlocked(config, path.join(app, 'temp/a.json')), true);
      assert.equal(isBlocked(config, path.join(root, '.task/a.json')), true);
    }),
  );
});

test('blocks both spellings of a symlinked checkout', async () => {
  await withEnv({}, () =>
    temporaryMonorepo(async (root, app) => {
      const alias = `${root}-alias`;
      await symlink(root, alias);
      try {
        const config = withFarmslotMetroConfig(
          {},
          { projectRoot: path.join(alias, 'apps/mobile') },
        );
        assert.equal(isBlocked(config, path.join(app, '.agent/a.json')), true);
        assert.equal(isBlocked(config, path.join(alias, '.task/a.json')), true);
      } finally {
        await rm(alias);
      }
    }),
  );
});

test('the RN-CLI harness config uses the same blockList and keeps its cache fingerprint', async () => {
  await temporaryMonorepo(async (root, app) => {
    await writeFile(
      path.join(app, 'metro.config.js'),
      "module.exports = (base) => ({ ...base, cacheVersion: 'v1' });",
    );
    await withEnv(
      { RECIPE_RN_METRO_PROJECT_ROOT: app, RECIPE_RN_METRO_ENV_FINGERPRINT: 'abc' },
      async () => {
        const config = await harnessMetroConfig({ resolver: { blockList: /base$/ } });
        assert.equal(config.cacheVersion, 'v1:mm-env:abc');
        assert.equal(isBlocked(config, '/x/base'), true);
        assert.equal(isBlocked(config, path.join(app, 'temp/a.json')), true);
        assert.equal(isBlocked(config, path.join(root, '.task/a.json')), true);
      },
    );
  });
});

test('Farmslot Companion blocks recipe output and keeps its sources', async () => {
  await withEnv({}, async () => {
    const companion = path.join(repoRoot, 'apps/companion');
    const config = require(path.join(companion, 'metro.config.js')) as MetroConfig;
    for (const root of [companion, repoRoot]) {
      for (const dir of ['.task', '.agent/recipe-runs', 'temp', '.farmslot']) {
        assert.equal(isBlocked(config, path.join(root, dir, 'run/trace.json')), true);
      }
    }
    for (const source of [
      'apps/companion/src/app/_layout.tsx',
      'packages/protocol/src/index.ts',
      'node_modules/expo/package.json',
    ]) {
      assert.equal(isBlocked(config, path.join(repoRoot, source)), false, source);
    }
    const watchman = JSON.parse(await readFile(path.join(repoRoot, '.watchmanconfig'), 'utf-8'));
    assert.deepEqual(watchman.ignore_dirs, [...DEFAULT_RECIPE_ARTIFACT_DIRS]);
  });
});

test('doctor requires Metro and Watchman to ignore recipe output', async () => {
  await withEnv({}, () =>
    temporaryMonorepo(async (root, app) => {
      await writeFile(path.join(app, 'package.json'), '{"name":"example","scripts":{}}');
      await installExpoRecipeScaffold({ projectRoot: app });
      const doctor = async () => {
        const result = await runExpoRecipeDoctor({ projectRoot: app });
        return { status: result.status, findings: result.findings };
      };
      const configPath = path.join(app, 'metro.config.js');
      assert.deepEqual(await doctor(), { status: 'pass', findings: [] });

      await writeFile(configPath, "console.log('noise'); module.exports = { resolver: {} };");
      const unguarded = await doctor();
      assert.equal(unguarded.status, 'fail');
      assert.deepEqual(
        unguarded.findings.map((finding) => finding.code),
        ['metro_recipe_artifacts_unblocked', 'watchman_recipe_artifacts_unignored'],
      );
      assert.match(unguarded.findings[0].message, /module\.exports = withFarmslotMetroConfig\(/u);
      assert.match(unguarded.findings[1].message, /"ignore_dirs":\["\.task","temp"/u);

      // Function configs are evaluated too; blocking only the app root is not enough.
      await writeFile(
        configPath,
        `module.exports = () => ({ resolver: { blockList: new RegExp('^${app}/') } });`,
      );
      const appOnly = (await doctor()).findings[0];
      assert.equal(appOnly.code, 'metro_recipe_artifacts_unblocked');
      assert.ok(appOnly.message.includes(`Refresh: ${root}/.task/probe/trace.json, ${root}/temp/`));

      await writeFile(
        configPath,
        `const { withFarmslotMetroConfig } = require(${JSON.stringify(metroConfigPath)});
         module.exports = withFarmslotMetroConfig({}, { projectRoot: __dirname });`,
      );
      const watchmanPath = path.join(root, '.watchmanconfig');
      await writeFile(watchmanPath, '{"ignore_dirs":["temp"]}');
      const partial = await doctor();
      assert.equal(partial.status, 'fail');
      assert.equal(partial.findings.length, 1);
      assert.match(partial.findings[0].message, /does not ignore \.task, \.agent/u);
      await writeFile(watchmanPath, '{');
      assert.match((await doctor()).findings[0].message, /is not valid JSON/u);

      await writeFile(watchmanPath, JSON.stringify({ ignore_dirs: DEFAULT_RECIPE_ARTIFACT_DIRS }));
      assert.deepEqual(await doctor(), { status: 'pass', findings: [] });

      for (const [blockList, code] of [
        ['/\\/(?:\\.agent|\\.task|temp)\\//g', 'metro_recipe_artifacts_unblocked'],
        ['[/generated/i, /\\/(?:\\.agent|\\.task|temp)\\//]', 'metro_config_load_failed'],
      ]) {
        await writeFile(configPath, `module.exports = { resolver: { blockList: ${blockList} } };`);
        assert.deepEqual(
          (await doctor()).findings.map((finding) => finding.code),
          [code],
        );
      }

      const moduleConfigPath = path.join(app, 'metro.config.mjs');
      await rm(configPath);
      await writeFile(
        moduleConfigPath,
        `import { withFarmslotMetroConfig } from ${JSON.stringify(metroConfigPath)};
         const config = await Promise.resolve({});
         export default withFarmslotMetroConfig(config, { projectRoot: import.meta.dirname });`,
      );
      assert.deepEqual(await doctor(), { status: 'pass', findings: [] });
      await rm(moduleConfigPath);

      await writeFile(configPath, "throw new Error('broken config');");
      const broken = (await doctor()).findings[0];
      assert.equal(broken.code, 'metro_config_load_failed');
      assert.match(broken.message, /broken config/u);
    }),
  );
});
