import assert from 'node:assert/strict';
import test from 'node:test';

import { describeScopeTicketSelection, selectScopeTickets } from './scope-ticket.js';

const pattern = /(?<![A-Za-z0-9])(ABC-[1-9]\d*)(?![A-Za-z0-9])/gi;
const select = (
  body: string,
  title = 'chore: upgrade example-lib to 29.0.0',
  explicitKeys: string[] = [],
) =>
  selectScopeTickets({
    explicitKeys,
    fields: [
      { name: 'PR title', text: title },
      { name: 'PR body', text: body },
    ],
    pattern,
    normalize: (raw) => raw.toUpperCase(),
  });

test('a key the PR only marks as follow-up is never the scope ticket', () => {
  const selection = select('Upgrade example-lib.\n\nFollow-up: ABC-7 tracks the docs migration.');
  assert.deepEqual(selection.keys, []);
  assert.deepEqual(selection.skipped, [
    { key: 'ABC-7', reason: 'the PR body marks it as follow-up or related work' },
  ]);
  assert.equal(
    describeScopeTicketSelection(selection),
    'no scope ticket; skipped ABC-7 (the PR body marks it as follow-up or related work)',
  );
});

test('related, tracks and heading markers skip a key wherever the PR names it', () => {
  for (const body of [
    'ABC-7 tracks the docs migration.',
    'Upgrade example-lib (related: ABC-7).',
    'Relates to ABC-7.',
    'See also [ABC-7](https://jira.example.test/browse/ABC-7).',
    'Upgrade example-lib.\n\n## Related tickets\n\n- ABC-7',
    'Tracked in ABC-7.',
  ]) {
    const selection = select(body, `chore: upgrade example-lib ABC-7`);
    assert.deepEqual(selection.keys, [], body);
    assert.equal(selection.skipped[0]?.key, 'ABC-7', body);
  }
});

test('closes or fixes outranks Refs, which outrank plain mentions, and the reason is recorded', () => {
  const selection = select(
    'See ABC-9 for history.\nRefs: ABC-3\nFollow-up: ABC-2 tracks cleanup.\nCloses ABC-1',
    'fix: guard empty order list',
  );
  assert.deepEqual(selection.keys, ['ABC-1', 'ABC-3', 'ABC-9']);
  assert.deepEqual(selection.chosen, [
    { key: 'ABC-1', source: 'closes', reason: 'the PR body closes or fixes it' },
    { key: 'ABC-3', source: 'refs', reason: 'the PR body lists it as Refs' },
    { key: 'ABC-9', source: 'mention', reason: 'the PR body mentions it' },
  ]);
  assert.deepEqual(
    selection.skipped.map(({ key }) => key),
    ['ABC-2'],
  );
});

test('closing keywords read through markdown links and tracker URLs', () => {
  assert.equal(
    select('Fixes [ABC-4](https://jira.example.test/browse/ABC-4)').chosen[0]?.source,
    'closes',
  );
  assert.equal(
    select('Resolves https://jira.example.test/browse/ABC-4').chosen[0]?.source,
    'closes',
  );
});

test('a closes mention wins over a follow-up mark of the same key; dispatch refs are never skipped', () => {
  assert.deepEqual(select('Fixes ABC-1.\nFollow-up: ABC-1 tracks docs.').keys, ['ABC-1']);
  const dispatched = select('Follow-up: ABC-7 tracks docs.', 'chore: upgrade', ['abc-7']);
  assert.deepEqual(dispatched.chosen, [
    { key: 'ABC-7', source: 'dispatch', reason: 'the dispatch names it' },
  ]);
  assert.deepEqual(dispatched.skipped, []);
});

test('dispatch refs outrank a ticket the PR body closes', () => {
  const selection = select('Closes https://jira.example.test/browse/ABC-2', 'fix: x', ['ABC-1']);
  assert.deepEqual(selection.keys, ['ABC-1', 'ABC-2']);
  assert.equal(selection.chosen[0]?.source, 'dispatch');
});

test('a closing verb about other or future work is not a closing directive', () => {
  for (const body of [
    'Follow-up: a separate PR will fix ABC-7.',
    'A later PR will fix ABC-7.',
    'Another PR should resolve https://jira.example.test/browse/ABC-7.',
    'We still need to resolve ABC-7 separately.',
    'We still need to resolve https://jira.example.test/browse/ABC-7 separately.',
    'We still need to resolve [ABC-7](https://jira.example.test/browse/ABC-7) separately.',
  ]) {
    const selection = select(body);
    assert.deepEqual(selection.keys, [], body);
    assert.equal(selection.skipped[0]?.key, 'ABC-7', body);
  }
  for (const body of [
    'Upgrade example-lib.\nFixes ABC-7',
    'This PR will fix https://jira.example.test/browse/ABC-7',
    'This should fix ABC-7.',
    'This PR aims to fix https://jira.example.test/browse/ABC-7',
    'This PR builds on another PR and fixes ABC-7.',
    'Along with other changes, this fixes ABC-7.',
  ])
    assert.equal(select(body).chosen[0]?.source, 'closes', body);
});

test('the verb "tracks" in prose does not skip a key it does not lead into', () => {
  assert.deepEqual(select('This change tracks user clicks for ABC-5.').keys, ['ABC-5']);
  assert.deepEqual(select('Tracks: ABC-5').keys, []);
  assert.deepEqual(
    select('Tracks: [docs migration](https://jira.example.test/browse/ABC-7)').keys,
    [],
  );
});
