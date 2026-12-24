import assert from 'node:assert/strict';
import test from 'node:test';

import {
  pickRecipeEvidence,
  readRecipeEvidence,
  writeRecipeEvidence,
} from './recipe-evidence-url-state.js';

const read = (query: string) => readRecipeEvidence(new URLSearchParams(query));
const write = (query: string, selection?: ReturnType<typeof read>) =>
  `${writeRecipeEvidence(new URLSearchParams(query), selection)}`;

test('an address keeps what it picks, beside what other panels keep there', () => {
  for (const query of [
    'recipeRun=r&recipeDependency=d&recipeNode=n&recipeArtifact=a.png',
    'recipeRun=r&recipeNode=n&recipeEvidenceMode=all',
    'recipeRun=r&recipeArtifact=a.png&recipeViewer=1&recipeViewerMode=compare&recipeViewerPair=2',
  ])
    assert.equal(write('', read(query)), query);
  assert.equal(
    write('panel=evidence&recipeRun=old', read('recipeRun=new')),
    'panel=evidence&recipeRun=new',
  );
  assert.equal(write('panel=evidence&recipeRun=old&recipeViewer=1'), 'panel=evidence');
});

test('an address with unusable values falls back to the defaults', () => {
  const selection = read(
    'recipeEvidenceMode=node&recipeViewer=0&recipeViewerMode=x&recipeViewerPair=-1',
  );
  assert.deepEqual(selection, read(''));
  assert.equal(read('recipeNode=n').mode, 'node');
});

test('a pick ends what was picked within the former one', () => {
  const link = read('recipeRun=r&recipeDependency=d&recipeNode=n&recipeArtifact=a&recipeViewer=1');
  const after = (pick: Parameters<typeof pickRecipeEvidence>[1]) =>
    write('', pickRecipeEvidence(link, pick));
  assert.equal(
    after({ artifact: 'b' }),
    'recipeRun=r&recipeDependency=d&recipeNode=n&recipeArtifact=b',
  );
  assert.equal(
    after({ mode: 'all' }),
    'recipeRun=r&recipeDependency=d&recipeNode=n&recipeEvidenceMode=all',
  );
  assert.equal(after({ node: 'm' }), 'recipeRun=r&recipeDependency=d&recipeNode=m');
  assert.equal(after({ recipe: '' }), 'recipeRun=r');
  assert.equal(after({ attempt: 's' }), 'recipeRun=s');
});

test("a decision's own file names no attempt", () => {
  const read = readRecipeEvidence(new URLSearchParams('recipeRun=decision-evidence'));
  assert.equal(read.attempt, '');
});
