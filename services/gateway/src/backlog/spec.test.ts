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

test('subheadings and authored AC labels do not become criteria', () => {
  const groups: [string, number][] = [
    ['### Library', 6],
    ['### End to end (required, on real app builds)', 7],
    ['### Finish', 1],
  ];
  let id = 0;
  const section = groups.flatMap(([heading, count]) => [
    heading,
    '',
    ...Array.from({ length: count }, () => `AC-${++id}: Criterion ${id} passes`),
    '',
  ]);
  const markdown = [
    '# Spec',
    '',
    '## Acceptance Criteria',
    '',
    ...section,
    '## Notes',
    'Kept',
  ].join('\n');
  assert.deepEqual(
    extractBacklogAcceptanceCriteria(markdown),
    Array.from({ length: 14 }, (_, i) => `Criterion ${i + 1} passes`),
  );
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '# Spec\n\n## Notes\nKept');
});

test('horizontal rules and fenced code are not criteria', () => {
  const markdown =
    '## Acceptance Criteria\n- One\n---\n***\n```sh\n- sample\n```\n- Two\n___\n## Notes\nKept';
  assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), ['One', 'Two']);
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '## Notes\nKept');
  for (const rule of ['- - -', '* * *', '_ _ _'])
    assert.deepEqual(extractBacklogAcceptanceCriteria(`## Acceptance Criteria\n${rule}`), [], rule);
  // Inline code at the start of a line does not open a fence.
  assert.deepEqual(
    extractBacklogAcceptanceCriteria('## Acceptance Criteria\n```yarn test``` passes\n- Two'),
    ['```yarn test``` passes', 'Two'],
  );
});

test('a fence opened on a list item closes before the next criterion and section', () => {
  for (const opener of ['- ```sh', '1. ```sh', '- [ ] ```sh']) {
    const markdown = `## Acceptance Criteria\n${opener}\n  yarn build\n  \`\`\`\n- [ ] AC-2: Built\n## Notes\nKept`;
    assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), ['Built'], opener);
    assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '## Notes\nKept', opener);
  }
});

test('a fence line indented past its block is code, not the closing line', () => {
  const markdown =
    '## Acceptance Criteria\n```md\n    ```\n- AC-1: Example\n```\n- AC-2: Built\n## Notes\nKept';
  assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), ['Built']);
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '## Notes\nKept');
});

test('an unclosed fence on a list item ends with that item', () => {
  const markdown =
    '## Acceptance Criteria\n- AC-1: Passes\n- ```sh\n  yarn build\n\n  # comment\n- AC-2: Built\n## Notes\nKept';
  assert.deepEqual(extractBacklogAcceptanceCriteria(markdown), ['Passes', 'Built']);
  assert.equal(stripBacklogAcceptanceCriteriaSection(markdown), '## Notes\nKept');
  const last = '## Acceptance Criteria\n- One\n- ```sh\n  yarn build\n## Notes\nKept';
  assert.deepEqual(extractBacklogAcceptanceCriteria(last), ['One']);
  assert.equal(stripBacklogAcceptanceCriteriaSection(last), '## Notes\nKept');
});

test('an authored label without text is not a criterion', () => {
  for (const line of ['AC-1:', '**AC-1:**', '1. AC-1:', '- [ ] AC-1:'])
    assert.deepEqual(extractBacklogAcceptanceCriteria(`## Acceptance Criteria\n${line}`), [], line);
});

test('only a leading AC label is stripped; prose and other markers are kept', () => {
  for (const [line, expected] of [
    ['AC-1: Text', 'Text'],
    ['AC1: Text', 'Text'],
    ['- **AC12:** Text', 'Text'],
    ['ac-1. Text', 'Text'],
    ['AC-1 - Text', 'Text'],
    ['AC-1) Text', 'Text'],
    ['**AC-1)** Text', 'Text'],
    ['AC-12 – Text', 'Text'],
    ['- [ ] AC-1: Text', 'Text'],
    ['* **AC-1:** Text', 'Text'],
    ['**AC-1**: Text', 'Text'],
    ['**AC-1** - Text', 'Text'],
    ['**AC-1.** Text', 'Text'],
    ['**AC-1: Title** text', '**Title** text'],
    ['1. AC-1: Text', '1. Text'],
    ['1. Text', '1. Text'],
    ['1. [ ] AC-1: Text', '1. Text'],
    ['1. [X](https://x.com) opens', '1. [X](https://x.com) opens'],
    ['- [x](https://x.com) opens', '[x](https://x.com) opens'],
    ['  AC-1: Text', 'Text'],
    ['  2. **AC-2:** Text', '2. Text'],
    ['AC-1 and AC-2 agree', 'AC-1 and AC-2 agree'],
    ['AC-1-specific state survives', 'AC-1-specific state survives'],
    ['AC-1.5 is not an id', 'AC-1.5 is not an id'],
    ['Covers AC-1: the first case', 'Covers AC-1: the first case'],
    ['**Bold** text', '**Bold** text'],
    ['#123 is fixed', '#123 is fixed'],
  ]) {
    assert.deepEqual(
      extractBacklogAcceptanceCriteria(`## Acceptance Criteria\n${line}`),
      [expected],
      line,
    );
  }
});
