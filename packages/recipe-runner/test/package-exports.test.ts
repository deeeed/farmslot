import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<Record<string, unknown>>;

test('package exports expose stable public harness subpaths', async () => {
  const root = await dynamicImport('@farmslot/recipe-runner');
  const runner = await dynamicImport('@farmslot/recipe-runner/runner');
  const adapters = await dynamicImport('@farmslot/recipe-runner/adapters/core');
  const appLifecycle = await dynamicImport('@farmslot/recipe-runner/adapters/app-lifecycle');
  const cdp = await dynamicImport('@farmslot/recipe-runner/runtime/cdp');
  const cdpTrace = await dynamicImport('@farmslot/recipe-runner/runtime/cdp-trace');
  const computerUse = await dynamicImport('@farmslot/recipe-runner/runtime/computer-use');
  const cli = await dynamicImport('@farmslot/recipe-runner/cli');
  const cliSupport = await dynamicImport('@farmslot/recipe-runner/cli/support');

  assert.equal(typeof root.createRecipeRunner, 'function');
  assert.equal(typeof root.createAppLifecycleAdapters, 'function');
  assert.equal(typeof runner.createRecipeRunner, 'function');
  assert.equal(typeof adapters.createStandardCoreAdapters, 'function');
  assert.equal(typeof appLifecycle.createAppLifecycleAdapter, 'function');
  assert.equal(typeof cdp.createCdpWebUiTransport, 'function');
  assert.equal(typeof cdpTrace.createCdpTraceCollector, 'function');
  assert.equal(typeof cdpTrace.summarizeFrames, 'function');
  for (const helper of [
    'percentile',
    'round',
    'estimateRefreshBudgetMs',
    'clockMidpoint',
    'lowestWindowedFps',
  ]) {
    assert.equal(typeof cdpTrace[helper], 'function', helper);
  }
  assert.equal(typeof computerUse.createComputerUseTransport, 'function');
  assert.equal(typeof cli.runRecipeRunnerCli, 'function');
  assert.equal(typeof cliSupport.validateRecipeCliInput, 'function');
  assert.equal(root.runRecipeRunnerCli, undefined);
  assert.equal(root.createCdpWebUiTransport, undefined);
});

test('package exports are explicit and extensionless', () => {
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { exports: Record<string, unknown> };
  const exportSubpaths = Object.keys(packageJson.exports);
  assert.equal(
    exportSubpaths.some((subpath) => subpath.endsWith('.js')),
    false,
  );
  assert.equal(
    exportSubpaths.some((subpath) => subpath.includes('*')),
    false,
  );
});

test('package exports block internal harness modules', async () => {
  for (const blocked of [
    '@farmslot/recipe-runner/core/json.js',
    '@farmslot/recipe-runner/core/flows.js',
    '@farmslot/recipe-runner/node/writers.js',
    '@farmslot/recipe-runner/cli-support',
    '@farmslot/recipe-runner/runner.js',
    '@farmslot/recipe-runner/adapters/core.js',
    '@farmslot/recipe-runner/tests/recipe-runner.test.js',
  ]) {
    await assert.rejects(
      dynamicImport(blocked),
      /Package subpath|Cannot find module|ERR_PACKAGE_PATH_NOT_EXPORTED/,
      `${blocked} should remain internal`,
    );
  }
});

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

// A node process without the test runner's loader is a real CommonJS consumer.
function plainNode(args: string[]) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, args, { cwd: packageRoot, env, encoding: 'utf8' });
}

test('every package export loads with require() from CommonJS', () => {
  const result = plainNode([
    '-e',
    `for (const subpath of Object.keys(require('./package.json').exports)) {
      require('@farmslot/recipe-runner' + subpath.slice(1));
    }`,
  ]);
  assert.equal(result.status, 0, result.stderr);
});

test('the cli entry still runs as a program when executed directly', () => {
  const version = plainNode(['dist/cli/index.js', '--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/u);
  const failed = plainNode(['dist/cli/index.js', 'validate', '/nonexistent/missing.recipe.json']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Failed to read JSON/u);
});
