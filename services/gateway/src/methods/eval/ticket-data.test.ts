import assert from 'node:assert/strict';
import test from 'node:test';

import { assertBlindProblem, blindMarkerIn } from '../../evals/blind-inputs.js';

import { buildBlindTicketData, evalReplaySummary } from './ticket-data.js';

test('blind ticket keeps the authored acceptance section in order', () => {
  const problem = [
    'Correct the position ratio.',
    '',
    'Expected behavior: Position ratios use fractions.',
    '',
    'Acceptance criteria:',
    '- AC-1: The position ratio uses the documented fraction.',
    '- AC-2: The account-state ratio retains its current unit.',
    '- AC-3: Tests pin both position and account-state units.',
  ].join('\n');
  const ticket = buildBlindTicketData(problem);
  assert.equal(ticket.title, 'Correct the position ratio.');
  assert.equal(ticket.description, problem);
  assert.deepEqual(ticket.acceptanceCriteria, [
    'The position ratio uses the documented fraction.',
    'The account-state ratio retains its current unit.',
    'Tests pin both position and account-state units.',
  ]);
});

test('blind ticket recovers labeled criteria without a section', () => {
  assert.deepEqual(
    buildBlindTicketData('Correct the ratio.\n\nAC1: Use fractions.\n\nAC2: Retain account units.')
      .acceptanceCriteria,
    ['Use fractions.', 'Retain account units.'],
  );
});

test('a problem that lists no criteria is its own criterion, never a generic sentence', () => {
  const criteria = (problem: string) => buildBlindTicketData(problem).acceptanceCriteria;
  assert.deepEqual(criteria('Correct the ratio.'), ['Correct the ratio.']);
  assert.deepEqual(
    criteria(
      '# Task: Fix `Button` rendering\n\nThe label is clipped\nat 320px.\n\n## Notes\nOther.',
    ),
    ['Task: Fix `Button` rendering\nThe label is clipped\nat 320px.'],
  );
  assert.deepEqual(criteria('## Description\r\nThe list flickers.\r\n\r\nMore detail.'), [
    'Description\nThe list flickers.',
  ]);
  assert.deepEqual(criteria('# Keep rows in volume order'), ['Keep rows in volume order']);
});

const ISOLATION =
  'This run is an isolated blind eval task. Work only in the assigned checkout\nat its prepared base.';

test('a brief that opens with isolation rules keeps every labeled criterion', () => {
  const problem = [
    ISOLATION,
    '',
    'The token table is cramped in narrow layouts.',
    '',
    'AC-1. Below 42rem of table width, show Token, Price and Balance. Stack the 24h change below the price in each row.',
    'AC-2. At 42rem and above, show Token, Price, 24h change and Balance separately.',
    'AC-3. Resize across the boundary and vary the side navigation width.',
  ].join('\n');
  const ticket = buildBlindTicketData(problem);
  assert.deepEqual(ticket.acceptanceCriteria, [
    'Below 42rem of table width, show Token, Price and Balance. Stack the 24h change below the price in each row.',
    'At 42rem and above, show Token, Price, 24h change and Balance separately.',
    'Resize across the boundary and vary the side navigation width.',
  ]);
  assert.equal(ticket.description, problem);
});

test('a problem without criteria is named by its task, not its isolation rules', () => {
  const criteria = (problem: string) => buildBlindTicketData(problem).acceptanceCriteria;
  const task = 'The token table is cramped.\n\nMore detail.';
  assert.deepEqual(criteria(`${ISOLATION}\n\n${task}`), ['The token table is cramped.']);
  assert.deepEqual(criteria(`${ISOLATION}\n\n${task}`.replaceAll('\n', '\r\n')), [
    'The token table is cramped.',
  ]);
  assert.deepEqual(criteria(`# Fix the table\n\n${ISOLATION}\n\n${task}`), [
    'Fix the table\nThe token table is cramped.',
  ]);
  assert.deepEqual(criteria(`${ISOLATION}\n## Problem\n${task}`), [
    'Problem\nThe token table is cramped.',
  ]);
  // Nothing else to name the case by: a criterion is never empty.
  assert.deepEqual(criteria(ISOLATION), [ISOLATION]);
  assert.deepEqual(criteria(`${ISOLATION}\n\n##\n`), [ISOLATION]);
});

test('frozen proof criteria take precedence and are copied', () => {
  const criteria = ['Observe the supplied implementation.', 'Retain its proof.'];
  const ticket = buildBlindTicketData('Acceptance criteria:\n- A different criterion.', criteria);
  assert.deepEqual(ticket.acceptanceCriteria, criteria);
  ticket.acceptanceCriteria.push('Local mutation');
  assert.equal(criteria.length, 2);
  assert.deepEqual(buildBlindTicketData('AC1: Do not infer this.', []).acceptanceCriteria, []);
});

test('blind ticket retains an authored British expected-outcome section', () => {
  const ticket = buildBlindTicketData(
    'Fix the dialog.\n\n## Expected behaviour\nThe dialog remains dismissible.\n\n## Actual behaviour\nThe dialog blocks the form.',
  );
  assert.deepEqual(ticket.acceptanceCriteria, ['The dialog remains dismissible.']);
});

test('dev and bug-fix trials share the clean problem title', () => {
  const problem = '# Task: Keep `PerpsMarket` rows in `volume` order\n\nDetails with `code`.';
  for (const flowType of ['dev', 'fix-bug'] as const) {
    assert.equal(
      evalReplaySummary(flowType, 'abcdef0123456789', { experimentId: 'exp-1' }, problem),
      'Keep PerpsMarket rows in volume order',
    );
  }
});

test('the worker-visible title never forms a blind marker the problem did not contain', () => {
  const problem = '# Task: Fix `Button` rendering\n\nThe label is clipped.';
  const markers = ['Fix Button rendering'];
  assert.equal(assertBlindProblem(problem, markers), problem);
  assert.equal(blindMarkerIn(buildBlindTicketData(problem).title, markers), undefined);
});

test('an untitled eval replay summary names the carrier flow instead of defaulting to Dev', () => {
  const experiment = { experimentId: 'exp-1' };
  const summary = (flowType: Parameters<typeof evalReplaySummary>[0]) =>
    evalReplaySummary(flowType, 'abcdef0123456789', experiment, '# Task:\n\nDetails.');
  assert.equal(summary('fix-bug'), 'Bugfix eval replay abcdef01 for exp-1');
  assert.equal(summary('qa'), 'QA eval replay abcdef01 for exp-1');
  assert.equal(summary('review-pr'), 'Review eval replay abcdef01 for exp-1');
  assert.equal(summary('dev'), 'Dev eval replay abcdef01 for exp-1');
  assert.equal(summary('pr-complete'), 'PR Complete eval replay abcdef01 for exp-1');
  assert.equal(summary('update-branch'), 'Update Branch eval replay abcdef01 for exp-1');
});
