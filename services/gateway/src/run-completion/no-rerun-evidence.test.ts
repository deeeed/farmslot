import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { ReviewDiffSnapshot } from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const { publicationBaselineContext, resolvePublicationManifest } =
  await import('./publication-artifacts.js');
const { buildPackageEvidenceManifest, readCurrentPackageEvidence } =
  await import('./package-evidence-manifest.js');
const { verifyFrozenPublicationEvidence } = await import('./recorded-publication-evidence.js');
const { sameHeadFixture } = await import('./recorded-publication-evidence.test-support.js');
const { retainRunFixture } = await import('../run-engine/test-fixtures.js');

const RECORDED = 'c'.repeat(40);
const MOVED = 'd'.repeat(40);
const REASON = 'c..d: comments only';
const comparison = (headSha: string): ReviewDiffSnapshot => ({
  source: 'local-git',
  baseRef: 'origin/main',
  baseSha: 'a'.repeat(40),
  headRef: 'feature',
  headSha,
  capturedAt: '2026-12-28T10:00:00.000Z',
});

/** Two recipe attempts at RECORDED, a plain screenshot, and declarations that name all three. */
async function fixture(t: TestContext) {
  const f = await sameHeadFixture(t, undefined, RECORDED);
  const artifacts = path.join(f.taskDir, 'artifacts');
  await writeFile(path.join(artifacts, 'design.png'), 'design reference');
  f.inventory.push({
    path: 'artifacts/design.png',
    purpose: 'screenshot',
    sha256: createHash('sha256').update('design reference').digest('hex'),
  });
  await writeFile(
    f.declarationPath,
    JSON.stringify({
      version: 1,
      before_after_pairs: [
        { label: 'Changed value', before: 'design.png', after: `${f.headRoot}/proof.png` },
      ],
      standalone: [
        { label: 'Second attempt', file: `${f.baselineRoot}/proof.png` },
        { label: 'Design', file: 'design.png' },
      ],
      videos: { preferred: false, after: `${f.headRoot}/after.mp4` },
    }),
  );
  const resolve = (headSha: string) =>
    resolvePublicationManifest(f.taskDir, undefined, undefined, 1, {
      ...publicationBaselineContext(f.run, undefined, comparison(headSha)),
      headSha,
    });
  const decide = (name: string, text: string) => writeFile(path.join(artifacts, name), text);
  return { ...f, artifacts, resolve, decide };
}

for (const [name, text] of [
  ['no-rerun.json', JSON.stringify({ decision: 'no-rerun', reason: REASON })],
  ['no-rerun.md', `decision: no-rerun\nreason: ${REASON}\n`],
])
  test(`${name} leaves stale recipe captures out of the frozen package`, async (t) => {
    const f = await fixture(t);
    await f.decide(name, text);
    const resolved = await f.resolve(MOVED);
    assert.equal(resolved?.sourcePath, `artifacts/${name}`);
    assert.equal(resolved?.selectedArtifactRoot, undefined);
    assert.deepEqual(resolved?.manifest.before_after_pairs, []);
    assert.deepEqual(resolved?.manifest.standalone, [{ label: 'Design', file: 'design.png' }]);
    assert.equal(resolved?.manifest.videos?.after, undefined);

    const inventory = await buildPackageEvidenceManifest(
      f.taskDir,
      f.inventory,
      resolved!.manifest,
      1,
      publicationBaselineContext(f.run, undefined, comparison(MOVED)),
    );
    const paths = inventory.map((entry) => entry.path);
    assert.ok(paths.includes('artifacts/design.png'));
    assert.ok(paths.includes(`artifacts/${name}`), 'the package keeps the decision');
    assert.ok(!paths.some((file) => file.startsWith('artifacts/recipe-runs/')), paths.join('\n'));
    await retainRunFixture(f.run);
    await verifyFrozenPublicationEvidence(
      f.run,
      inventory,
      ['artifacts/design.png'],
      undefined,
      MOVED,
      comparison(MOVED),
    );
  });

test('a waived attempt with nothing else declared publishes no evidence', async (t) => {
  const f = await fixture(t);
  await rm(f.declarationPath);
  await f.decide('no-rerun.json', JSON.stringify({ decision: 'no-rerun', reason: REASON }));
  const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
  const { captureRunOutput } = await import('./output.js');
  const run = createRun({ flowType: 'dev', project: 'no-rerun-proof', ticketOrPr: 'TEST-WAIVED' });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  updateRun(run.id, {
    taskFile: f.run.taskFile,
    status: 'completing',
    branch: f.run.branch,
    recordedEvidenceContractVersion: 1,
  });
  await captureRunOutput(run.id, false, true, {
    forPublication: true,
    publicationComparison: comparison(MOVED),
  });
  // Without an explicit empty selection the package would detect every retained capture.
  const evidence = await readCurrentPackageEvidence(getRun(run.id)!, comparison(MOVED));
  assert.deepEqual(evidence.manifest?.standalone, []);
  assert.deepEqual(
    evidence.inventory.filter(({ path: file }) => /\.png$/u.test(file)),
    [],
  );
});

for (const [name, file, text] of [
  ['malformed JSON', 'no-rerun.json', '{"decision": "no-rerun", "reason":'],
  ['no reason', 'no-rerun.json', '{"decision": "no-rerun"}'],
  ['an empty reason', 'no-rerun.json', '{"decision": "no-rerun", "reason": " "}'],
  ['the opposite decision', 'no-rerun.json', '{"decision": "rerun", "reason": "changed"}'],
  ['Markdown without a reason', 'no-rerun.md', 'decision: no-rerun\n'],
  ['an instruction to rerun', 'no-rerun.md', 'Please rerun the recipe.\n'],
])
  test(`a no-rerun file with ${name} refuses the stale attempt`, async (t) => {
    const f = await fixture(t);
    await f.decide(file, text);
    await assert.rejects(f.resolve(MOVED), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, 'evidence-selection-invalid');
      assert.match(error.message, new RegExp(`artifacts/${file} does not waive it`));
      return true;
    });
  });

test('stale captures without a decision stay refused', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.resolve(MOVED), { code: 'evidence-selection-invalid' });
});

test('a decision left from an earlier round does not drop captures of the current head', async (t) => {
  const f = await fixture(t);
  const before = await f.resolve(RECORDED);
  await f.decide('no-rerun.json', JSON.stringify({ decision: 'no-rerun', reason: REASON }));
  assert.deepEqual(await f.resolve(RECORDED), before);
  assert.equal(before?.selectedArtifactRoot, f.headRoot);
});
