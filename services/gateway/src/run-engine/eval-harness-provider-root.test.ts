import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { withProjectSources } from '@farmslot/slot-config';

import type { RawProjectJson } from '../core/config.js';
import { sourceTestLock, sourceTestMaterialization } from '../sources/source.test-support.js';

import { materializeHarnessCommand } from './eval-harness-lifecycle.js';

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(path.join(tmpdir(), 'eval-harness-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runShell(command: string): { status: number | null; stderr: string; stdout: string } {
  const result = spawnSync('bash', ['-c', `set -e; ${command}`], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout };
}

const LOCKED_HARNESS_PROJECT: RawProjectJson = {
  eval_harnesses: {
    'provider-harness': { path: 'harness', source: 'pack' },
  },
};

test('a provider package root is a valid harness without scripts/recipe-harness.sh', (t) => {
  const root = tempRoot(t);
  writeFileSync(path.join(root, 'package.json'), '{"name":"provider"}\n');
  const materialized = materializeHarnessCommand({ path: root }, path.join(root, 'source'));
  assert.equal(materialized.harnessDir, root);
  assert.equal(runShell(materialized.command).status, 0);
});

test('a harness root with neither a shell harness nor package.json is refused', (t) => {
  const root = tempRoot(t);
  const materialized = materializeHarnessCommand({ path: root }, path.join(root, 'source'));
  const result = runShell(materialized.command);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /neither scripts\/recipe-harness\.sh nor package\.json/);
});

test('the legacy shell harness root keeps working', (t) => {
  const root = tempRoot(t);
  mkdirSync(path.join(root, 'scripts'));
  writeFileSync(path.join(root, 'scripts', 'recipe-harness.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const materialized = materializeHarnessCommand({ path: root }, path.join(root, 'source'));
  assert.equal(runShell(materialized.command).status, 0);
});

test('a declared harness sourceId without a verified binding fails closed', () => {
  assert.throws(
    () =>
      materializeHarnessCommand(
        { name: 'provider-harness' },
        '/tmp/harness-source',
        LOCKED_HARNESS_PROJECT,
      ),
    /no verified binding/,
  );
  const lock = sourceTestLock();
  assert.throws(
    () =>
      materializeHarnessCommand({ name: 'pack' }, '/tmp/harness-source', undefined, {
        sourceProvenance: {
          state: 'locked',
          attemptId: 'run-1:1',
          lock,
          workerLock: lock,
          receiptIds: [],
          bindings: [],
          attempts: [],
        },
      }),
    /no verified binding/,
  );
});

test('a declared harness sourceId resolves to the locked materialization root', (t) => {
  const root = tempRoot(t);
  mkdirSync(path.join(root, 'harness'));
  writeFileSync(path.join(root, 'harness', 'package.json'), '{"name":"provider"}\n');
  const lock = sourceTestLock();
  const materialization = { ...sourceTestMaterialization(lock, 'node-1'), roots: { pack: root } };
  const materialized = withProjectSources(
    { project: 'demo', pack: lock.packBindings.demo, materialization },
    () =>
      materializeHarnessCommand(
        { name: 'provider-harness' },
        '/tmp/harness-source',
        LOCKED_HARNESS_PROJECT,
      ),
  );
  assert.equal(materialized.harnessDir, path.join(realpathSync(root), 'harness'));
  assert.doesNotMatch(materialized.command, /loose\/pool|git /);
  assert.equal(materialized.sourceEnvironment?.FARMSLOT_SOURCE_LOCK_DIGEST, lock.digest);
  assert.equal(materialized.sourceEnvironment?.FARMSLOT_SOURCE_RECEIPT, '/receipts/source.json');
  assert.equal(runShell(materialized.command).status, 0);
  assert.equal(runShell(materialized.resolvedShaCommand ?? '').stdout.trim(), 'a'.repeat(40));
  assert.throws(
    () =>
      withProjectSources({ project: 'demo', pack: lock.packBindings.demo, materialization }, () =>
        materializeHarnessCommand(
          { name: 'provider-harness', hash: 'c'.repeat(40) },
          '/tmp/harness-source',
          LOCKED_HARNESS_PROJECT,
        ),
      ),
    /does not match locked source/,
  );
});

test('a requested harness ref must name exactly what the run locked', (t) => {
  const root = tempRoot(t);
  mkdirSync(path.join(root, 'harness'));
  writeFileSync(path.join(root, 'harness', 'package.json'), '{"name":"provider"}\n');
  const lock = sourceTestLock();
  const materialization = { ...sourceTestMaterialization(lock, 'node-1'), roots: { pack: root } };
  const materialize = (axis: { ref?: string; hash?: string }) =>
    withProjectSources({ project: 'demo', pack: lock.packBindings.demo, materialization }, () =>
      materializeHarnessCommand(
        { name: 'provider-harness', ...axis },
        '/tmp/harness-source',
        LOCKED_HARNESS_PROJECT,
      ),
    );
  for (const ref of ['main', 'refs/heads/main', 'a'.repeat(40)])
    assert.equal(materialize({ ref }).harnessDir, path.join(realpathSync(root), 'harness'));
  // The lock selected main: an experiment branch would record one ref and run another.
  assert.throws(() => materialize({ ref: 'experiment/provider' }), /does not match locked source/);
  assert.throws(() => materialize({ hash: 'c'.repeat(40) }), /does not match locked source/);
  // An axis selector overrides a stale catalog default instead of failing on it.
  const catalog = (default_ref: string) => ({
    eval_harnesses: { 'provider-harness': { path: 'harness', source: 'pack', default_ref } },
  });
  const withCatalog = (axis: { ref?: string }, project: RawProjectJson) =>
    withProjectSources({ project: 'demo', pack: lock.packBindings.demo, materialization }, () =>
      materializeHarnessCommand(
        { name: 'provider-harness', ...axis },
        '/tmp/harness-source',
        project,
      ),
    );
  assert.ok(withCatalog({ ref: 'main' }, catalog('experiment/old')).harnessDir);
  assert.throws(() => withCatalog({}, catalog('experiment/old')), /does not match locked source/);
});

test('a legacy catalog location keeps source as a label, never a locked binding', (t) => {
  const root = tempRoot(t);
  writeFileSync(path.join(root, 'package.json'), '{"name":"provider"}\n');
  const materialized = materializeHarnessCommand({ name: 'labelled' }, path.join(root, 'source'), {
    eval_harnesses: { labelled: { local_path: root, source: 'pack' } },
  });
  assert.equal(materialized.harnessDir, root);
  assert.equal(materialized.sourceEnvironment, undefined);
});
