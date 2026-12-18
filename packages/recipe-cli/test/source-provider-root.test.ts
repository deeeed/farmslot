import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createAdapterRegistry } from '@farmslot/adapter-sdk';
import type { ProjectConfig } from '@farmslot/protocol';

import { configureHarnessAdapters } from '../src/harness/adapters.js';
import { resolveProjectContext } from '../src/harness/context.js';
import { lockedProviderEnvironment } from '../src/harness/source-provider-root.js';

type ProviderDeclaration = NonNullable<ProjectConfig['recipe']>['provider'];

const roots: string[] = [];
const commit = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const PROVIDER = `export function createProvider() { throw new Error('not imported here'); }`;

function root(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'source-provider-')));
  roots.push(directory);
  return directory;
}

function write(directory: string, file: string, value: string): void {
  fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
  fs.writeFileSync(path.join(directory, file), value);
}

/** A pack declaring `provider`, a materialized provider tree, and an operator checkout. */
function fixture(provider: ProviderDeclaration) {
  const pack = root();
  const materialized = root();
  const operator = root();
  const config = {
    name: 'locked',
    repoUrl: '',
    paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
    recipe: { provider, adapter: 'headless' },
  } as ProjectConfig;
  write(pack, 'project.json', JSON.stringify(config));
  write(pack, 'provider.mjs', PROVIDER);
  write(materialized, 'provider.mjs', PROVIDER);
  write(operator, 'provider.mjs', PROVIDER);
  const resolve = (env: NodeJS.ProcessEnv, lockDigest?: string) =>
    resolveProjectContext({
      tokens: [],
      cwd: pack,
      projects: [{ config, root: pack }],
      load: { env },
      ...(lockDigest
        ? { resolveSourceBinding: () => ({ root: materialized, commit, lockDigest }) }
        : {}),
    });
  return { pack, materialized, operator, resolve };
}

const locked = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  FARMSLOT_SOURCE_RECEIPT: '/receipts/locked.json',
  FARMSLOT_SOURCE_LOCK_DIGEST: digest,
  ...extra,
});

beforeEach(() => configureHarnessAdapters(createAdapterRegistry()));
afterEach(() => {
  for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

test('an inherited source lock without a verified binding refuses before provider import', async () => {
  const declared = fixture({ module: 'provider.mjs', root: { sourceId: 'harness', entry: '.' } });
  await assert.rejects(declared.resolve(locked()), { code: 'SOURCE_LOCK_REQUIRED' });
  const local = fixture({ module: 'provider.mjs', root: { projectPath: '.' } });
  await assert.rejects(local.resolve(locked()), { code: 'SOURCE_LOCK_REQUIRED' });
  const legacy = await local.resolve({});
  assert.equal(legacy.project?.provider.module, path.join(local.pack, 'provider.mjs'));
});

test('a locked provider never falls back to an environment or ambient package root', async () => {
  const environment = fixture({ module: 'provider.mjs', root: { env: 'MM_HARNESS_PACKAGE_ROOT' } });
  await assert.rejects(
    environment.resolve(locked({ MM_HARNESS_PACKAGE_ROOT: environment.operator }), digest),
    { code: 'SOURCE_UNDECLARED' },
  );
  const installed = fixture({ module: '@org/harness/provider.mjs', package: '@org/harness' });
  write(
    installed.pack,
    'node_modules/@org/harness/package.json',
    JSON.stringify({ name: '@org/harness', version: '1.0.0' }),
  );
  write(installed.pack, 'node_modules/@org/harness/provider.mjs', PROVIDER);
  await assert.rejects(installed.resolve(locked(), digest), { code: 'SOURCE_UNDECLARED' });
  const escaping = fixture({ module: 'provider.mjs', root: { projectPath: '..' } });
  await assert.rejects(escaping.resolve(locked(), digest), { code: 'SOURCE_UNDECLARED' });
});

test('a binding from another lock is source drift; the admitted lock binds its own root', async () => {
  const declared = fixture({ module: 'provider.mjs', root: { sourceId: 'harness', entry: '.' } });
  await assert.rejects(declared.resolve(locked(), 'c'.repeat(64)), { code: 'SOURCE_DRIFT' });
  const context = await declared.resolve(
    locked({ MM_HARNESS_PACKAGE_ROOT: declared.operator }),
    digest,
  );
  assert.equal(context.project?.provider.module, path.join(declared.materialized, 'provider.mjs'));
  assert.equal(context.project?.provider.identity.head, commit);
});

test('locked provider resolution strips pool and ambient package roots; legacy keeps them', () => {
  const provider = { module: 'provider.mjs', root: { sourceId: 'harness', entry: '.' } };
  const pool = { MM_HARNESS_PACKAGE_ROOT: '/pool/harness', TOOL_HOME: '/pool/tool' };
  const resolveSourceBinding = () => ({ root: '/m', commit, lockDigest: digest });
  const strict = lockedProviderEnvironment(
    provider,
    '/pack',
    pool,
    locked({ X_PACKAGE_ROOT: '/x' }),
    {
      resolveSourceBinding,
    },
  );
  assert.equal(strict.MM_HARNESS_PACKAGE_ROOT, undefined);
  assert.equal(strict.X_PACKAGE_ROOT, undefined);
  assert.equal(strict.TOOL_HOME, '/pool/tool');
  const legacy = lockedProviderEnvironment(provider, '/pack', pool, {}, {});
  assert.equal(legacy.MM_HARNESS_PACKAGE_ROOT, '/pool/harness');
});
