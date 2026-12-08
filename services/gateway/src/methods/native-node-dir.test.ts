import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { AUTHORIZATION_METHOD_CLASSIFICATION } from '../security/authorization-classification.generated.js';

import {
  isPathWithinAnyRoot,
  nativeNodeListDir,
  resolveNodeAllowedRoots,
  shouldExposeChildDir,
} from './native-node-dir.js';

const tmpBase = await mkdtemp(path.join(os.tmpdir(), 'native-node-dir-test-'));
after(() => rm(tmpBase, { recursive: true, force: true }));

const allowedRoot = path.join(tmpBase, 'allowed');
const siblingRoot = path.join(tmpBase, 'allowed-other');
const outsideDir = path.join(tmpBase, 'outside');
const nestedAlpha = path.join(allowedRoot, 'alpha');
const nestedBeta = path.join(allowedRoot, 'beta');
const deepChild = path.join(nestedAlpha, 'sub-app');

await mkdir(deepChild, { recursive: true });
await mkdir(nestedBeta, { recursive: true });
await mkdir(path.join(allowedRoot, '.ssh'), { recursive: true });
await mkdir(path.join(allowedRoot, '.aws'), { recursive: true });
await mkdir(path.join(allowedRoot, '.git'), { recursive: true });
await writeFile(path.join(allowedRoot, 'README.md'), 'hello');
await mkdir(siblingRoot, { recursive: true });
await mkdir(outsideDir, { recursive: true });
await symlink(outsideDir, path.join(allowedRoot, 'escape-link'));
await symlink(nestedBeta, path.join(nestedAlpha, 'internal-link'));

const adminPrincipal: Principal = {
  id: 'admin-1',
  generation: 0,
  subject: { type: 'person', displayName: 'Admin' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

function makeLocalDeps(roots: string[], homeDirectory?: string) {
  return {
    resolveTarget: async () => ({
      allowedRoots: roots,
      homeDirectory,
      fs: {
        realpath: (targetPath: string) => realpath(targetPath),
        listChildDirs: async (dirPath: string, realRoots: readonly string[]) => {
          const { readdir, stat } = await import('node:fs/promises');
          const dirents = await readdir(dirPath, { withFileTypes: true });
          const entries: Array<{ name: string; path: string; directory: true }> = [];
          for (const entry of dirents) {
            if (!shouldExposeChildDir(entry.name)) continue;
            const full = path.join(dirPath, entry.name);
            if (entry.isDirectory()) {
              entries.push({ name: entry.name, path: full, directory: true });
            } else if (entry.isSymbolicLink()) {
              const info = await stat(full);
              if (!info.isDirectory()) continue;
              const target = await realpath(full);
              if (isPathWithinAnyRoot(target, realRoots)) {
                entries.push({ name: entry.name, path: target, directory: true });
              }
            }
          }
          return entries;
        },
      },
    }),
  };
}

test('resolveNodeAllowedRoots uses explicit pool roots when configured, otherwise defaults to repo parents + home', () => {
  assert.deepEqual(
    resolveNodeAllowedRoots({
      pools: [{ allowedRoots: ['~/projects', '/opt/work'] }],
      repoPaths: ['/Users/dev/repos/app'],
      homeDirectory: '/Users/dev',
      includeHome: true,
    }),
    ['/Users/dev/projects', '/opt/work'],
  );

  assert.deepEqual(
    resolveNodeAllowedRoots({
      pools: [{ allowed_roots: ['/srv/repos/'] }],
      repoPaths: ['/Users/dev/repos/app'],
      homeDirectory: '/Users/dev',
      includeHome: true,
    }),
    ['/srv/repos'],
  );

  assert.deepEqual(
    resolveNodeAllowedRoots({
      pools: [{}],
      repoPaths: ['/Users/dev/repos/app-a', '/Users/dev/repos/app-b'],
      homeDirectory: '/Users/dev',
      includeHome: true,
    }),
    ['/Users/dev/repos', '/Users/dev'],
  );

  assert.deepEqual(
    resolveNodeAllowedRoots({
      pools: [{}],
      repoPaths: ['/Users/dev/repos/app-a'],
      homeDirectory: '/Users/dev',
      includeHome: false,
    }),
    ['/Users/dev/repos'],
  );
});

test('nativeNodeListDir lists immediate child directories, filters secrets/files, and tracks parentPath bounds', async () => {
  const realAllowed = await realpath(allowedRoot);
  const deps = makeLocalDeps([allowedRoot], allowedRoot);

  const rootListing = await nativeNodeListDir({ executionNodeId: 'local' }, adminPrincipal, deps);
  assert.equal(rootListing.executionNodeId, 'local');
  assert.equal(rootListing.path, realAllowed);
  assert.equal(rootListing.parentPath, null);
  assert.deepEqual(rootListing.allowedRoots, [realAllowed]);
  assert.equal(rootListing.truncated, false);
  // .ssh, .aws, .git, README.md, and escape-link (symlink outside allowedRoot) are excluded.
  assert.deepEqual(
    rootListing.entries.map((entry) => entry.name),
    ['alpha', 'beta'],
  );

  const nestedListing = await nativeNodeListDir(
    { executionNodeId: 'local', path: '~/alpha' },
    adminPrincipal,
    deps,
  );
  assert.equal(nestedListing.path, await realpath(nestedAlpha));
  assert.equal(nestedListing.parentPath, realAllowed);
  assert.deepEqual(
    nestedListing.entries.map((entry) => entry.name),
    ['internal-link', 'sub-app'],
  );
});

test('nativeNodeListDir rejects traversal, sibling prefixes, and symlink escapes with AUTH_FORBIDDEN', async () => {
  const deps = makeLocalDeps([allowedRoot], allowedRoot);

  for (const badPath of [
    path.join(allowedRoot, '..', 'outside'),
    outsideDir,
    siblingRoot,
    path.join(allowedRoot, 'escape-link'),
    '/etc',
  ]) {
    await assert.rejects(
      () => nativeNodeListDir({ executionNodeId: 'local', path: badPath }, adminPrincipal, deps),
      (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN',
      `expected AUTH_FORBIDDEN for ${badPath}`,
    );
  }
});

test('nativeNodeListDir rejects invalid params with INVALID_PARAMS', async () => {
  const deps = makeLocalDeps([allowedRoot]);

  await assert.rejects(
    () => nativeNodeListDir({ path: 'relative/path' }, adminPrincipal, deps),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    () => nativeNodeListDir({ path: '~/projects' }, adminPrincipal, deps),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    () => nativeNodeListDir({ executionNodeId: '' }, adminPrincipal, deps),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'INVALID_PARAMS',
  );
});

test('nativeNodeListDir rejects unauthorized principals and empty allowedRoots', async () => {
  const unenrolled: Principal = {
    id: 'stranger-1',
    generation: 0,
    subject: { type: 'person', displayName: 'Stranger' },
    roles: [],
  };
  await assert.rejects(
    () => nativeNodeListDir({ executionNodeId: 'local' }, unenrolled),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN',
  );
  await assert.rejects(
    () => nativeNodeListDir({ executionNodeId: 'local' }, adminPrincipal, makeLocalDeps([])),
    (error: unknown) => error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN',
  );
});

test('authorization classifies native.node.listDir as native-owner', () => {
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION['native.node.listDir']?.classification,
    'native-owner',
  );
});
