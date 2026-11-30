import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildProjects, verifyBuildReceipt, writeBuildReceipt } from './ci-build-state.mjs';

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
