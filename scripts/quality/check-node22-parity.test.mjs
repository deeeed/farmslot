import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  discoverNode22,
  envWithNodeBin,
  NODE22_BIN_ENV,
  resolveConfiguredNode22,
} from './lib/node22-runtime.mjs';
import {
  buildNode22Steps,
  parseNode22Args,
  selectAffectedCompanionRoots,
} from './check-node22-parity.mjs';
import { CI_SELECTION_CONTRACT_TESTS } from './pr-ci-plan.mjs';

const QUALITY_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(QUALITY_DIR, '..', '..');
const PARITY_SCRIPT = path.join(QUALITY_DIR, 'check-node22-parity.mjs');
const RUNNER_PATH = path.join(QUALITY_DIR, 'run-tsx-tests.mjs');

function makeFakeNode(dir, version = '22.22.1') {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'node');
  writeFileSync(bin, `#!/bin/sh\necho '${version}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test('resolveConfiguredNode22 validates executability and Node 22 major version', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'node22-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, '22.22.1', 'bin');
  const nodeBin = makeFakeNode(binDir, '22.22.1');
  const node26Bin = makeFakeNode(path.join(root, '26.4.0', 'bin'), '26.4.0');
  const misnamedDir = path.join(root, 'misnamed', 'bin');
  mkdirSync(misnamedDir, { recursive: true });
  const misnamedBin = path.join(misnamedDir, 'node22');
  writeFileSync(misnamedBin, "#!/bin/sh\necho '22.22.1'\n");
  chmodSync(misnamedBin, 0o755);

  assert.equal(resolveConfiguredNode22({}), null);
  assert.deepEqual(resolveConfiguredNode22({ [NODE22_BIN_ENV]: binDir }), {
    nodeBin,
    binDir,
    version: '22.22.1',
    source: 'env',
  });
  assert.deepEqual(resolveConfiguredNode22({ [NODE22_BIN_ENV]: nodeBin }), {
    nodeBin,
    binDir,
    version: '22.22.1',
    source: 'env',
  });
  assert.throws(
    () => resolveConfiguredNode22({ [NODE22_BIN_ENV]: node26Bin }),
    /must point to Node 22, got v26\.4\.0/,
  );
  assert.throws(
    () => resolveConfiguredNode22({ [NODE22_BIN_ENV]: misnamedBin }),
    /must point to a node(\.exe)? executable or bin directory/,
  );
  assert.throws(
    () => resolveConfiguredNode22({ [NODE22_BIN_ENV]: path.join(root, 'missing') }),
    /does not point to an executable/,
  );
  const nonExec = path.join(root, 'plain-file');
  writeFileSync(nonExec, 'not executable\n');
  chmodSync(nonExec, 0o644);
  assert.throws(
    () => resolveConfiguredNode22({ [NODE22_BIN_ENV]: nonExec }),
    /does not point to an executable/,
  );
});

test('discoverNode22 picks the newest verified asdf Node 22 or returns null when absent', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'node22-asdf-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(
    discoverNode22({}, { home, currentVersion: '26.4.0', currentExecPath: process.execPath }),
    null,
  );

  makeFakeNode(path.join(home, '.asdf', 'installs', 'nodejs', '22.15.0', 'bin'), '22.15.0');
  const newer = makeFakeNode(
    path.join(home, '.asdf', 'installs', 'nodejs', '22.23.5', 'bin'),
    '22.23.5',
  );
  makeFakeNode(path.join(home, '.asdf', 'installs', 'nodejs', '24.16.0', 'bin'), '24.16.0');
  assert.deepEqual(
    discoverNode22({}, { home, currentVersion: '26.4.0', currentExecPath: process.execPath }),
    { nodeBin: newer, binDir: path.dirname(newer), version: '22.23.5', source: 'asdf' },
  );

  assert.deepEqual(
    discoverNode22({}, { home, currentVersion: '22.22.1', currentExecPath: process.execPath }),
    {
      nodeBin: process.execPath,
      binDir: path.dirname(process.execPath),
      version: '22.22.1',
      source: 'current',
    },
  );
});

test('envWithNodeBin prepends the Node 22 bin directory once and exports FARMSLOT_NODE22_BIN', () => {
  const runtime = {
    nodeBin: '/opt/node22/bin/node',
    binDir: '/opt/node22/bin',
    version: '22.22.1',
    source: 'env',
  };
  const next = envWithNodeBin({ PATH: '/usr/bin:/opt/node22/bin:/bin' }, runtime);
  assert.equal(next.PATH, `/opt/node22/bin${path.delimiter}/usr/bin${path.delimiter}/bin`);
  assert.equal(next[NODE22_BIN_ENV], '/opt/node22/bin/node');
  assert.deepEqual(envWithNodeBin({ PATH: '/usr/bin' }, null), { PATH: '/usr/bin' });
});

test('selectAffectedCompanionRoots follows indirect Companion imports and upstream workspace deps', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'node22-companion-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel, body) => {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  };
  write('package.json', JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }));
  write(
    'packages/review-dispatch/package.json',
    JSON.stringify({ name: '@farmslot/review-dispatch', exports: { '.': './src/index.ts' } }),
  );
  write('packages/review-dispatch/src/index.ts', 'export const dispatch = 1;\n');
  write(
    'apps/companion/package.json',
    JSON.stringify({
      name: '@farmslot/mobile',
      dependencies: { '@farmslot/review-dispatch': 'workspace:*' },
      scripts: { 'test:lib': 'node ../../scripts/quality/run-tsx-tests.mjs --cwd . src' },
    }),
  );
  write('apps/companion/src/store/quick-asks-model.ts', 'export const model = 1;\n');
  write(
    'apps/companion/src/store/quick-asks.test.ts',
    "import { model } from './quick-asks-model.js';\nexport { model };\n",
  );
  write(
    'apps/companion/src/store/prs.ts',
    "export { dispatch } from '@farmslot/review-dispatch';\n",
  );
  write('apps/companion/src/store/prs.test.ts', "import './prs.js';\n");
  write('docs/README.md', '# Docs\n');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('add', '.');

  assert.deepEqual(
    selectAffectedCompanionRoots(
      ['apps/companion/src/store/quick-asks-model.ts', 'apps/companion/src/store/prs.ts'],
      root,
    ),
    ['src/store/prs.test.ts', 'src/store/quick-asks.test.ts'],
  );
  assert.deepEqual(selectAffectedCompanionRoots(['packages/review-dispatch/src/index.ts'], root), [
    'src/store/prs.test.ts',
  ]);
  assert.deepEqual(selectAffectedCompanionRoots(['docs/README.md'], root), []);

  // Unstaged deletion of a tracked file must not throw ENOENT and still widens to consumers.
  rmSync(path.join(root, 'apps/companion/src/store/quick-asks-model.ts'));
  assert.deepEqual(
    selectAffectedCompanionRoots(['apps/companion/src/store/quick-asks-model.ts'], root),
    ['src/store/prs.test.ts', 'src/store/quick-asks.test.ts'],
  );
});

test('parseNode22Args and buildNode22Steps select checks-7, companion, and custom commands cleanly', () => {
  assert.throws(() => parseNode22Args(['--bogus']), /Unknown flag/);
  assert.throws(() => parseNode22Args(['--']), /requires a command/);
  assert.deepEqual(parseNode22Args(['--checks7', '--companion']), {
    checks7: true,
    companion: true,
    companionTargets: [],
    all: false,
    requireNode22: false,
    printBin: false,
    command: null,
  });
  assert.deepEqual(parseNode22Args(['--companion', 'src/store']).companionTargets, ['src/store']);

  const companionTargeted = buildNode22Steps(
    parseNode22Args([]),
    ['apps/companion/src/store/prs.test.ts'],
    '/node22/node',
    { selectCompanion: () => ['src/store/prs.test.ts'] },
  );
  assert.equal(companionTargeted.length, 1);
  assert.equal(companionTargeted[0][0], 'companion tsx suite (Node 22)');
  assert.equal(companionTargeted[0][1].at(-1), 'src/store/prs.test.ts');

  const checksOnly = buildNode22Steps(
    parseNode22Args([]),
    ['scripts/quality/run-tsx-tests.test.mjs'],
    '/node22/node',
    { selectCompanion: () => [] },
  );
  assert.deepEqual(checksOnly, [
    ['checks-7 CI contracts (Node 22)', ['/node22/node', '--test', ...CI_SELECTION_CONTRACT_TESTS]],
  ]);

  assert.deepEqual(
    buildNode22Steps(parseNode22Args([]), ['docs/README.md'], '/node22/node', {
      selectCompanion: () => [],
    }),
    [],
  );
  assert.deepEqual(buildNode22Steps(parseNode22Args(['--', 'node', '-v']), [], '/node22/node'), [
    ['custom Node 22 command', ['node', '-v']],
  ]);
});

test('check-node22-parity skips when absent, fails with --require, and rejects non-Node-22 FARMSLOT_NODE22_BIN', (t) => {
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'node22-empty-home-'));
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }));
  const baseEnv = { ...process.env, HOME: emptyHome, ASDF_DATA_DIR: path.join(emptyHome, '.asdf') };
  delete baseEnv[NODE22_BIN_ENV];

  if (!process.versions.node.startsWith('22.')) {
    const skipped = spawnSync(process.execPath, [PARITY_SCRIPT, '--checks7'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
    assert.match(skipped.stdout, /Node 22 not found.*skipping/);

    const required = spawnSync(process.execPath, [PARITY_SCRIPT, '--require', '--checks7'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.equal(required.status, 1, required.stdout + required.stderr);
    assert.match(required.stderr, /failing because --require was set/);

    // Passing Node 26 via FARMSLOT_NODE22_BIN must fail closed instead of pretending it is Node 22.
    const wrongMajor = spawnSync(process.execPath, [PARITY_SCRIPT, '--print-bin'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...baseEnv, [NODE22_BIN_ENV]: process.execPath },
    });
    assert.equal(wrongMajor.status, 1, wrongMajor.stdout + wrongMajor.stderr);
    assert.match(wrongMajor.stderr, /must point to Node 22/);
  }

  const invalid = spawnSync(process.execPath, [PARITY_SCRIPT, '--print-bin'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...baseEnv, [NODE22_BIN_ENV]: path.join(emptyHome, 'missing-node') },
  });
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.match(invalid.stderr, /FARMSLOT_NODE22_BIN does not point to an executable/);
});

test('run-tsx-tests honors FARMSLOT_NODE22_BIN when spawning test processes', (t) => {
  const runtime = discoverNode22(process.env);
  if (!runtime) return;

  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-node22-${process.pid}`);
  const report = path.join(fixtureDir, 'version.txt');
  mkdirSync(fixtureDir, { recursive: true });
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(fixtureDir, 'version.test.ts'),
    `import { writeFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('records node major', () => { writeFileSync(${JSON.stringify(report)}, process.versions.node); });\n`,
  );

  const run = spawnSync(
    process.execPath,
    [RUNNER_PATH, '--cwd', REPO_ROOT, '--no-batch', path.relative(REPO_ROOT, fixtureDir)],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, [NODE22_BIN_ENV]: runtime.nodeBin },
      timeout: 60_000,
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(readFileSync(report, 'utf8'), /^22\./);
});
