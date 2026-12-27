import assert from 'node:assert/strict';
import test from 'node:test';

import type { FamilyObservabilityArtifact } from '@farmslot/protocol';
import { type RunVisualPair, selectRunVisualEvidence } from '@farmslot/review-dispatch';

import { litBindings, litText } from '../../testing/lit-text.js';

import {
  renderRunVisualProof,
  type RunDetailVisual,
  type RunVisualProofContext,
} from './run-visual-proof.js';

const file = (path: string): FamilyObservabilityArtifact => ({
  runId: 'run-1',
  familyId: 'run-1',
  path,
  purpose: 'other',
  source: 'artifact-manifest',
});
const documents = [
  'ac-matrix.md',
  'acceptance-status.json',
  'approach.md',
  ...Array.from({ length: 140 }, (_, i) => `audit-${i}.json`),
].map((name) => file(`artifacts/${name}`));
const captures = [
  ...Array.from({ length: 12 }, (_, i) => file(`artifacts/recipe-runs/r1/shot-${i}.png`)),
  file('artifacts/recipe-runs/r1/z-flow.mp4'),
];

function context(
  runArtifacts: FamilyObservabilityArtifact[],
  extra: Partial<RunVisualProofContext> = {},
) {
  const opened: string[] = [];
  const ctx: RunVisualProofContext = {
    evidence: selectRunVisualEvidence({ runArtifacts, recipeRuns: [] }),
    loading: false,
    expanded: false,
    onToggleExpanded: () => opened.push('toggle'),
    url: (visual) => `/api/${visual.key}`,
    open: (visual) => opened.push(visual.key),
    openPair: (pair, visual) => opened.push(`${pair.claimId}:${visual.key}`),
    ...extra,
  };
  return { ctx, opened };
}
const click = (view: unknown, index: number) => {
  const handler = litBindings(view, '@click=')[index];
  assert.ok(typeof handler === 'function');
  handler();
};

test('captures behind 140+ documents are drawn, a video among them, and open the viewer', () => {
  const { ctx, opened } = context([...documents, ...captures]);
  const view = renderRunVisualProof(ctx);
  const text = litText(view);
  assert.match(text, /12 screenshots · 1 video/);
  assert.equal(text.match(/<img/g)?.length, 7);
  assert.equal(text.match(/<video/g)?.length, 1);
  assert.doesNotMatch(text, /ac-matrix|approach|\.json/);
  assert.match(text, /Show all 13/);
  click(view, 1);
  assert.deepEqual(opened, ['artifacts/recipe-runs/r1/shot-0.png']);
  const all = litText(renderRunVisualProof({ ...ctx, expanded: true }));
  assert.equal(all.match(/<img/g)?.length, 12);
});

test('a criterion’s pair leads the grid and opens its comparison', () => {
  const { ctx, opened } = context(captures);
  const [before, after] = ctx.evidence.visuals as [RunDetailVisual, RunDetailVisual];
  const pair: RunVisualPair<FamilyObservabilityArtifact> = {
    before,
    after,
    modelPaths: { before: before.key, after: after.key },
    claimId: 'AC-1',
  };
  const view = renderRunVisualProof({ ...ctx, evidence: { ...ctx.evidence, pairs: [pair] } });
  const text = litText(view);
  assert.ok(text.indexOf('visual-pair') < text.indexOf('visual-grid'));
  assert.equal(text.match(/title=artifacts\/recipe-runs\/r1\/shot-0\.png/g)?.length, 1);
  click(view, 2);
  assert.deepEqual(opened, [`AC-1:${after.key}`]);
});

test('no captures takes one line, and only once the attempts were read', () => {
  assert.match(litText(renderRunVisualProof(context(documents).ctx)), /No visual captures in this/);
  const reading = litText(renderRunVisualProof(context(documents, { loading: true }).ctx));
  assert.match(reading, /Looking for visual captures/);
  assert.doesNotMatch(reading, /visual-grid/);
});
