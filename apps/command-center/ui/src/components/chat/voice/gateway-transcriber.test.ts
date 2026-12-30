import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { VoiceTranscriptionProgress } from '@farmslot/protocol/voice';

import type { gatewayHttpUpload } from '../../../utils/gateway-upload.js';

import { gatewayTranscriber } from './gateway-transcriber.js';

const audio = new Blob(['spoken'], { type: 'audio/webm' });
const EVENTS = 'application/x-ndjson; charset=utf-8';
const line = (event: object) => `${JSON.stringify(event)}\n`;

test('sends the context and reports the upload and the words as they come', async () => {
  const seen: VoiceTranscriptionProgress[] = [];
  let sentTo = '';
  const upload: typeof gatewayHttpUpload = async (path, { headers, onSent, onText }) => {
    sentTo = path;
    assert.match(new Headers(headers).get('Accept') ?? '', /^application\/x-ndjson/);
    onSent?.(0.5);
    onSent?.(1);
    const partial = line({ type: 'partial', text: 'ship' });
    onText?.(partial.slice(0, 9), EVENTS);
    onText?.(partial.slice(9), EVENTS);
    onText?.(line({ type: 'result', result: { text: 'ship it', latencyMs: 1 } }), EVENTS);
    return { status: 200, contentType: EVENTS, body: '' };
  };
  const result = await gatewayTranscriber(upload)(audio, { keywords: ['biggy'] }, (progress) =>
    seen.push(progress),
  );
  assert.equal(result.text, 'ship it');
  assert.match(decodeURIComponent(sentTo), /^\/api\/voice\/transcribe\?context=.*biggy/);
  assert.deepEqual(seen, [
    { stage: 'uploading', fraction: 0.5 },
    { stage: 'transcribing' },
    { stage: 'transcribing', text: 'ship' },
  ]);
});

test('reads the one JSON answer of an older gateway', async () => {
  const older = gatewayTranscriber(async () => ({
    status: 200,
    contentType: 'application/json',
    body: '{"text":"hello"}',
  }));
  assert.equal((await older(audio, {})).text, 'hello');
});

test('says whether a retry can help', async () => {
  const cases: [string, boolean][] = [
    [line({ type: 'progress' }), true],
    [line({ type: 'error', status: 422, error: 'X', message: 'Not speech.' }), false],
    ['not json\n', false],
  ];
  for (const [text, retryable] of cases) {
    const transcribe = gatewayTranscriber(async (_path, { onText }) => {
      onText?.(text, EVENTS);
      return { status: 200, contentType: EVENTS, body: text };
    });
    await assert.rejects(transcribe(audio, {}), { retryable }, text);
  }
});
