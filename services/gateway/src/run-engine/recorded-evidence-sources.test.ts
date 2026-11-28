import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { validateRecordedEvidencePackage } from '@farmslot/adapter-sdk/evidence';
import type { ArtifactRef } from '@farmslot/protocol';

import { computeReadyGatePackageHash } from '../run-completion/ready-gate-package.js';

import {
  readFrozenPublicationRecipeSources,
  readFrozenRecordedEvidenceSources,
  readGateRecordedEvidenceSources,
  recordedEvidenceRoots,
} from './recorded-evidence-sources.js';
import { makeReadyGatePackage, makeRun, retainRunFixture } from './test-fixtures.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

test('frozen evidence reader resolves root attempt over alphabetically-earlier nested summary.json', async (t) => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'recorded-evidence-nested-summary-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));

  const attemptRel = 'recipe-runs/attempt-1';
  const nestedRel = `${attemptRel}/.sandbox/sub`;
  const files: Record<string, string> = {
    [`artifacts/${nestedRel}/summary.json`]: `${JSON.stringify({ status: 'pass', nested: true })}\n`,
    [`artifacts/${attemptRel}/summary.json`]: `${JSON.stringify({
      status: 'pass',
      total: 1,
      passed: 1,
      failed: 0,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
    })}\n`,
    [`artifacts/${attemptRel}/trace.json`]: `${JSON.stringify([
      { nodeId: 'done', action: 'end', ok: true },
    ])}\n`,
    [`artifacts/${attemptRel}/artifact-manifest.json`]: `${JSON.stringify({
      version: 1,
      runStatus: 'pass',
      artifacts: [
        { path: 'summary.json', type: 'summary' },
        { path: 'trace.json', type: 'trace' },
        { path: '.sandbox/sub/summary.json', type: 'json' },
      ],
    })}\n`,
    'artifacts/latest-valid-recipe-run.json': `${JSON.stringify({
      version: 1,
      relativeArtifactRoot: attemptRel,
    })}\n`,
  };

  const inventory: ArtifactRef[] = [];
  for (const [relativePath, content] of Object.entries(files).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const absolutePath = path.join(taskDir, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
    inventory.push({
      path: relativePath,
      purpose: 'other',
      sha256: sha256(content),
    });
  }

  const nestedIndex = inventory.findIndex(
    (entry) => entry.path === `artifacts/${nestedRel}/summary.json`,
  );
  const rootSummaryIndex = inventory.findIndex(
    (entry) => entry.path === `artifacts/${attemptRel}/summary.json`,
  );
  assert.ok(nestedIndex >= 0 && rootSummaryIndex >= 0 && nestedIndex < rootSummaryIndex);

  // Direct root discovery ignores incomplete nested summary.json even without a pointer.
  assert.deepEqual(recordedEvidenceRoots(inventory), [`artifacts/${attemptRel}`]);

  await writeFile(path.join(taskDir, 'TASK.md'), '# Nested summary regression\n');
  const run = makeRun({ taskFile: path.join(taskDir, 'TASK.md') });
  run.recordedEvidenceContractVersion = 1;
  await retainRunFixture(run);

  const publicationSources = await readFrozenPublicationRecipeSources(
    run,
    inventory,
    [],
    run.artifactBundle,
  );
  assert.equal(publicationSources.length, 1);
  assert.equal(publicationSources[0]?.artifactPrefix, `artifacts/${attemptRel}/`);
  assert.equal(validateRecordedEvidencePackage(publicationSources[0]!.input).status, 'valid');

  const directSources = await readFrozenRecordedEvidenceSources(
    run,
    inventory,
    [],
    run.artifactBundle,
  );
  assert.equal(directSources.length, 1);
  assert.equal(directSources[0]?.artifactPrefix, `artifacts/${attemptRel}/`);

  const prepared = makeReadyGatePackage({
    id: 'nested-summary-gate',
    evidenceManifest: inventory,
    selectedEvidenceKeys: [],
    artifactBundle: run.artifactBundle,
  });
  prepared.packageHash = computeReadyGatePackageHash(prepared);
  const gateSources = await readGateRecordedEvidenceSources(run, prepared);
  assert.equal(gateSources.length, 1);
  assert.equal(gateSources[0]?.artifactPrefix, `artifacts/${attemptRel}/`);
  assert.equal(validateRecordedEvidencePackage(gateSources[0]!.input).status, 'valid');
});
