import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';

import {
  createVoiceEventReader,
  encodeVoiceTranscriptionContext,
  VOICE_EVENTS_MIME_TYPE,
  type VoiceTranscribeEvent,
} from '@farmslot/protocol/voice';

import { handleVoiceTranscribeHttpRequest, type VoiceSttHandlerDeps } from './stt.js';
import { getGatewayVoiceSttCapability } from './stt-config.js';

async function serve(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const CONTEXT = {
  language: 'en',
  keywords: ['macwork', 'runner-browser-1'],
  contextHint: 'Instructions for a coding agent.',
};

/** A gateway whose OpenAI-compatible service answers with `reply` and records its form. */
async function gatewayWith(
  t: TestContext,
  model: string,
  reply: RequestListener,
  deps: VoiceSttHandlerDeps = {},
) {
  const forms: FormData[] = [];
  const provider = await serve(t, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    forms.push(
      await new Response(Buffer.concat(chunks), {
        headers: { 'Content-Type': req.headers['content-type'] ?? '' },
      }).formData(),
    );
    reply(req, res);
  });
  const gateway = await serve(t, (req, res) =>
    handleVoiceTranscribeHttpRequest(req, res, {
      ...deps,
      env: {
        FARMSLOT_VOICE_STT_ENABLED: '1',
        FARMSLOT_VOICE_STT_URL: provider,
        FARMSLOT_VOICE_STT_MODEL: model,
      },
    }),
  );
  const send = (accept?: string) =>
    fetch(`${gateway}/api/voice/transcribe?context=${encodeVoiceTranscriptionContext(CONTEXT)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/webm', ...(accept ? { Accept: accept } : {}) },
      body: 'spoken words',
    });
  return { forms, send };
}

const answerJson: RequestListener = (_req, res) => {
  res.end(JSON.stringify({ text: 'Open mac work, runner browser one.' }));
};

async function eventsOf(response: Response): Promise<VoiceTranscribeEvent[]> {
  const events: VoiceTranscribeEvent[] = [];
  createVoiceEventReader((event) => events.push(event))(await response.text());
  return events;
}

test('the capability names the model, never its path, address or a secret', () => {
  const modelOf = (model?: string, more: NodeJS.ProcessEnv = {}) =>
    getGatewayVoiceSttCapability({
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:9',
      FARMSLOT_VOICE_STT_MODEL: model,
      ...more,
    }).model;
  assert.equal(modelOf('parakeet-tdt-0.6b-v3'), 'parakeet-tdt-0.6b-v3');
  assert.equal(modelOf('Systran/faster-whisper-large-v3'), 'Systran/faster-whisper-large-v3');
  assert.equal(modelOf(undefined), 'whisper-1', 'what a request then asks for');
  assert.equal(modelOf('/Users/someone/models/ggml-base.en.bin'), 'ggml-base.en');
  assert.equal(modelOf('private/ggml-base.en.bin'), 'ggml-base.en');
  assert.equal(modelOf('C:\\models\\whisper.gguf'), 'whisper');
  assert.equal(modelOf('https://user:pass@host.example/model'), undefined);
  assert.equal(modelOf('m-s3cret', { FARMSLOT_VOICE_STT_API_KEY: 's3cret' }), undefined);
  assert.equal(modelOf('two words'), undefined);
  assert.equal(modelOf('parakeet', { FARMSLOT_VOICE_STT_ENABLED: '0' }), undefined);
  assert.equal(
    modelOf(undefined, {
      FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
      FARMSLOT_VOICE_STT_COMMAND: '/opt/private/whisper {file}',
    }),
    undefined,
  );
});

test('a caller that asks for nothing gets one JSON document, with the names corrected', async (t) => {
  const { forms, send } = await gatewayWith(t, 'parakeet-tdt-0.6b-v3', answerJson);
  for (const accept of [
    undefined,
    'application/json, */*',
    'application/json, text/event-stream;q=0',
  ]) {
    const response = await send(accept);
    assert.equal(response.headers.get('content-type'), 'application/json');
    const result = (await response.json()) as Record<string, unknown>;
    assert.equal(result.text, 'Open macwork, runner-browser-1.');
    assert.equal(result.model, 'parakeet-tdt-0.6b-v3');
  }
  // Parakeet cannot be biased: it gets the audio alone, at its own speed.
  assert.deepEqual([...forms[0]!.keys()].sort(), ['file', 'language', 'model']);
});

test('Whisper models are biased with the fields they take', async (t) => {
  const whisper = await gatewayWith(t, 'whisper-1', answerJson);
  await whisper.send();
  assert.equal(
    whisper.forms[0]!.get('prompt'),
    'Instructions for a coding agent. macwork, runner-browser-1',
  );
  assert.equal(whisper.forms[0]!.get('hotwords'), null);
  const faster = await gatewayWith(t, 'Systran/faster-whisper-large-v3', answerJson);
  await faster.send();
  assert.equal(faster.forms[0]!.get('hotwords'), 'macwork, runner-browser-1');
  assert.equal(faster.forms[0]!.get('stream'), null, 'only for a caller that wants progress');
});

test('partial text of the engine reaches a caller that asked for events', async (t) => {
  const { forms, send } = await gatewayWith(t, 'gpt-4o-mini-transcribe', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"type":"transcript.text.delta","delta":"Open mac"}\n\ndata: {"type":');
    res.write('"transcript.text.delta","delta":" work"}\n\n');
    res.end('data: {"type":"transcript.text.done","text":"Open mac work."}\n\ndata: [DONE]\n\n');
  });
  const response = await send(VOICE_EVENTS_MIME_TYPE);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), VOICE_EVENTS_MIME_TYPE);
  const events = await eventsOf(response);
  assert.equal(forms[0]!.get('stream'), 'true');
  assert.equal(events[0]?.type, 'progress');
  assert.deepEqual(
    events.flatMap((event) => (event.type === 'partial' ? event.text : [])),
    ['Open mac', 'Open mac work', 'Open mac work.'],
  );
  const last = events.at(-1);
  assert.equal(last?.type === 'result' && last.result.text, 'Open macwork.');
});

test('server-sent events carry the same, and a failure after they began is an event', async (t) => {
  const { send } = await gatewayWith(t, 'whisper-1', (_req, res) => {
    res.statusCode = 500;
    res.end('no access for key s3cret');
  });
  const response = await send('text/event-stream');
  assert.equal(response.status, 200);
  assert.match(
    await response.text(),
    /^event: progress\ndata: .*\n\nevent: error\ndata: {"type":"error","status":502,"error":"VOICE_STT_UPSTREAM_ERROR","message":"Voice transcription provider returned HTTP 500\."}\n\n$/,
  );
  const plain = await send();
  assert.equal(plain.status, 502);
  assert.doesNotMatch(await plain.text(), /s3cret/);
});

test('a provider that stops or fails half way gives no transcript', async (t) => {
  const delta = 'data: {"type":"transcript.text.delta","delta":"Delete the branch"}\n\n';
  for (const end of [
    '',
    'data: [DONE]\n\n',
    'event: error\ndata: {"message":"encoder failed"}\n\ndata: [DONE]\n\n',
    'data: {"type":"error","message":"encoder failed"}\n\n',
  ]) {
    const { send } = await gatewayWith(t, 'gpt-4o-mini-transcribe', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(delta + end);
    });
    const last = (await eventsOf(await send(VOICE_EVENTS_MIME_TYPE))).at(-1);
    assert.equal(last?.type === 'error' && last.status, 502, end);
  }
});

test('segments of a faster-whisper server need no closing event', async (t) => {
  const { send } = await gatewayWith(t, 'Systran/faster-whisper-large-v3', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"text":"Delete the branch"}\n\ndata: {"text":" after the backup."}\n\n');
  });
  const last = (await eventsOf(await send(VOICE_EVENTS_MIME_TYPE))).at(-1);
  assert.equal(last?.type === 'result' && last.result.text, 'Delete the branch after the backup.');
});

test('neither a caller nor the log sees the command that failed', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  const url = await serve(t, (req, res) =>
    handleVoiceTranscribeHttpRequest(req, res, {
      env: {
        FARMSLOT_VOICE_STT_ENABLED: '1',
        FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
        FARMSLOT_VOICE_STT_COMMAND: 'whisper --token s3cret {file}',
      },
      execFileImpl: async (file, args) => {
        throw Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}`), {
          code: 2,
          stderr: `unknown option ${args.join(' ')}`,
        });
      },
    }),
  );
  const response = await fetch(`${url}/api/voice/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm' },
    body: 'x',
  });
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /s3cret|token/);
  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments),
    [['[voice-stt] whisper-cli could not transcribe the recording. (Error 2)']],
  );
});

test('a refusal before the audio is read keeps its status for a streaming caller', async (t) => {
  const url = await serve(t, (req, res) => handleVoiceTranscribeHttpRequest(req, res, { env: {} }));
  const response = await fetch(`${url}/api/voice/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', Accept: VOICE_EVENTS_MIME_TYPE },
    body: 'x',
  });
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { error: string }).error, 'VOICE_STT_DISABLED');
});

test('a whisper-cli template takes the prompt and language as plain arguments', async (t) => {
  let args: readonly string[] = [];
  const url = await serve(t, (req, res) =>
    handleVoiceTranscribeHttpRequest(req, res, {
      env: {
        FARMSLOT_VOICE_STT_ENABLED: '1',
        FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
        FARMSLOT_VOICE_STT_COMMAND: 'whisper -l {language} --prompt "{prompt}" {file}',
      },
      execFileImpl: async (_file, given) => {
        args = given;
        return { stdout: 'check mac work', stderr: '' };
      },
    }),
  );
  const context = encodeVoiceTranscriptionContext({ keywords: ['macwork', "$& '; rm"] });
  const response = await fetch(`${url}/api/voice/transcribe?context=${context}`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm' },
    body: 'x',
  });
  assert.equal(((await response.json()) as { text: string }).text, 'check macwork');
  assert.deepEqual(args.slice(0, 4), ['-l', 'auto', '--prompt', "macwork, $& '; rm"]);
});
