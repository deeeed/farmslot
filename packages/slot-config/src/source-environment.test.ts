import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { SourceLock, SourceMaterialization } from '@farmslot/protocol';

import { sourceDigest } from './sources/git.js';
import { sourceLockDigest } from './sources/lock.js';
import { executionSourceContext } from './source-environment.js';

function lock(generation = 1): SourceLock {
  const content: Omit<SourceLock, 'digest'> = {
    schemaVersion: 1,
    context: { project: 'demo' },
    generation,
    declarationRevision: 1,
    pinRevision: 0,
    resolvedAt: '2026-12-01T00:00:00Z',
    packBindings: { demo: { sourceId: 'pack', entry: '.' } },
    entries: [
      {
        sourceId: 'pack',
        kind: 'pack',
        repo: 'https://example.test/team/pack',
        declaredRef: 'main',
        effectiveRef: 'main',
        commit: 'a'.repeat(40),
        objectFormat: 'sha1',
        treeDigest: 'b'.repeat(64),
        resolutionGeneration: 1,
        scope: 'farm',
        dependencies: [],
      },
    ],
  };
  return { ...content, digest: sourceLockDigest(content) };
}

/** Where the node materializer mounts the lock's single entry. */
function tree(cache: string, value: SourceLock): string {
  const [entry] = value.entries;
  const key = sourceDigest({
    repo: entry.repo,
    commit: entry.commit,
    treeDigest: entry.treeDigest,
    format: entry.objectFormat,
  });
  return path.join(cache, 'mounts', key, 'tree');
}

async function receipt(cache: string, value: SourceLock, receiptPath: string): Promise<void> {
  const stored: SourceMaterialization = {
    lock: value,
    roots: { pack: tree(cache, value) },
    receiptPath,
    receipt: {
      schemaVersion: 1,
      id: 'node-receipt',
      nodeId: 'node',
      lockDigest: value.digest,
      verifiedAt: value.resolvedAt,
      sources: value.entries.map((entry) => ({
        sourceId: entry.sourceId,
        commit: entry.commit,
        treeDigest: entry.treeDigest,
        protection: 'read-only-volume',
      })),
    },
  };
  await mkdir(path.dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, JSON.stringify(stored));
}

test('a substituted, drifted or unprotected execution receipt never yields a source context', async (t) => {
  const cache = await realpath(await mkdtemp(path.join(os.tmpdir(), 'source-environment-')));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const admitted = lock();
  await mkdir(tree(cache, admitted), { recursive: true });
  const canonical = path.join(cache, 'receipts', `${admitted.digest}.json`);
  await receipt(cache, admitted, canonical);
  const env = (receiptPath: string, digest = admitted.digest): NodeJS.ProcessEnv => ({
    FARMSLOT_SOURCE_RECEIPT: receiptPath,
    FARMSLOT_SOURCE_LOCK_DIGEST: digest,
    FARMSLOT_SOURCE_PACK_ID: 'pack',
    FARMSLOT_SOURCE_PACK_ENTRY: '.',
  });

  // An ordinary writable directory is not the protected tree the receipt attests.
  await assert.rejects(executionSourceContext(env(canonical)), /volume/i);
  await assert.rejects(executionSourceContext(env(canonical, 'c'.repeat(64))), /substituted/);

  // A copy that names itself is still not the lock's own receipt.
  const copy = path.join(cache, 'receipts', 'copy.json');
  await receipt(cache, admitted, copy);
  await assert.rejects(executionSourceContext(env(copy)), /substituted/);

  // A lock whose content changed under its digest no longer recomputes.
  const { digest: _digest, ...content } = lock(2);
  await receipt(cache, { ...content, digest: admitted.digest }, canonical);
  await assert.rejects(
    executionSourceContext(env(canonical)),
    /Invalid or unsupported source lock/,
  );
});
