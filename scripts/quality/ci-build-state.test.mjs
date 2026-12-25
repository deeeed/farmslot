import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BUILD_RECEIPT,
  buildProjects,
  projectInputHashes,
  reusableProjects,
  verifyBuildReceipt,
  writeBuildReceipt,
} from './ci-build-state.mjs';

test('prebuilt ownership requires matching source/config/lock and existing outputs', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-build-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'packages/a/src'), { recursive: true });
  mkdirSync(path.join(root, 'packages/a/dist'));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
  writeFileSync(
    path.join(root, 'packages/a/package.json'),
    JSON.stringify({
      name: '@farmslot/a',
      scripts: { build: 'rm -rf dist && tsc --project tsconfig.json' },
    }),
  );
  writeFileSync(path.join(root, 'packages/a/tsconfig.json'), '{}');
  writeFileSync(path.join(root, 'packages/a/src/index.ts'), 'export const value = 1;');
  const projects = buildProjects(root);
  assert.equal(projects.length, 1);
  writeBuildReceipt(root, projects);
  assert.doesNotThrow(() => verifyBuildReceipt(root));
  writeFileSync(path.join(root, 'packages/a/src/index.ts'), 'export const value = 2;');
  assert.throws(() => verifyBuildReceipt(root), /does not match/);
  writeBuildReceipt(root, projects);
  rmSync(path.join(root, 'packages/a/dist'), { recursive: true });
  assert.throws(() => verifyBuildReceipt(root));
});

test('buildProjects accepts finish-dist-build step and orders workspace dependencies first', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-build-state-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'packages/a-consumer/src'), { recursive: true });
  mkdirSync(path.join(root, 'packages/z-base/src'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
  writeFileSync(
    path.join(root, 'packages/a-consumer/package.json'),
    JSON.stringify({
      name: '@farmslot/a-consumer',
      dependencies: { '@farmslot/z-base': 'workspace:*' },
      scripts: {
        build:
          'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs --assets',
      },
    }),
  );
  writeFileSync(
    path.join(root, 'packages/z-base/package.json'),
    JSON.stringify({
      name: '@farmslot/z-base',
      scripts: {
        build:
          'rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs',
      },
    }),
  );
  const projects = buildProjects(root);
  assert.deepEqual(
    projects.map((p) => p.name),
    ['@farmslot/z-base', '@farmslot/a-consumer'],
  );
  assert.equal(projects[0].finish, true);
  assert.equal(projects[0].assets, false);
  assert.equal(projects[1].finish, true);
  assert.equal(projects[1].assets, true);
});

const PREREQUISITES = path.resolve(import.meta.dirname, 'ci-build-prerequisites.mjs');
const TSC = createRequire(import.meta.url).resolve('typescript/lib/tsc.js');

/**
 * A checkout the real build script compiles with the real tsc: base <- mid <- top, and
 * `solo` beside them. `yarn exec tsc` is the only stub: there is no Yarn install here.
 */
function checkout(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-build-reuse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  write('package.json', { workspaces: ['packages/*'] });
  write('yarn.lock', 'lock 1');
  write('bin/yarn', `#!/bin/sh\nshift 2\nexec "${process.execPath}" "${TSC}" "$@"\n`);
  chmodSync(path.join(root, 'bin/yarn'), 0o755);
  const pkg = (name, source, manifest = {}) => {
    write(`packages/${name}/package.json`, {
      name: `@farmslot/${name}`,
      type: 'module',
      scripts: { build: 'rm -rf dist && tsc --project tsconfig.json' },
      ...manifest,
    });
    write(`packages/${name}/tsconfig.json`, {
      compilerOptions: {
        target: 'ES2022',
        // The smallest library, unchecked: each compile stays near tsc's start-up cost.
        lib: ['ES5'],
        skipLibCheck: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        declaration: true,
        rootDir: 'src',
        outDir: 'dist',
        types: [],
        paths: { '@farmslot/*': ['../*/dist/index.d.ts'] },
      },
      include: ['src'],
    });
    write(`packages/${name}/src/index.ts`, source);
  };
  const needs = (name) => ({ dependencies: { [`@farmslot/${name}`]: 'workspace:*' } });
  pkg('base', 'export const value = 1 as const;\n');
  pkg('mid', "import { value } from '@farmslot/base';\nexport const mid = value;\n", needs('base'));
  pkg('top', "import { mid } from '@farmslot/mid';\nexport const top = mid;\n", needs('mid'));
  pkg('solo', 'export const solo = 1;\n');
  const build = () => {
    const result = spawnSync(process.execPath, [PREREQUISITES], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` },
    });
    const built = [...result.stdout.matchAll(/\/(\w+): building/g)].map((match) => match[1]);
    return { status: result.status, built: built.sort(), output: result.stdout + result.stderr };
  };
  const read = (file) => readFileSync(path.join(root, file), 'utf8');
  return { root, write, pkg, build, read };
}

test('a restored build is reused, and an upstream edit rebuilds every transitive dependent', (t) => {
  const { root, write, build, read } = checkout(t);
  assert.deepEqual(build().built, ['base', 'mid', 'solo', 'top']);
  assert.deepEqual(build().built, []);
  verifyBuildReceipt(root);

  write('packages/base/src/index.ts', 'export const value = 2 as const;\n');
  assert.throws(() => verifyBuildReceipt(root), /does not match/);
  assert.deepEqual(build().built, ['base', 'mid', 'top']);
  // `top` never names `base`, yet its output carries the new type.
  assert.match(read('packages/top/dist/index.d.ts'), /top: 2/);
  verifyBuildReceipt(root);

  write('packages/solo/src/index.ts', 'export const solo = 2;\n');
  assert.deepEqual(build().built, ['solo']);
  write('yarn.lock', 'lock 2');
  assert.equal(reusableProjects(root, buildProjects(root)).size, 0);
});

test('an upstream reached only by a dev dependency or an undeclared import still counts', (t) => {
  const { root, pkg, write } = checkout(t);
  const names = ['dev', 'undeclared', 'dynamic', 'solo'];
  pkg('dev', 'export {};\n', { devDependencies: { '@farmslot/base': 'workspace:*' } });
  pkg('undeclared', "export { value } from '@farmslot/base';\n");
  pkg('dynamic', "export const load = () => import(/* lazy */ '@farmslot/base/subpath');\n");
  const hashes = () => {
    const all = projectInputHashes(root, buildProjects(root));
    return names.map((name) => all.get(`@farmslot/${name}`));
  };
  const before = hashes();
  write('packages/base/src/index.ts', 'export const value = 3 as const;\n');
  const after = hashes();
  assert.deepEqual(
    names.filter((_name, index) => before[index] !== after[index]),
    ['dev', 'undeclared', 'dynamic'],
  );
});

test('output that differs from its receipt never passes and is rebuilt', (t) => {
  const { root, write, build, read } = checkout(t);
  build();
  const current = read('packages/mid/dist/index.js');
  write('packages/mid/dist/index.js', 'export const mid = "stale";\n');
  assert.throws(() => verifyBuildReceipt(root), /@farmslot\/mid does not match its build receipt/);
  assert.deepEqual(build().built, ['mid']);
  assert.equal(read('packages/mid/dist/index.js'), current);

  rmSync(path.join(root, 'packages/mid/dist'), { recursive: true });
  assert.deepEqual(build().built, ['mid']);

  // A receipt of another format vouches for nothing.
  const projects = buildProjects(root);
  assert.equal(reusableProjects(root, projects).size, 4);
  write(BUILD_RECEIPT, { ...JSON.parse(read(BUILD_RECEIPT)), version: 1 });
  assert.equal(reusableProjects(root, projects).size, 0);
  assert.throws(() => verifyBuildReceipt(root), /does not match/);
});

test('a Node 22 build verifies on Node 24, which still rejects stale state and never reuses it', (t) => {
  const { root, write, build, read } = checkout(t);
  const version = Object.getOwnPropertyDescriptor(process, 'version');
  t.after(() => Object.defineProperty(process, 'version', version));
  const runOn = (value) => Object.defineProperty(process, 'version', { ...version, value });
  build();
  const projects = buildProjects(root);
  runOn('v22.23.4');
  writeBuildReceipt(root, projects);
  assert.equal(JSON.parse(read(BUILD_RECEIPT)).node, 'v22.23.4');

  runOn('v24.16.0');
  verifyBuildReceipt(root);
  assert.equal(reusableProjects(root, projects).size, 0);

  const output = read('packages/mid/dist/index.js');
  write('packages/mid/dist/index.js', 'export const mid = "stale";\n');
  assert.throws(() => verifyBuildReceipt(root), /@farmslot\/mid does not match its build receipt/);
  write('packages/mid/dist/index.js', output);
  verifyBuildReceipt(root);
  for (const input of ['yarn.lock', 'packages/base/src/index.ts', 'packages/solo/tsconfig.json']) {
    const current = read(input);
    write(input, `${current}\n`);
    assert.throws(() => verifyBuildReceipt(root), /does not match the current/, input);
    write(input, current);
  }
  verifyBuildReceipt(root);
});

test('a failed build leaves no receipt, and output of a removed package is dropped', (t) => {
  const { root, write, build } = checkout(t);
  build();
  write('packages/gone/dist/index.js', '');
  write('packages/base/src/index.ts', 'export const value: string = 1;\n');
  assert.notEqual(build().status, 0);
  assert.throws(() => verifyBuildReceipt(root), /ENOENT/);
  assert.equal(existsSync(path.join(root, 'packages/gone/dist')), false);
  assert.equal(reusableProjects(root, buildProjects(root)).size, 0);
});
