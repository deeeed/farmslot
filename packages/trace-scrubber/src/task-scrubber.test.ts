import assert from 'node:assert/strict';
import test from 'node:test';

import { taskScrubber } from './task-scrubber.js';

const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
const scrubber = taskScrubber({
  secretValues: ['known-secret-value'],
  usernames: ['alice'],
  machines: ['alice-laptop'],
});

test('text, JSON and JSONL lose tokens, known secrets and home paths', () => {
  const inputs = [
    ['text', `token ${TOKEN}\npath /Users/alice/dev\nkey known-secret-value\n`],
    ['json', `${JSON.stringify({ note: TOKEN, at: '/Users/alice/dev' }, null, 2)}\n`],
    ['jsonl', `${JSON.stringify({ note: TOKEN })}\n${JSON.stringify({ at: '/Users/alice' })}\n`],
  ] as const;
  for (const [kind, content] of inputs) {
    const { text, refused } = scrubber.text(content, kind);
    assert.equal(refused, undefined, kind);
    assert.doesNotMatch(text, /ghp_|\/Users\/alice|known-secret-value/, kind);
    if (kind !== 'text')
      for (const line of kind === 'jsonl' ? text.trim().split('\n') : [text]) JSON.parse(line);
  }
});

test('clean content keeps its bytes', () => {
  const pretty = `{\n  "a": [1, 2],\n  "b": "text"\n}\n`;
  assert.equal(scrubber.text(pretty, 'json').text, pretty);
  assert.equal(scrubber.text('<p>fine</p>\r\n', 'text').text, '<p>fine</p>\r\n');
});

test('a repeated key is refused: parsing would hide the first value', () => {
  assert.equal(scrubber.text('{"a":1,"a":2}', 'json').refused, 'duplicate-json-key');
  assert.equal(
    scrubber.text('{"a":1}\n{"b":{"c":1,"c":2}}', 'jsonl').refused,
    'duplicate-json-key',
  );
  assert.equal(scrubber.text('{"a":1,"a":2}', 'text').refused, undefined);
});

test('a name with a credential is refused and a private name is replaced', () => {
  assert.ok(scrubber.name(`${TOKEN}.txt`).refused);
  const { text, refused } = scrubber.name('alice-laptop.log');
  assert.equal(refused, undefined);
  assert.doesNotMatch(text, /alice/);
});

test('a private name joined by an underscore is replaced in names and text', () => {
  assert.equal(scrubber.name('alice_notes.md').text, 'REDACTED-username_notes.md');
  for (const text of ['see my_alice_notes.md', 'on alice-laptop_1', 'by _alice'])
    assert.doesNotMatch(scrubber.text(text, 'text').text, /alice/, text);
  assert.equal(scrubber.text('malice_x alicea_x', 'text').text, 'malice_x alicea_x');
  const two = taskScrubber({ secretValues: [], usernames: ['alice', 'bob'], machines: [] });
  assert.equal(two.text('{"alice_a":1,"bob_a":2}', 'json').refused, 'duplicate-json-key');
});
