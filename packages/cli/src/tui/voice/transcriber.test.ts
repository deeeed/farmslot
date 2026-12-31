import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeVoiceTranscriptionContext } from '@farmslot/protocol/voice';

import { encodeWav } from './pcm.js';
import { gatewayVoiceUpload, readVoiceEvents, type VoiceUploadProgress } from './transcriber.js';
import {
  sendEvents,
  sendRefusal,
  sendTranscript,
  speechServer,
  tone,
} from './voice.test-support.js';

const WAV = encodeWav(tone(100));
const never = new AbortController().signal;

async function* pieces(text: string, size: number): AsyncGenerator<Uint8Array> {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

test('readVoiceEvents joins lines and characters that arrive in pieces', async () => {
  const stream = [
    { type: 'progress', stage: 'transcribing', elapsedMs: 1_000 },
    { type: 'partial', text: 'café' },
    { type: 'result', result: { text: 'café ouvert', latencyMs: 1, provider: 'test' } },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
  for (const size of [1, 7, 10_000]) {
    const progress: VoiceUploadProgress[] = [];
    const result = await readVoiceEvents(pieces(stream, size), (event) => progress.push(event));
    assert.equal(result.text, 'café ouvert');
    assert.deepEqual(progress, [{ elapsedMs: 1_000 }, { text: 'café' }]);
  }
});

test('readVoiceEvents rejects with a streamed error, and when the stream just ends', async () => {
  const error = { type: 'error', status: 422, error: 'NO_SPEECH', message: 'No speech detected.' };
  await assert.rejects(
    readVoiceEvents(pieces(JSON.stringify(error), 9), () => undefined),
    /^Error: No speech detected\.$/u,
  );
  await assert.rejects(
    readVoiceEvents(pieces('', 1), () => undefined),
    /stopped before it finished/u,
  );
});

test('the upload carries the WAV, the credential and the context', async (t) => {
  const { gatewayUrl, requests } = await speechServer(t, (res) => sendTranscript(res, ' hello '));
  const upload = gatewayVoiceUpload(gatewayUrl, async () => ({ token: 'fsa_test' }));
  const context = { keywords: ['farmslot', 'mini'], contextHint: 'Naïve & co.' };
  assert.equal(await upload(WAV, context, () => undefined, never), 'hello');
  const [request] = requests;
  assert.deepEqual(request?.body, WAV);
  assert.equal(request?.headers['content-type'], 'audio/wav');
  assert.equal(request?.headers.authorization, 'Bearer fsa_test');
  assert.deepEqual(
    decodeVoiceTranscriptionContext(request?.url.searchParams.get('context')),
    context,
  );
});

test('refusals before and inside the stream keep the words of the gateway', async (t) => {
  let answer: Parameters<typeof speechServer>[1] = () => undefined;
  const { gatewayUrl } = await speechServer(t, (res, request) => answer(res, request));
  const upload = () => gatewayVoiceUpload(gatewayUrl, undefined)(WAV, {}, () => undefined, never);
  for (const [status, message] of [
    [503, 'Gateway voice dictation is disabled.'],
    [429, 'Gateway voice dictation is at concurrency limit (2). Retry shortly.'],
    [422, 'No speech detected.'],
  ] as const) {
    answer = (res) => sendRefusal(res, status, message);
    await assert.rejects(upload(), { message });
    answer = (res) => {
      sendEvents(res, { type: 'error', status, error: 'VOICE_TEST', message });
      res.end();
    };
    await assert.rejects(upload(), { message });
  }
  answer = (res) => void res.writeHead(401).end('{"error":"Authentication required"}');
  await assert.rejects(upload(), /HTTP 401.*farmslot login/u);
  answer = (res) => sendTranscript(res, '  ');
  await assert.rejects(upload(), /No speech was recognized/u);
  answer = (res) => void res.destroy();
  await assert.rejects(upload(), /Voice upload failed: /u);
});
