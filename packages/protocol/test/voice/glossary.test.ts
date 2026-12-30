import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import {
  applyVoiceGlossary,
  compileVoiceGlossary,
  createVoiceEventReader,
  decodeVoiceTranscriptionContext,
  encodeVoiceTranscriptionContext,
  normalizeVoiceTranscriptionContext,
  VOICE_CONTEXT_MAX_KEYWORDS,
  voiceContextForSession,
  voiceContextPrompt,
  voiceRefusal,
  type VoiceTranscribeEvent,
} from '../../src/voice/index.js';

const SESSION = voiceContextForSession({
  repos: ['example/farmslot', 'example/MetaMask'],
  branch: 'feat/voice-ux-context-desktop-mic',
  name: 'farmslot-voice-ux-context-651',
  nodes: ['local', 'macwork', 'macpro'],
  slots: ['mm-2', 'runner-browser-1'],
  prNumbers: [3436],
});

test('names of the session are written as they are written', () => {
  const cases: Array<[heard: string, written: string]> = [
    ['Deploy it on mac work.', 'Deploy it on macwork.'],
    ['Is McWork up?', 'Is macwork up?'],
    ['ask mac pro, then stop', 'ask macpro, then stop'],
    ['Open farm slot voice UX context 651 now', 'Open farmslot-voice-ux-context-651 now'],
    ['rebase feat voice ux context desktop mic', 'rebase feat/voice-ux-context-desktop-mic'],
    ['restart mm two and Runner Browser One', 'restart mm-2 and runner-browser-1'],
    ['review PR 3436 in metamask', 'review PR #3436 in MetaMask'],
    ['push it to git hub from the work tree', 'push it to GitHub from the worktree'],
  ];
  for (const [heard, written] of cases) {
    assert.equal(applyVoiceGlossary(heard, SESSION), written);
    assert.equal(applyVoiceGlossary(written, SESSION), written, 'a second pass changes nothing');
  }
});

test('ordinary sentences stay as they were spoken', () => {
  const context = normalizeVoiceTranscriptionContext({
    keywords: ['macwork', 'fix/login', 'command-center', 'main', 'Voice', '651', 'login'],
  });
  for (const text of [
    'How do we make work fun? Please fix login in the command center.',
    'The main voice is loud, 651 times. I use a Mac. Work starts at nine, one of two.',
    'Log in again, then get away from the micro machine.',
    '',
    '¿Qué tal? 你好 — ok',
  ])
    assert.equal(applyVoiceGlossary(text, context), text);
});

test('a replacement of the context wins over a keyword and the built-in ones', () => {
  const context = { keywords: ['farmslot'], replacements: [{ heard: 'Farm Slot', written: 'FS' }] };
  assert.equal(applyVoiceGlossary('the farm slot, the farm-slot', context), 'the FS, the FS');
  assert.equal(applyVoiceGlossary('$& farm slot $1'), '$& Farmslot $1');
});

test('the glossary takes under a millisecond for two minutes of speech and a full context', () => {
  const keywords = Array.from(
    { length: VOICE_CONTEXT_MAX_KEYWORDS },
    (_, index) => `repo${index}-voice-context-${index}`,
  );
  const text = 'please open farm slot on mac work and check runner browser one again '.repeat(25);
  const glossary = compileVoiceGlossary({ keywords: [...keywords, ...(SESSION.keywords ?? [])] });
  let fastest = Infinity;
  // The best of many: a busy machine delays some of them.
  for (let run = 0; run < 200; run += 1) {
    const since = performance.now();
    glossary.apply(text);
    fastest = Math.min(fastest, performance.now() - since);
  }
  assert.ok(fastest < 1, `${fastest.toFixed(3)} ms`);
});

test('preparing and applying the glossary of an ordinary message takes under a millisecond', () => {
  const keywords = Array.from({ length: 20 }, (_, index) => `runner-browser-${index}`);
  const text = 'please open farm slot on mac work and check runner browser one again '.repeat(3);
  let fastest = Infinity;
  for (let run = 0; run < 200; run += 1) {
    const since = performance.now();
    applyVoiceGlossary(text, { keywords });
    fastest = Math.min(fastest, performance.now() - since);
  }
  assert.ok(fastest < 1, `${fastest.toFixed(3)} ms`);
});

test('a context survives the query, and a broken or oversized one is only dropped', () => {
  const encoded = encodeVoiceTranscriptionContext(SESSION);
  assert.deepEqual(decodeVoiceTranscriptionContext(decodeURIComponent(encoded)), SESSION);
  assert.equal(encodeVoiceTranscriptionContext({}), '');
  const large = encodeVoiceTranscriptionContext({
    language: 'en',
    keywords: Array.from({ length: 100 }, (_, index) => `${index}-${'é'.repeat(60)}`),
  });
  assert.ok(large.length <= 4_096);
  const kept = decodeVoiceTranscriptionContext(decodeURIComponent(large));
  assert.equal(kept.language, 'en');
  assert.ok(kept.keywords?.[0]?.startsWith('0-'));
  for (const broken of ['{', '[]', '"x"', 'null', '{"keywords":7,"replacements":[null,{}]}'])
    assert.deepEqual(decodeVoiceTranscriptionContext(broken), {});
  assert.deepEqual(
    normalizeVoiceTranscriptionContext({ language: 'en; rm', keywords: ['a\nb', 3, 'a b'] }),
    { keywords: ['a b'] },
  );
});

test('the prompt of a Whisper model starts with the hint and stays short', () => {
  const prompt = voiceContextPrompt(SESSION);
  assert.match(prompt, /^Instructions for a coding agent, repository farmslot,.*\. farmslot, /);
  const long = Array.from({ length: 100 }, (_, index) => `keyword-number-${index}`);
  assert.ok(voiceContextPrompt({ keywords: long }).length <= 600);
  assert.equal(voiceContextPrompt({}), '');
});

test('events are read from pieces, and a refusal says whether a retry can help', () => {
  const events: VoiceTranscribeEvent[] = [];
  const read = createVoiceEventReader((event) => events.push(event));
  read('{"type":"partial","te');
  read('xt":"run"}\n\n{"type":"partial","text":"run it"}\n');
  assert.deepEqual(events, [
    { type: 'partial', text: 'run' },
    { type: 'partial', text: 'run it' },
  ]);
  assert.deepEqual(voiceRefusal(502, '<html>'), {
    message: 'Gateway voice transcription failed (HTTP 502).',
    retryable: true,
  });
  assert.equal(voiceRefusal(503, 'null').retryable, true);
  assert.deepEqual(voiceRefusal(503, '{"error":"VOICE_STT_DISABLED","message":"Off."}'), {
    message: 'Off.',
    retryable: false,
  });
  assert.equal(voiceRefusal(413, '{}').retryable, false);
});
