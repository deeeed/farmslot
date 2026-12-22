import assert from 'node:assert/strict';
import test from 'node:test';

import { extractBacklogAcceptanceCriteria, stripBacklogAcceptanceCriteriaSection } from './spec.js';

const SPEC = [
  '# Roadmap delivery projection',
  '',
  '## Problem',
  '',
  'Planning state and delivery evidence drift apart.',
  '',
  '## Acceptance Criteria',
  '',
  '- [ ] Checkbox-formatted AC keeps only the criterion text',
  '- [x] Checked checkbox AC is treated the same',
  '- Plain bullet AC stays as-is',
  '',
  '## Dispatch Notes',
  '',
  'Use the existing backlog queue.',
].join('\n');

test('extractBacklogAcceptanceCriteria strips checkbox markers from AC lines', () => {
  assert.deepEqual(extractBacklogAcceptanceCriteria(SPEC), [
    'Checkbox-formatted AC keeps only the criterion text',
    'Checked checkbox AC is treated the same',
    'Plain bullet AC stays as-is',
  ]);
});

test('stripBacklogAcceptanceCriteriaSection removes only the AC section', () => {
  const stripped = stripBacklogAcceptanceCriteriaSection(SPEC);
  assert.doesNotMatch(stripped, /## Acceptance Criteria/);
  assert.doesNotMatch(stripped, /Checkbox-formatted AC/);
  assert.match(stripped, /## Problem/);
  assert.match(stripped, /## Dispatch Notes/);
  assert.match(stripped, /Use the existing backlog queue\./);
});

test('stripBacklogAcceptanceCriteriaSection is a no-op without an AC section', () => {
  const markdown = '# Spec\n\n## Problem\n\nNo ACs here.';
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), markdown);
});

test('qualified Acceptance Criteria headings are extracted and stripped like the exact one', () => {
  for (const heading of [
    '## Integration & Independent Review Acceptance Criteria',
    '## Phased Deliverables & Acceptance criteria  ',
    '## Backend Acceptance Criteria',
    '## Phase A Acceptance Criteria',
    '## Cache Write Acceptance Criteria',
    '## Copy on Write Acceptance Criteria',
    '## WHERE Clause Acceptance Criteria',
    '## Add-on Acceptance Criteria',
  ]) {
    const markdown = SPEC.replace('## Acceptance Criteria', heading);
    assert.deepEqual(
      extractBacklogAcceptanceCriteria(markdown),
      extractBacklogAcceptanceCriteria(SPEC),
      heading,
    );
    assert.equal(
      stripBacklogAcceptanceCriteriaSection(markdown),
      stripBacklogAcceptanceCriteriaSection(SPEC),
      heading,
    );
  }
});

test('criteria split across qualified headings are all kept', () => {
  const markdown = [
    '## Backend Acceptance Criteria',
    '- [ ] API',
    '## Context',
    'Prose.',
    '## UI Acceptance Criteria',
    '- [ ] Button',
  ].join('\n');
  assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), ['API', 'Button']);
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '## Context\nProse.');
});

test('the first exact heading wins over qualified and repeated ones', () => {
  const markdown = [
    '## Draft Acceptance Criteria',
    '- Old',
    '## Acceptance Criteria',
    '- Current',
    '## Acceptance Criteria',
    '- Repeated',
  ].join('\n');
  assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), ['Current']);
  assert.equal(
    stripBacklogAcceptanceCriteriaSection(markdown),
    '## Draft Acceptance Criteria\n- Old\n## Acceptance Criteria\n- Repeated',
  );
});

test('an acceptance section without criteria is empty', () => {
  for (const heading of ['## Acceptance Criteria', '## Backend Acceptance Criteria']) {
    assert.deepEqual(
      extractBacklogAcceptanceCriteria(`${heading}\n\n- [ ]\n\n## Notes\n\n- x`),
      [],
    );
  }
});

test('prose and unrelated headings are not acceptance sections', () => {
  for (const line of [
    'The ## Backend Acceptance Criteria are below.',
    'See the Acceptance Criteria',
    '## Acceptance Criteria Rationale',
    '## Notes on the Acceptance Criteria',
    '## How to write Acceptance Criteria',
    '## Guidelines for Writing Acceptance Criteria',
    '## Tips on how to write Acceptance Criteria',
    '## Writing Acceptance Criteria',
    '## Notes on Writing Acceptance Criteria',
    '## Where to Find Acceptance Criteria',
    '## What counts as Acceptance Criteria',
    '## Non-Acceptance Criteria',
    '## Work without Acceptance Criteria',
    '### Backend Acceptance Criteria',
    '# Backend Acceptance Criteria',
  ]) {
    const markdown = `${line}\n\n- not a criterion`;
    assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), [], line);
    assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), markdown, line);
  }
});

test('operator notes count only when the spec has no acceptance section', () => {
  const notes = '## Backlog notes\n\n## Acceptance Criteria\n- From notes';
  const spec = '## API Acceptance Criteria\n- From spec\n\n';
  assert.deepEqual(extractBacklogAcceptanceCriteria(spec + notes), ['From spec']);
  assert.equal(stripBacklogAcceptanceCriteriaSection(spec + notes), notes);
  assert.deepEqual(extractBacklogAcceptanceCriteria(`# Spec\n\n${notes}`), ['From notes']);
  // A spec's own heading that merely starts with the same words is not the boundary.
  const own = '## Backlog source mapping\nText\n## Acceptance Criteria\n- Exact';
  assert.deepEqual(extractBacklogAcceptanceCriteria(spec + own), ['Exact']);
});

test('headings inside fenced code neither open nor close an acceptance section', () => {
  const sample = '# Spec\n\n````md\n```\n## Backend Acceptance Criteria\n- sample\n````';
  assert.deepEqual(extractBacklogAcceptanceCriteria(sample), []);
  // An info string never closes a fence.
  const nested = '```md\n```js\n## Backend Acceptance Criteria\n- sample\n```';
  assert.deepEqual(extractBacklogAcceptanceCriteria(nested), []);
  const markdown = '## Acceptance Criteria\n- One\n```sh\n# comment\n```\n- Two\n## Notes\nKept';
  assert.equal(extractBacklogAcceptanceCriteria(markdown).at(-1), 'Two');
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '## Notes\nKept');
});
