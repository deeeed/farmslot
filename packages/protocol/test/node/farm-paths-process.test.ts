import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';

import {
  currentFarmPaths,
  forgetFarmInstanceMarkers,
  isNodeFarmPaths,
  legacyRemoteFarmPaths,
  resolveFarmPaths,
} from '../../src/node/farm-paths.js';
import { resolveSlotPoolDir } from '../../src/node/slot-by-repo.js';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'farm-paths-process-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('legacy process paths keep stdout and stderr clean while reporting overrides', (t) => {
  const root = fixture(t);
  const moduleUrl = new URL('../../src/node/farm-paths.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `import { currentFarmPaths } from ${JSON.stringify(moduleUrl)};
      const paths = [currentFarmPaths('gateway'), currentFarmPaths('node')];
      console.log(JSON.stringify(paths.map(({ role, layout, envOverrides }) => ({
        role, layout, envOverrides: envOverrides.sort(),
      }))));`,
    ],
    {
      encoding: 'utf8',
      env: {
        HOME: root,
        TMPDIR: process.env.TMPDIR,
        FARMSLOT_HOME: path.join(root, 'home'),
        FARMSLOT_ROOT: root,
        FARMSLOT_POOL_DIR: path.join(root, 'pool'),
        FARMSLOT_RUN_ARCHIVE_ROOT: path.join(root, 'archive'),
        FARMSLOT_DIR: path.join(root, 'native'),
      },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const expected = ['gateway', 'node'].map((role) => ({
    role,
    layout: 'legacy',
    envOverrides: ['FARMSLOT_DIR', 'FARMSLOT_POOL_DIR', 'FARMSLOT_RUN_ARCHIVE_ROOT'],
  }));
  assert.equal(result.stdout, `${JSON.stringify(expected)}\n`);
  assert.equal(result.stderr, '');
});

test('process paths cache each home and refresh when this process writes its instance marker', (t) => {
  const root = fixture(t);
  const envA = { FARMSLOT_HOME: path.join(root, 'a'), FARMSLOT_ROOT: root };
  const envB = { ...envA, FARMSLOT_HOME: path.join(root, 'b') };
  const first = currentFarmPaths('gateway', envA);
  assert.strictEqual(currentFarmPaths('gateway', envA), first);
  assert.notStrictEqual(currentFarmPaths('gateway', envB), first);
  assert.strictEqual(currentFarmPaths('gateway', envA), first);
  const marker = path.join(envA.FARMSLOT_HOME, 'config', 'instance.json');
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ layout: 2 }));
  forgetFarmInstanceMarkers();
  const migrated = currentFarmPaths('gateway', envA);
  assert.equal(migrated.layout, 2);
  assert.equal(migrated.state.runs, path.join(envA.FARMSLOT_HOME, 'state', 'runs'));
  writeFileSync(marker, JSON.stringify({ layout: 2, dataRoot: 'other' }));
  utimesSync(marker, new Date(1_000), new Date(2_000));
  forgetFarmInstanceMarkers();
  assert.equal(currentFarmPaths('gateway', envA).data.root, path.join(envA.FARMSLOT_HOME, 'other'));
  rmSync(marker);
  forgetFarmInstanceMarkers();
  assert.equal(currentFarmPaths('gateway', envA).layout, 'legacy');
});

test("the instance marker is read once per second; another process's change shows after it", (t) => {
  const root = fixture(t);
  const env = { FARMSLOT_HOME: path.join(root, 'home'), FARMSLOT_ROOT: root };
  const marker = path.join(env.FARMSLOT_HOME, 'config', 'instance.json');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const stats: string[] = [];
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (...args: Parameters<typeof statSync>) => {
    if (String(args[0]) === marker) stats.push(String(args[0]));
    return statSync(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(currentFarmPaths('gateway', env).layout, 'legacy');
  for (let call = 0; call < 100; call++) currentFarmPaths('gateway', env);
  assert.equal(stats.length, 1, 'one stat for 101 resolutions within the interval');

  // Another process migrates the home: this process keeps its answer for the rest of the interval.
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ layout: 2 }));
  t.mock.timers.tick(999);
  assert.equal(currentFarmPaths('gateway', env).layout, 'legacy');
  t.mock.timers.tick(1);
  assert.equal(currentFarmPaths('gateway', env).layout, 2);
  assert.equal(stats.length, 2);
});

test('legacy file overrides retain raw handling and layout 2 ignores them', (t) => {
  const root = fixture(t);
  const env = {
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_ROOT: root,
    FARMSLOT_DISPATCH_QUEUE_FILE: '~/queue.json',
    FARMSLOT_EVAL_SUITE_CAP_FILE: 'relative/caps.json',
    FARMSLOT_EVAL_DATASET_STORE_DIR: 'relative/datasets',
    FARMSLOT_BACKLOG_SPEC_DIR: '',
    FARMSLOT_FEEDBACK_LEDGER: '  relative/feedback.json  ',
    FARMSLOT_SOURCES_CONFIG: 'relative/sources.json',
    FARMSLOT_EXTRA_LOG_DIRS: ` logs ${path.delimiter} other `,
    FARMSLOT_INTELLIGENCE_AUDIT_DIR: '',
    FARMSLOT_OBSERVABILITY_AGREEMENT_DIR: 'relative/agreement',
  };
  const paths = currentFarmPaths('gateway', env);
  assert.equal(paths.state.dispatchQueue, '~/queue.json');
  assert.equal(paths.state.evalCaps, 'relative/caps.json');
  assert.equal(paths.state.evalDatasets, 'relative/datasets');
  assert.equal(paths.state.backlogSpecs, '');
  assert.equal(paths.state.feedbackLedger, 'relative/feedback.json');
  assert.equal(paths.state.intelligenceAudit, '');
  assert.equal(paths.state.observabilityAgreement, 'relative/agreement');
  assert.equal(paths.configFiles.sources, 'relative/sources.json');
  assert.deepEqual(paths.state.extraLogDirs, [path.resolve('logs'), path.resolve('other')]);
  currentFarmPaths('gateway', env);
  currentFarmPaths('node', env);
  mkdirSync(path.join(env.FARMSLOT_HOME, 'config'), { recursive: true });
  writeFileSync(path.join(env.FARMSLOT_HOME, 'config', 'instance.json'), '{"layout":2}');
  forgetFarmInstanceMarkers();
  const migrated = currentFarmPaths('gateway', env);
  assert.deepEqual(migrated.envOverrides, []);
  assert.equal(migrated.configFiles.sources, path.join(env.FARMSLOT_HOME, 'config/sources.json'));
  assert.equal(
    migrated.state.dispatchQueue,
    path.join(env.FARMSLOT_HOME, 'state/dispatch-queue.json'),
  );
  assert.equal(migrated.state.evalDatasets, path.join(env.FARMSLOT_HOME, 'state/evals/datasets'));
});

test('legacy remote fallback keeps helper and template selection distinct without gateway roots', () => {
  const paths = legacyRemoteFarmPaths({ FARMSLOT_WORKSPACE: '  ~/farmslot-node-dev  ' });
  assert.equal(paths.code.node, '~/farmslot-node');
  assert.equal(paths.code.support, '~/farmslot-node/support');
  assert.equal(paths.code.templateNode, '~/farmslot-node-dev');
  assert.equal(paths.pool, '~/farmslot-node/pool');
  assert.equal(legacyRemoteFarmPaths({}, '/old/node').state.runs, '/old/node/.runs');
  assert.equal(
    legacyRemoteFarmPaths({ FARMSLOT_STATE_DIR: '~/.farmslot-dev' }).code.node,
    '~/farmslot-node-dev',
  );
  assert.equal(
    legacyRemoteFarmPaths({ FARMSLOT_STATE_DIR: '~/.farmslot-dev' }).home,
    '~/.farmslot',
  );
  assert.equal(
    legacyRemoteFarmPaths({ FARMSLOT_HOME: '/Users/operator/.farmslot-dev' }).code.node,
    '~/farmslot-node-dev',
  );
  assert.equal(
    legacyRemoteFarmPaths({ FARMSLOT_NODE_DIR: '/custom/farmslot-node-dev' }).code.node,
    '/custom/farmslot-node-dev',
  );
});

test('node report validation checks nested paths and rejects malformed optional reports', (t) => {
  const root = fixture(t);
  const report = resolveFarmPaths({ role: 'node', home: root, checkoutRoot: root, env: {} });
  assert.equal(isNodeFarmPaths(JSON.parse(JSON.stringify(report))), true);
  for (const invalid of [
    undefined,
    null,
    {},
    { ...report, role: 'gateway' },
    { ...report, code: {} },
    { ...report, pool: 2 },
    { ...report, state: { ...report.state, runs: '\0' } },
  ]) {
    assert.equal(isNodeFarmPaths(invalid), false);
  }
});

test('standalone installed protocol resolves the installation and runtime roots, not node_modules', async (t) => {
  const root = fixture(t);
  const packageRoot = path.join(root, 'node_modules/@farmslot/protocol');
  const file = path.join(packageRoot, 'dist/node/farm-paths.js');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(path.join(packageRoot, 'package.json'), '{"type":"module"}');
  for (const name of ['farm-paths', 'farm-paths-storage', 'farmslot-home']) {
    const source = readFileSync(new URL(`../../src/node/${name}.ts`, import.meta.url), 'utf8');
    writeFileSync(
      path.join(path.dirname(file), `${name}.js`),
      ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    );
  }
  const installed: typeof import('../../src/node/farm-paths.js') = await import(
    pathToFileURL(file).href
  );
  const env = { FARMSLOT_HOME: path.join(root, 'home'), FARMSLOT_ROOT: '' };
  const paths = installed.currentFarmPaths('node', env);
  assert.equal(paths.code.node, root);
  assert.equal(paths.pool, path.join(root, 'pool'));
  assert.equal(
    paths.code.agentRuntimeScripts,
    path.join(root, 'node_modules/@farmslot/agent-runtime/scripts'),
  );
});

test('legacy template fallback and request-home CLI defaults preserve their separate contexts', (t) => {
  const root = fixture(t);
  const paths = resolveFarmPaths({
    role: 'gateway',
    home: root,
    checkoutRoot: root,
    userHome: path.join(root, 'worker-home'),
    env: { FARMSLOT_PROJECTS_DIR: path.join(root, 'external-projects') },
  });
  assert.equal(paths.projects, path.join(root, 'external-projects'));
  assert.equal(paths.templateProjects, path.join(root, 'projects'));
  assert.equal(paths.code.bin, path.join(root, 'worker-home/.local/bin'));
});

test('external pool lookup ignores whitespace-only overrides and preserves its default', (t) => {
  const root = fixture(t);
  const env = { FARMSLOT_HOME: path.join(root, 'home'), FARMSLOT_ROOT: root };
  assert.equal(resolveSlotPoolDir(env)?.dir, path.join(root, 'pool'));
  const spaces = { ...env, FARMSLOT_POOL_DIR: '  ' };
  assert.equal(resolveSlotPoolDir(spaces)?.dir, path.join(root, 'pool'));
  assert.equal(currentFarmPaths('gateway', spaces).pool, path.resolve('  '));
});

test('process paths read only the variables resolution uses, and refresh when one changes', (t) => {
  const root = fixture(t);
  const values: Record<string, string | undefined> = {
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_ROOT: root,
    FARMSLOT_UNRELATED: 'one',
  };
  // Enumerating the environment costs a native call per variable on process.env.
  const env = new Proxy(values, {
    ownKeys() {
      throw new Error('the environment was enumerated');
    },
  });
  const first = currentFarmPaths('gateway', env);
  values.FARMSLOT_UNRELATED = 'two';
  assert.strictEqual(currentFarmPaths('gateway', env), first, 'an unread variable keeps the entry');
  values.FARMSLOT_POOL_DIR = path.join(root, 'pool');
  const overridden = currentFarmPaths('gateway', env);
  assert.notStrictEqual(overridden, first, 'a read override refreshes it');
  assert.equal(overridden.pool, path.join(root, 'pool'));
});
