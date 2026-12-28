import assert from 'node:assert/strict';
import test from 'node:test';

import {
  composeComposerMessage,
  composerReplyTarget,
  isLargePaste,
  normalizePastedText,
  pasteChipLabel,
  REPLY_QUOTE_MAX_CHARS,
  REPLY_QUOTE_MAX_LINES,
  splitPastedDraft,
} from '../src/native-session-models/composer-extras.js';

const lines = (count: number, word = 'line') =>
  Array.from({ length: count }, (_, index) => `${word} ${index + 1}`).join('\n');

test('a paste collapses at 6 lines or 400 characters', () => {
  assert.equal(isLargePaste(lines(5)), false);
  assert.equal(isLargePaste(`${lines(5)}\n`), false, 'a trailing newline is not a line');
  assert.equal(isLargePaste(lines(6)), true);
  assert.equal(isLargePaste('x'.repeat(399)), false);
  assert.equal(isLargePaste('x'.repeat(400)), true);
  assert.equal(isLargePaste('\n'.repeat(600)), false, 'blank text has nothing to send');
});

test('chip labels count lines, or size for text on few lines', () => {
  assert.equal(pasteChipLabel(lines(42)), 'Pasted text · 42 lines');
  assert.equal(pasteChipLabel('x'.repeat(1229)), 'Pasted text · 1.2 KB');
  assert.equal(normalizePastedText('a\r\nb\rc'), 'a\nb\nc');
});

test('a message is its reply quote, pastes in order, then typed text', () => {
  const reply = composerReplyTarget('assistant', 'claude', 'First\n\nSecond');
  const pastes = [
    { id: 'a', text: '\n  indented\nA\n' },
    { id: 'b', text: 'B' },
  ];
  assert.equal(
    composeComposerMessage({ text: ' fix it ', pastes, reply }),
    '> Replying to your earlier message:\n> First\n>\n> Second\n\n  indented\nA\n\nB\n\nfix it',
  );
  assert.equal(composeComposerMessage({ text: '', pastes: [pastes[1]!] }), 'B');
  assert.equal(composeComposerMessage({ text: '  ' }), '');
});

test('a slash command stays first', () => {
  assert.equal(
    composeComposerMessage({ text: '/review this', pastes: [{ id: 'a', text: 'A' }] }),
    '/review this\n\nA',
  );
});

test('reply quotes stay bounded and never split a character', () => {
  const long = composerReplyTarget('user', 'You', lines(500));
  assert.equal(long.quote, `${lines(REPLY_QUOTE_MAX_LINES)}\n…`);
  const wide = composerReplyTarget('user', 'You', `a${'😀'.repeat(5000)}`);
  assert.ok(wide.quote.length <= REPLY_QUOTE_MAX_CHARS + 1);
  assert.doesNotMatch(wide.quote, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  assert.ok(wide.preview.length <= 141);
  assert.equal(composerReplyTarget('user', 'You', 'a\n b').preview, 'a b');
});

test('a reply to a reply quotes only what it added; cards are not quoted as JSON', () => {
  const first = composerReplyTarget('assistant', 'claude', 'Original');
  const sent = composeComposerMessage({ text: 'My answer', reply: first });
  assert.equal(composerReplyTarget('user', 'You', sent).quote, 'My answer');
  const card = '```farmslot-card\n{"kind":"choice"}\n```';
  assert.equal(composerReplyTarget('assistant', 'claude', `Pick:\n\n${card}`).quote, 'Pick:');
  assert.equal(composerReplyTarget('assistant', 'claude', card).quote, '[interactive card]');
});

test('a reply to a relay or a wake names who wrote it', () => {
  const header = (text: string) =>
    composeComposerMessage({ text: 'ok', reply: composerReplyTarget('user', 'You', text) }).split(
      '\n',
    )[0];
  assert.equal(header('mine'), '> Replying to my earlier message:');
  assert.equal(header('[from: worker-w2] done'), "> Replying to worker-w2's message:");
  assert.equal(header('[from: qa [ios] | waiting]\n\nReady?'), "> Replying to qa [ios]'s message:");
  assert.equal(header('[watch:pr] merged'), '> Replying to the watch message:');
  assert.equal(header('see [from: worker-w2]'), '> Replying to my earlier message:');
  assert.ok(header(`[from: ${'n'.repeat(500)}] hi`)!.length < 120);
  for (const text of ['[from: worker-w2] done', '[watch:pr] merged']) {
    const reply = composerReplyTarget('user', 'You', text);
    assert.equal(reply.quote, text);
    const sent = composeComposerMessage({ text: 'My answer', reply });
    assert.equal(composerReplyTarget('user', 'You', sent).quote, 'My answer');
  }
});

test('splitPastedDraft takes a large insertion out of the draft', () => {
  const paste = lines(6);
  assert.deepEqual(splitPastedDraft('', paste), { paste, draft: '' });
  assert.deepEqual(splitPastedDraft('ab', `a${paste}b`), { paste, draft: 'ab' });
  assert.equal(splitPastedDraft('ab', 'a short pasteb'), undefined);
  assert.equal(splitPastedDraft(paste, `${paste}x`), undefined, 'typing in a long draft');
  assert.equal(splitPastedDraft(`${paste}x`, paste), undefined, 'deleting');
  assert.deepEqual(
    splitPastedDraft('keep REPLACED end', `keep ${paste} end`, { start: 5, end: 13 }),
    { paste, draft: 'keep  end' },
  );
});

test('the caret settles a paste that repeats the text around it', () => {
  const paste = lines(6, '- item');
  const next = `${paste}- item`;
  assert.deepEqual(splitPastedDraft('- item', next, { start: 0, end: 0 }), {
    paste,
    draft: '- item',
  });
  assert.equal(splitPastedDraft('- item', next, { start: 6, end: 6 })?.draft, '- item');
});
