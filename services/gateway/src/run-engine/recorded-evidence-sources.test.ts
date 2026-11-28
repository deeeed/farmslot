import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { readRecordedEvidencePackage } from '@farmslot/adapter-sdk';
import { validateRecordedEvidencePackage } from '@farmslot/adapter-sdk/evidence';
import type { ArtifactRef, ReadyGatePrPackage, Run } from '@farmslot/protocol';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Serve temp task fixtures directly through the real SDK reader without disk run-bundle setup.
const retainedArtifacts = await import('../run-completion/retained-artifacts.js');
mock.module('../run-completion/retained-artifacts.js', {
  namedExports: {
    ...retainedArtifacts,
    retainedRunBundleRef: (run: Run) => run.artifactBundle,
    retainedRunTaskDirectory: async (run: Run) => realpath(path.dirname(run.taskFile!)),
    readRetainedRunText: async (run: Run, relativePath: string) =>
      readFile(path.join(path.dirname(run.taskFile!), relativePath), 'utf8'),
    readRetainedEvidencePackage: async (run: Run, root: string) =>
      readRecordedEvidencePackage(path.join(path.dirname(run.taskFile!), root)),
    retainedTaskActionInputs: async () => ({ available: true, actions: [] }),
  },
});

const {
  readFrozenPublicationRecipeSources,
  readFrozenRecordedEvidenceSources,
  readGateRecordedEvidenceSources,
  recordedEvidenceRoots,
} = await import('./recorded-evidence-sources.js');
const { computeReadyGatePackageHash } = await import('../run-completion/ready-gate-package.js');
const { verifyFrozenPublicationEvidence } =
  await import('../run-completion/recorded-publication-evidence.js');

function makeFixtureRun(taskDir: string): Run {
  return {
    id: 'run-nested-summary',
    familyId: 'family-1',
    parentRunId: null,
    familyRootTicketOrPr: 'MANUAL-000216',
    lane: 'comparison',
    variant: 'codex',
    flowType: 'dev',
    mode: 'autonomous',
    status: 'human-gating',
    project: 'farmslot-farm',
    ticketOrPr: 'MANUAL-000216',
    slotId: 'slot-1',
    branch: 'feat/manual-000216',
    taskFile: path.join(taskDir, 'TASK.md'),
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'test',
      runner: 'codex',
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    recordedEvidenceContractVersion: 1,
  };
}

function makeGatePackage(inventory: ArtifactRef[], selectedEvidenceKeys: string[] = []) {
  const pkg: Omit<ReadyGatePrPackage, 'packageHash'> = {
    id: 'pkg-1',
    artifactPath: 'artifacts/pr-package.json',
    headSha: 'a'.repeat(40),
    branch: 'feat/manual-000216',
    diffStat: { files: 1, additions: 2, deletions: 1 },
    draftTitle: 'Fix nested summary resolution',
    draftBody: 'Body',
    evidenceManifest: inventory,
    selectedEvidenceKeys,
    validationSummaryPath: null,
    validationSummaryHash: null,
    reviewArtifactIds: [],
    gatePolicy: {
      owner: 'human',
      dispatchMode: 'interactive',
      publishAuthority: 'human',
      reason: 'local-first publication requires human approval',
    },
    publicationTarget: 'ready',
    publicationStatus: 'not_published',
    createdAt: '2026-11-28T00:00:00.000Z',
  };
  return { ...pkg, packageHash: computeReadyGatePackageHash(pkg) } satisfies ReadyGatePrPackage;
}

async function writeBundleFiles(
  taskDir: string,
  files: Record<string, string>,
): Promise<ArtifactRef[]> {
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
  return inventory;
}

test('frozen evidence reader resolves root attempt over alphabetically-earlier nested summary.json', async (t) => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'recorded-evidence-nested-summary-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));

  const attemptRel = 'recipe-runs/attempt-1';
  const nestedRel = `${attemptRel}/.sandbox/sub`;
  const inventory = await writeBundleFiles(taskDir, {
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
  });

  const nestedIndex = inventory.findIndex(
    (entry) => entry.path === `artifacts/${nestedRel}/summary.json`,
  );
  const rootSummaryIndex = inventory.findIndex(
    (entry) => entry.path === `artifacts/${attemptRel}/summary.json`,
  );
  assert.ok(nestedIndex >= 0 && rootSummaryIndex >= 0 && nestedIndex < rootSummaryIndex);
  assert.deepEqual(recordedEvidenceRoots(inventory), [`artifacts/${attemptRel}`]);

  const run = makeFixtureRun(taskDir);
  const publicationSources = await readFrozenPublicationRecipeSources(run, inventory, []);
  assert.equal(publicationSources.length, 1);
  assert.equal(publicationSources[0]?.artifactPrefix, `artifacts/${attemptRel}/`);
  assert.equal(validateRecordedEvidencePackage(publicationSources[0]!.input).status, 'valid');

  const directSources = await readFrozenRecordedEvidenceSources(run, inventory, []);
  assert.equal(directSources.length, 1);
  assert.equal(directSources[0]?.artifactPrefix, `artifacts/${attemptRel}/`);

  const gateSources = await readGateRecordedEvidenceSources(run, makeGatePackage(inventory));
  assert.equal(gateSources.length, 1);
  assert.equal(gateSources[0]?.artifactPrefix, `artifacts/${attemptRel}/`);
  assert.equal(validateRecordedEvidencePackage(gateSources[0]!.input).status, 'valid');
});

test('selected media from an incomplete sibling attempt remains subject to closure rejection', async (t) => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'recorded-evidence-incomplete-sibling-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));

  const attemptRel = 'recipe-runs/attempt-1';
  const siblingRel = 'recipe-runs/sibling-incomplete';
  const inventory = await writeBundleFiles(taskDir, {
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
      ],
    })}\n`,
    // Incomplete sibling: declared in artifacts/evidence-manifest.json, has summary.json and media,
    // but is missing trace.json / artifact-manifest.json.
    [`artifacts/${siblingRel}/summary.json`]: `${JSON.stringify({ status: 'pass' })}\n`,
    [`artifacts/${siblingRel}/proof.png`]: 'synthetic-png-bytes',
    'artifacts/evidence-manifest.json': `${JSON.stringify({
      version: 1,
      standalone: [{ file: `artifacts/${siblingRel}/proof.png`, label: 'Incomplete sibling' }],
    })}\n`,
    'artifacts/latest-valid-recipe-run.json': `${JSON.stringify({
      version: 1,
      relativeArtifactRoot: attemptRel,
    })}\n`,
  });

  // Independent incomplete sibling stays visible to root discovery for closure enforcement.
  assert.deepEqual(recordedEvidenceRoots(inventory), [
    `artifacts/${attemptRel}`,
    `artifacts/${siblingRel}`,
  ]);

  const run = makeFixtureRun(taskDir);
  const siblingMedia = `artifacts/${siblingRel}/proof.png`;
  await assert.rejects(
    readFrozenPublicationRecipeSources(run, inventory, [siblingMedia]),
    /captured baseline artifact-manifest\.json is missing/i,
  );
  await assert.rejects(
    verifyFrozenPublicationEvidence(run, inventory, [siblingMedia]),
    /captured baseline artifact-manifest\.json is missing/i,
  );
});
