import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  type SourceConfiguration,
  type SourceLock,
  type SourceMaterialization,
  sourcePatchSha256,
  type SourceSelection,
} from '@farmslot/protocol';
import {
  resolveSourceBinding,
  validateEvalHarnessesConfig,
  withProjectSources,
} from '@farmslot/slot-config';
import {
  type SourceCommand,
  SourceGitStore,
  SourceMaterializer,
  type SourceVolume,
  SourceVolumeMissing,
} from '@farmslot/slot-config/sources';

import { withMachineEnv } from '../core/project-env.js';
import { assertPublicBenchSourcesPublishable } from '../methods/eval/public-bench-guard.js';
import { materializeHarnessCommand } from '../run-engine/eval-harness-lifecycle.js';

import { SourceAuthority } from './authority.js';
import { sealSourceSelections, sourceMaterializeParams } from './patch-snapshots.js';

const execute = promisify(execFile);
const REPOS = {
  pack: 'https://example.test/team/pack',
  provider: 'https://example.test/team/provider',
  harness: 'https://example.test/team/harness',
};
const PACK_PROJECT = {
  name: 'demo',
  qa: {
    default_profile: 'smoke',
    profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa-checklist' }],
  },
  recipe: { provider: { module: 'provider.mjs', root: { sourceId: 'provider', entry: '.' } } },
  // A source-only catalog entry: its harness joins the lock through this declaration alone.
  eval_harnesses: {
    'controlled-harness': { source: 'harness' },
    // A harness inside the pack itself: no pack -> pack edge may enter the closure.
    'pack-harness': { source: 'pack', path: 'harness' },
  },
};
const PATCH = [
  'diff --git a/provider.mjs b/provider.mjs',
  '--- a/provider.mjs',
  '+++ b/provider.mjs',
  '@@ -1 +1 @@',
  "-export const behavior = 'stock';",
  "+export const behavior = 'patched';",
  '',
].join('\n');

/** A `diff -u` hunk whose headers end in tab-separated timestamps. */
const TIMESTAMPED = (file: string, removed: string, added: string) =>
  `--- a/${file}\t2026-12-18 10:00:00.000000000 +0000\n+++ b/${file}\t2026-12-18 10:01:00.000000000 +0000\n@@ -1 +1 @@\n${removed}\n${added}\n`;

const scratch: string[] = [];
after(async () => {
  for (const directory of scratch.splice(0)) {
    // Fixture mounts are made read-only; restore write access so teardown always succeeds.
    await execute('chmod', ['-R', 'u+w', directory]);
    await rm(directory, { recursive: true, force: true });
  }
});

async function directory(name: string): Promise<string> {
  const created = await mkdtemp(path.join(os.tmpdir(), `controlled-provider-${name}-`));
  scratch.push(created);
  return created;
}

/** Real git, with the declared HTTPS identities served from local repositories. */
function localGit(repositories: Record<string, string>): SourceCommand {
  return async (program, args, input) => {
    const operation = execute(
      program,
      args.map((value) => repositories[value] ?? value),
      {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' },
      },
    );
    if (input) operation.child.stdin!.end(input);
    return (await operation).stdout;
  };
}

async function repository(files: Record<string, string>): Promise<string> {
  const root = await directory('repo');
  const git = (...args: string[]) =>
    execute('git', [
      '-C',
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=f@example.test',
      ...args,
    ]);
  await git('init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  await git('add', '.');
  await git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture');
  return root;
}

/** Copy then remove write bits: a stand-in for the platform read-only volume. */
class FixtureVolume implements SourceVolume {
  async publish(tree: string, _image: string, mount: string): Promise<void> {
    await mkdir(mount, { recursive: true });
    await cp(tree, mount, { recursive: true });
    await execute('chmod', ['-R', 'a-w', path.join(mount, 'tree')]);
  }
  async verify(mount: string): Promise<void> {
    if (!(await readdir(mount)).includes('tree')) throw new SourceVolumeMissing('volume missing');
  }
  async restore(_image: string, mount: string): Promise<void> {
    await this.verify(mount);
  }
}

async function fixture() {
  const pack = await repository({
    'project.json': JSON.stringify(PACK_PROJECT),
    'harness/package.json': JSON.stringify({ name: '@fixture/pack-harness' }),
  });
  const provider = await repository({
    'provider.mjs': "export const behavior = 'stock';\n",
    'package.json': JSON.stringify({ name: '@fixture/provider', type: 'module' }),
  });
  const harness = await repository({
    'package.json': JSON.stringify({ name: '@fixture/harness' }),
  });
  const command = localGit({
    [REPOS.pack]: pack,
    [REPOS.provider]: provider,
    [REPOS.harness]: harness,
  });
  const configuration: SourceConfiguration = {
    schemaVersion: 1,
    revision: 1,
    pollIntervalMs: 60_000,
    sources: [
      { id: 'pack', kind: 'pack', repo: REPOS.pack },
      { id: 'provider', kind: 'helper', repo: REPOS.provider },
      { id: 'harness', kind: 'helper', repo: REPOS.harness },
    ],
    packs: { demo: { sourceId: 'pack', entry: '.' } },
  };
  const gatewayRoot = await directory('gateway');
  const authority = await SourceAuthority.open(
    configuration,
    gatewayRoot,
    new SourceGitStore(gatewayRoot, command),
  );
  await authority.reconcile();
  const nodeRoot = await directory('node');
  const node = new SourceMaterializer(
    'node-a',
    nodeRoot,
    new SourceGitStore(nodeRoot, command),
    new FixtureVolume(),
  );
  const main = authority.resolutions().find((value) => value.sourceId === 'provider')!.commit!;
  return { authority, gatewayRoot, node, nodeRoot, main };
}

/** Node RPC equivalent: verified patch bytes arrive with the lock and are sealed first. */
async function nodeMaterialize(
  gatewayRoot: string,
  node: SourceMaterializer,
  lock: SourceLock,
): Promise<SourceMaterialization> {
  const params = await sourceMaterializeParams(gatewayRoot, lock);
  for (const [sha, content] of Object.entries(params.patches ?? {}))
    await node.patches.seal(content, sha);
  return node.materialize(params.lock);
}

async function patchedRun(
  authority: SourceAuthority,
  runId: string,
  selection: SourceSelection,
): Promise<SourceLock> {
  const prepared = await authority.prepareRunSelections(runId, [selection], 'tester');
  await authority.publishPins(
    prepared,
    [],
    () => undefined,
    () => undefined,
  );
  return authority.lock({ project: 'demo', runId });
}

async function providerBehavior(materialization: SourceMaterialization): Promise<string> {
  const binding = resolveSourceBinding({ sourceId: 'provider', entry: '.' }, materialization);
  const module = (await import(
    `${pathToFileURL(path.join(binding.root, 'provider.mjs')).href}?lock=${materialization.lock.digest}`
  )) as { behavior: string };
  return module.behavior;
}

test('stock and patched runs of one ticket get distinct sealed inputs with zero leakage', async () => {
  const { authority, gatewayRoot, node, main } = await fixture();
  const patchSha256 = await sourcePatchSha256(PATCH);
  const stock = await authority.lock({ project: 'demo', runId: 'run-stock' });
  const patched = await patchedRun(authority, 'run-patched', {
    sourceId: 'provider',
    selection: 'local-patch',
    baseCommit: main,
    patchSha256,
    patchContent: PATCH,
    label: 'stock-vs-patched',
  });
  const stockEntry = stock.entries.find((entry) => entry.sourceId === 'provider')!;
  const patchedEntry = patched.entries.find((entry) => entry.sourceId === 'provider')!;
  assert.notEqual(stock.digest, patched.digest);
  assert.notEqual(stockEntry.treeDigest, patchedEntry.treeDigest);
  assert.equal(patchedEntry.commit, main);
  assert.equal(patchedEntry.baseCommit, main);
  assert.equal(patchedEntry.patchSha256, patchSha256);
  assert.equal(patched.containsLocalPatch, true);
  assert.equal(stock.containsLocalPatch, undefined);
  assert.equal(stockEntry.patchSha256, undefined);
  // Durable gateway state keeps digests only; content lives in the 0444 snapshot.
  const durable = await readFile(path.join(gatewayRoot, 'authority.json'), 'utf8');
  assert.ok(durable.includes(patchSha256));
  assert.ok(!durable.includes("behavior = 'patched'") && !durable.includes('patchContent'));
  const snapshot = path.join(gatewayRoot, 'patch-snapshots', `${patchSha256}.patch`);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o444);

  const stockRun = await nodeMaterialize(gatewayRoot, node, stock);
  const patchedRunInputs = await nodeMaterialize(gatewayRoot, node, patched);
  assert.equal(
    patchedRunInputs.receipt.sources.find((s) => s.sourceId === 'provider')?.patchSha256,
    patchSha256,
  );
  assert.equal(
    stockRun.receipt.sources.find((s) => s.sourceId === 'provider')?.patchSha256,
    undefined,
  );
  assert.notEqual(stockRun.roots.provider, patchedRunInputs.roots.provider);
  assert.equal(stockRun.roots.pack, patchedRunInputs.roots.pack);
  assert.equal(await providerBehavior(stockRun), 'stock');
  assert.equal(await providerBehavior(patchedRunInputs), 'patched');
  // The patched publication never touched the stock generation.
  await node.verify(stock);
  assert.equal(await providerBehavior(await node.verify(stock)), 'stock');

  // Locked shells never see a pool provider root.
  const shell = withProjectSources(
    { project: 'demo', pack: { sourceId: 'pack', entry: '.' }, materialization: patchedRunInputs },
    () => withMachineEnv('run', { machineEnv: { MM_HARNESS_PACKAGE_ROOT: '/pool/harness' } }),
  );
  assert.match(shell, /unset MM_HARNESS_PACKAGE_ROOT/);
  assert.doesNotMatch(shell, /\/pool\/harness/);

  assert.throws(
    () =>
      assertPublicBenchSourcesPublishable({
        id: 'run-patched',
        sourcePlan: { state: 'planned', lock: patched, workerLock: patched, bindings: [] },
      }),
    { code: 'SOURCE_LOCAL_PATCH_UNPUBLISHABLE' },
  );
  assertPublicBenchSourcesPublishable({
    id: 'run-stock',
    sourcePlan: { state: 'planned', lock: stock, workerLock: stock, bindings: [] },
  });
});

test('tampered snapshots, trees and receipts fail closed before any provider import', async () => {
  const { authority, gatewayRoot, node, nodeRoot, main } = await fixture();
  const patchSha256 = await sourcePatchSha256(PATCH);
  const lock = await patchedRun(authority, 'run-tamper', {
    sourceId: 'provider',
    selection: 'local-patch',
    baseCommit: main,
    patchSha256,
    patchContent: PATCH,
  });
  const materialized = await nodeMaterialize(gatewayRoot, node, lock);

  const snapshot = node.patches.file(patchSha256);
  await chmod(snapshot, 0o644);
  await assert.rejects(node.verify(lock), /not a sealed read-only file/);
  await writeFile(snapshot, PATCH.replace('patched', 'tampered'));
  await chmod(snapshot, 0o444);
  await assert.rejects(node.verify(lock), /Local patch snapshot drift/);
  await chmod(snapshot, 0o644);
  await writeFile(snapshot, PATCH);
  await chmod(snapshot, 0o444);
  await node.verify(lock);

  const file = path.join(materialized.roots.provider, 'provider.mjs');
  await chmod(file, 0o644);
  await writeFile(file, "export const behavior = 'leaked';\n");
  await assert.rejects(node.verify(lock), /Source drift: provider/);
  await writeFile(file, "export const behavior = 'patched';\n");
  await node.verify(lock);

  const receipt = path.join(nodeRoot, 'receipts', `${lock.digest}.json`);
  const stored = JSON.parse(await readFile(receipt, 'utf8')) as SourceMaterialization;
  stored.receipt.sources = stored.receipt.sources.map(({ patchSha256: _sha, ...source }) => source);
  await writeFile(receipt, JSON.stringify(stored));
  await assert.rejects(node.verify(lock), /does not match the authorized lock/);
});

test('ingress refuses mismatched digests, invalid payloads, missing bases and non-run scopes', async () => {
  const { authority, gatewayRoot, main } = await fixture();
  const patchSha256 = await sourcePatchSha256(PATCH);
  const patch = { sourceId: 'provider', selection: 'local-patch' as const, baseCommit: main };
  await assert.rejects(
    authority.prepareRunSelections(
      'run-a',
      [{ ...patch, patchSha256: '0'.repeat(64), patchContent: PATCH }],
      'tester',
    ),
    /does not match its SHA-256/,
  );
  await assert.rejects(
    authority.prepareRunSelections(
      'run-b',
      [{ ...patch, patchSha256, patchContent: `${PATCH}\0` }],
      'tester',
    ),
    /without NUL/,
  );
  const oversized = `${PATCH}${'+x\n'.repeat(200_000)}`;
  await assert.rejects(
    authority.prepareRunSelections(
      'run-c',
      [{ ...patch, patchSha256: await sourcePatchSha256(oversized), patchContent: oversized }],
      'tester',
    ),
    /at most 512 KiB/,
  );
  await assert.rejects(
    authority.prepareRunSelections('run-d', [{ ...patch, patchSha256 }], 'tester'),
    { code: 'ENOENT' },
  );
  await assert.rejects(
    sealSourceSelections(gatewayRoot, [{ ...patch, patchSha256, patchContent: PATCH }], 'node'),
    /only be selected for one run/,
  );
  await assert.rejects(
    authority.prepareRunSelections(
      'run-e',
      [{ ...patch, baseCommit: 'f'.repeat(40), patchSha256, patchContent: PATCH }],
      'tester',
    ),
    /not an upstream commit/,
  );
  // Dependency declarations and required paths come from the base: patches cannot change them.
  for (const [content, reason] of [
    [PATCH.replaceAll('provider.mjs', 'project.json'), /dependency declarations: project.json/],
    [
      `${PATCH}diff --git a/package.json b/package.json\ndeleted file mode 100644\n--- a/package.json\n+++ /dev/null\n@@ -1 +0,0 @@\n-{}\n`,
      /cannot delete/,
    ],
    // Standard `diff -u` headers carry tab-separated timestamps after the path.
    [
      TIMESTAMPED('project.json', '-{}', '+{"switched":true}'),
      /dependency declarations: project.json/,
    ],
    [
      TIMESTAMPED('farm-sources.json', '-{}', '+{"schemaVersion":1,"dependencies":[]}'),
      /dependency declarations: farm-sources.json/,
    ],
  ] as const)
    await assert.rejects(
      authority.prepareRunSelections(
        'run-closure',
        [{ ...patch, patchSha256: await sourcePatchSha256(content), patchContent: content }],
        'tester',
      ),
      reason,
    );
  const exact = await patchedRun(authority, 'run-commit', {
    sourceId: 'provider',
    selection: 'commit',
    ref: main,
  });
  const entry = exact.entries.find((value) => value.sourceId === 'provider')!;
  assert.equal(entry.commit, main);
  assert.equal(entry.pin?.selection, 'commit');
  assert.equal(exact.containsLocalPatch, undefined);
});

test('a source-only eval harness loads, joins the lock and binds at eval preparation', async () => {
  validateEvalHarnessesConfig(PACK_PROJECT, 'pack/project.json');
  const { authority, gatewayRoot, node } = await fixture();
  const lock = await authority.lock({ project: 'demo', runId: 'run-eval' });
  const entry = lock.entries.find((value) => value.sourceId === 'harness');
  assert.ok(entry, 'the catalog declaration alone brings the harness into the closure');
  const materialization = await nodeMaterialize(gatewayRoot, node, lock);
  const harness = withProjectSources(
    { project: 'demo', pack: { sourceId: 'pack', entry: '.' }, materialization },
    () => materializeHarnessCommand({ name: 'controlled-harness' }, '/unused', PACK_PROJECT),
  );
  assert.equal(
    harness.harnessDir,
    resolveSourceBinding({ sourceId: 'harness', entry: '.' }, materialization).root,
  );
  assert.equal(harness.sourceEnvironment?.FARMSLOT_SOURCE_LOCK_DIGEST, lock.digest);
  assert.match(harness.resolvedShaCommand ?? '', new RegExp(entry.commit));
  // The same-pack harness composed without a self-edge and binds inside the pack tree.
  const packEntry = lock.entries.find((value) => value.sourceId === 'pack')!;
  assert.ok(!packEntry.dependencies.some((dependency) => dependency.sourceId === 'pack'));
  const own = withProjectSources(
    { project: 'demo', pack: { sourceId: 'pack', entry: '.' }, materialization },
    () => materializeHarnessCommand({ name: 'pack-harness' }, '/unused', PACK_PROJECT),
  );
  assert.equal(
    own.harnessDir,
    resolveSourceBinding({ sourceId: 'pack', entry: 'harness' }, materialization).root,
  );
});
