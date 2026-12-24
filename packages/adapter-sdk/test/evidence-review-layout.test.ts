import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { isRecord, type RecordedEvidencePackageInput } from '@farmslot/protocol';

import {
  createEvidenceReviewModel,
  evidenceFallbackMedia,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewComparisonViewRow,
  evidenceRowLayout,
} from '../src/evidence.js';

function visualPackage(): RecordedEvidencePackageInput {
  const fixture: { input: RecordedEvidencePackageInput } = JSON.parse(
    readFileSync(
      new URL('../../recipe-runner/test/fixtures/visual-review-package.json', import.meta.url),
      'utf8',
    ),
  );
  return fixture.input;
}

/** A screenshot the recipe took with no criterion recorded, as an untagged step does. */
function withScreenshot(pkg: RecordedEvidencePackageInput, file: string) {
  assert.ok(isRecord(pkg.manifest) && Array.isArray(pkg.manifest.artifacts));
  pkg.manifest.artifacts.push({ path: file, type: 'screenshot', label: 'Result' });
  pkg.artifactPaths = [...(pkg.artifactPaths ?? []), file];
  return pkg;
}

function media(
  name: string,
  overrides: Partial<EvidenceReviewComparisonMedia> = {},
): EvidenceReviewComparisonMedia {
  return {
    path: name,
    artifactPath: name,
    originalPath: name,
    identity: name,
    name,
    mediaType: 'image',
    clips: [],
    timing: 'untimed',
    eligible: true,
    ...overrides,
  };
}

const emptyRow: EvidenceReviewComparisonViewRow = createEvidenceReviewModel({
  criteria: [{ id: 'AC-1', text: 'Controls fit.' }],
}).comparisonView.rows[0]!;

test('a valid package that recorded no claims has a model with nothing to review', () => {
  const pkg = visualPackage();
  delete pkg.claims;
  assert.ok(isRecord(pkg.manifest) && isRecord(pkg.summary));
  delete pkg.summary.recipeRunId;
  pkg.manifest.artifacts = [{ path: 'recipe.json', type: 'recipe' }];
  const model = createEvidenceReviewModel({ package: pkg });
  assert.deepEqual(model.errors, []);
  assert.deepEqual(model.claims, []);
});

test('stills a claim names are its proof, not unassigned media', () => {
  const model = createEvidenceReviewModel({ package: visualPackage() });
  assert.deepEqual(model.errors, []);
  for (const row of model.comparisons) {
    assert.deepEqual(
      row.proof.map((entry) => entry.path),
      ['stills/1.png'],
    );
    // No role was recorded, so nothing here may be compared or carry a comparison refusal.
    assert.equal(row.proof[0]!.eligible, false);
    assert.equal(row.proof[0]!.limitation, undefined);
    assert.equal(row.selectedBefore ?? row.selectedAfter, undefined);
  }
  assert.ok(!model.unassigned.some((entry) => entry.path === 'stills/1.png'));
  assert.ok(
    model.comparisonView.rows.every((row) =>
      row.primaryFiles.every((file) => file.path !== 'stills/1.png'),
    ),
  );
});

test('a covers link binds an image under the package prefix without giving a verdict', () => {
  const pkg = withScreenshot(visualPackage(), 'screenshots/result.png');
  const unlinked = createEvidenceReviewModel({ package: pkg, artifactPrefix: 'artifacts/run/' });
  assert.deepEqual(unlinked.errors, []);
  assert.ok(unlinked.unassigned.some((entry) => entry.path === 'screenshots/result.png'));

  const linked = createEvidenceReviewModel({
    package: pkg,
    artifactPrefix: 'artifacts/run/',
    captureLinks: [{ id: 'check-1', evidence: ['screenshots/result.png', 'video.mp4'] }],
  });
  const proofOf = (id: string) =>
    linked.comparisons
      .find((entry) => entry.claim.id === id)!
      .proof.map((entry) => entry.artifactPath);
  // A chosen image leads its automatic still. The whole recording already plays as the clip; only the image is added.
  assert.deepEqual(proofOf('check-1'), [
    'artifacts/run/screenshots/result.png',
    'artifacts/run/stills/1.png',
  ]);
  assert.deepEqual(proofOf('case-1'), ['artifacts/run/stills/1.png']);
  assert.ok(!linked.unassigned.some((entry) => entry.path === 'screenshots/result.png'));
  assert.deepEqual(
    linked.claims.map((claim) => claim.status?.verdict),
    unlinked.claims.map((claim) => claim.status?.verdict),
  );
});

test('a capture that names its criterion but no role is proof there, never a side', () => {
  const pkg = withScreenshot(visualPackage(), 'screenshots/result.png');
  assert.ok(pkg.claims && isRecord(pkg.manifest) && Array.isArray(pkg.manifest.artifacts));
  Object.assign(pkg.manifest.artifacts.at(-1), {
    capture: {
      ac: 'check-1',
      recipeRunId: pkg.claims.recipeRunId,
      nodeId: 'assert-1',
      traceIndex: 1,
    },
  });
  const model = createEvidenceReviewModel({ package: pkg });
  assert.deepEqual(model.errors, []);
  const row = model.comparisons.find((entry) => entry.claim.id === 'check-1')!;
  assert.equal(row.proof[0]?.path, 'screenshots/result.png');
  assert.equal(row.before.length + row.after.length + row.review.length, 0);

  const covered = createEvidenceReviewModel({
    package: pkg,
    captureLinks: [{ id: 'case-1', evidence: ['screenshots/result.png'] }],
  });
  for (const id of ['check-1', 'case-1'])
    assert.ok(
      covered.comparisons
        .find((entry) => entry.claim.id === id)!
        .proof.some((entry) => entry.path === 'screenshots/result.png'),
      `${id} keeps the image its recorded binding or covers link names`,
    );
});

test('links add criteria to an After from the reviewed revision, never to a Before', () => {
  const HEAD = '2'.repeat(40);
  const linkedCapture = (
    role: 'before' | 'after' | 'review',
    { ac, head = HEAD, dirty = false }: { ac?: string; head?: string; dirty?: boolean },
  ) => {
    const pkg = withScreenshot(visualPackage(), 'screenshots/result.png');
    assert.ok(pkg.claims && isRecord(pkg.manifest) && Array.isArray(pkg.manifest.artifacts));
    Object.assign(pkg.manifest.artifacts.at(-1), {
      capture: {
        ...(ac ? { ac } : {}),
        role,
        sourceCommit: HEAD,
        sourceDirty: dirty,
        recipeRunId: pkg.claims.recipeRunId,
        nodeId: 'assert-1',
        traceIndex: 1,
      },
    });
    const model = createEvidenceReviewModel({
      package: pkg,
      comparisonSnapshot: { baseSha: '1'.repeat(40), headSha: head },
      captureLinks: ['check-1', 'case-1'].map((id) => ({
        id,
        evidence: ['screenshots/result.png'],
      })),
    });
    const isResult = (entry: EvidenceReviewComparisonMedia) =>
      entry.path === 'screenshots/result.png';
    return {
      sides: model.comparisons.filter((row) => row[role].some(isResult)).map((row) => row.claim.id),
      proof: model.comparisons.filter((row) => row.proof.some(isResult)).map((row) => row.claim.id),
    };
  };
  const both = linkedCapture('after', {}).proof;
  assert.deepEqual([...both].sort(), ['case-1', 'check-1'], 'no recorded criterion, both linked');
  const ac = 'check-1';
  assert.deepEqual(linkedCapture('after', { ac }), { sides: [ac], proof: ['case-1'] });
  assert.deepEqual(linkedCapture('before', { ac }), { sides: [ac], proof: [] });
  assert.deepEqual(linkedCapture('before', {}).proof, []);
  // An After from another or a changed revision is no result of this one.
  for (const refused of [{ head: '3'.repeat(40) }, { dirty: true }]) {
    assert.deepEqual(linkedCapture('after', refused).proof, []);
    assert.deepEqual(linkedCapture('after', { ...refused, ac }), { sides: [ac], proof: [] });
  }
});

test('a linked image the recipe manifest does not list is proof too', () => {
  const model = createEvidenceReviewModel({
    package: visualPackage(),
    artifactPrefix: 'artifacts/run/',
    artifacts: [{ path: 'artifacts/run/screenshots/extra.png', purpose: 'screenshot' }],
    captureLinks: [{ id: 'check-1', evidence: ['screenshots/extra.png'] }],
  });
  const proof = model.comparisons.find((entry) => entry.claim.id === 'check-1')!.proof;
  assert.equal(proof[0]?.artifactPath, 'artifacts/run/screenshots/extra.png');
  assert.equal(proof[0]?.limitation, undefined);
});

test('an unverifiable package binds nothing', () => {
  const model = createEvidenceReviewModel({
    package: visualPackage(),
    readErrors: ['Retained package unavailable.'],
    captureLinks: [{ id: 'check-1', evidence: ['stills/1.png'] }],
  });
  assert.ok(model.comparisons.every((row) => row.proof.length === 0));
});

test('a row is a pair only with both sides, else its single proof, else one line', () => {
  const before = media('before.png');
  const after = media('after.png');
  assert.deepEqual(evidenceRowLayout(emptyRow), {
    kind: 'compact',
    sides: [],
    more: [],
    unavailable: [],
  });

  const pair = evidenceRowLayout({
    ...emptyRow,
    before: [before],
    after: [after],
    selectedBefore: before,
    selectedAfter: after,
  });
  assert.equal(pair.kind, 'pair');
  assert.deepEqual(pair.sides, ['before', 'after']);

  const single = evidenceRowLayout({ ...emptyRow, after: [after], selectedAfter: after });
  assert.equal(single.kind, 'proof');
  assert.deepEqual(single.sides, ['after']);

  // Two captures and no choice yet: the side stays, or there is no way to choose.
  const choosing = evidenceRowLayout({ ...emptyRow, after: [after, media('other.png')] });
  assert.deepEqual(choosing.sides, ['after']);

  const [still, second] = [media('still.png'), media('second.png')];
  const proof = evidenceRowLayout({ ...emptyRow, proof: [still, second] });
  assert.equal(proof.kind, 'proof');
  assert.equal(proof.lead, still);
  assert.deepEqual(proof.more, [second]);
});

test('an After without a frozen revision shows; one that contradicts it stays refused', () => {
  const unchecked = media('after.png', {
    eligible: false,
    limitationCode: 'comparison-source-unavailable',
    limitation: 'Frozen review revision unavailable',
  });
  const shown = evidenceRowLayout({ ...emptyRow, after: [unchecked] });
  assert.equal(shown.lead, unchecked);
  assert.deepEqual(shown.unavailable, []);

  const contradicting = media('after.png', {
    eligible: false,
    limitationCode: 'comparison-source-mismatch',
  });
  const refused = evidenceRowLayout({ ...emptyRow, after: [contradicting] });
  assert.equal(refused.lead, undefined);
  assert.deepEqual(refused.unavailable, [contradicting]);
  assert.equal(refused.kind, 'proof', 'the refusal stays reachable');
});

test('unassigned media surfaces only while no criterion has a capture', () => {
  const artifacts = [
    { path: 'artifacts/walkthrough.mp4', purpose: 'video' },
    { path: 'artifacts/result.png', purpose: 'screenshot' },
  ];
  const criteria = [{ id: 'AC-1', text: 'Controls fit.' }];
  const model = createEvidenceReviewModel({ criteria, artifacts });
  assert.deepEqual(
    evidenceFallbackMedia(model).map((entry) => entry.artifactPath),
    ['artifacts/result.png', 'artifacts/walkthrough.mp4'],
  );
  model.setComparisonFilter('unassigned');
  assert.deepEqual(evidenceFallbackMedia(model), [], 'the filter lists them itself');

  const bound = createEvidenceReviewModel({ package: visualPackage() });
  assert.ok(bound.unassigned.length > 0);
  assert.deepEqual(evidenceFallbackMedia(bound), []);
});

test("another attempt's media comes after this attempt's", () => {
  const model = createEvidenceReviewModel({
    criteria: [{ id: 'AC-1', text: 'Controls fit.' }],
    artifactPrefix: 'artifacts/recipe-runs/2/',
    artifacts: [
      { path: 'artifacts/recipe-baseline-run/result.png', purpose: 'screenshot' },
      { path: 'artifacts/recipe-runs/2/result.png', purpose: 'screenshot' },
    ],
  });
  assert.deepEqual(
    evidenceFallbackMedia(model).map((entry) => entry.artifactPath),
    ['artifacts/recipe-runs/2/result.png', 'artifacts/recipe-baseline-run/result.png'],
  );
});
