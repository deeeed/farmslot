import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer, IncomingMessage, type Server, ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { type AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { authorizeHttpRequest, createGatewayAuthRuntime } from '../security/auth.js';

import { handleVoiceTranscribeHttpRequest, type VoiceSttHandlerDeps } from './stt.js';
import { parseVoiceSttCommandTemplate } from './stt-command.js';
import {
  getGatewayVoiceSttCapability,
  normalizeAudioContentType,
  resolveGatewayVoiceSttConfig,
  VOICE_STT_ACCEPTED_MIME_TYPES,
  VOICE_STT_MAX_BYTES,
  VOICE_STT_MAX_DURATION_SEC,
  VOICE_STT_MIN_BYTES,
  VOICE_STT_MIN_DURATION_SEC,
} from './stt-config.js';

type OpenCallback = (error: NodeJS.ErrnoException | null, fd: number) => void;

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: (err as Error).message }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test('voice STT is disabled by default and clamps configured limits without leaking secrets', () => {
  const defaultCap = getGatewayVoiceSttCapability({});
  assert.equal(defaultCap.enabled, false);
  assert.equal(defaultCap.maxDurationSec, 120);
  assert.equal(defaultCap.maxBytes, 2 * 1024 * 1024);
  assert.deepEqual(defaultCap.acceptedMimeTypes, [...VOICE_STT_ACCEPTED_MIME_TYPES]);
  assert.equal(defaultCap.provider, undefined);

  const clampedLow = getGatewayVoiceSttCapability({
    FARMSLOT_VOICE_STT_ENABLED: 'true',
    FARMSLOT_VOICE_STT_PROVIDER: 'echobridge',
    FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:8124/secret-path',
    FARMSLOT_VOICE_STT_API_KEY: 'super-secret-token',
    FARMSLOT_VOICE_STT_MODEL: 'whisper-large',
    FARMSLOT_VOICE_STT_MAX_DURATION_SEC: '1',
    FARMSLOT_VOICE_STT_MAX_BYTES: '100',
  });
  assert.equal(clampedLow.enabled, true);
  assert.equal(clampedLow.provider, 'echobridge');
  assert.equal(clampedLow.maxDurationSec, VOICE_STT_MIN_DURATION_SEC);
  assert.equal(clampedLow.maxBytes, VOICE_STT_MIN_BYTES);
  const serialized = JSON.stringify(clampedLow);
  assert.equal(serialized.includes('super-secret-token'), false);
  assert.equal(serialized.includes('secret-path'), false);
  assert.equal(clampedLow.model, 'whisper-large');

  const clampedHigh = resolveGatewayVoiceSttConfig({
    FARMSLOT_VOICE_STT_ENABLED: '1',
    FARMSLOT_VOICE_STT_MAX_DURATION_SEC: '9999',
    FARMSLOT_VOICE_STT_MAX_BYTES: '999999999',
  });
  assert.equal(clampedHigh.maxDurationSec, VOICE_STT_MAX_DURATION_SEC);
  assert.equal(clampedHigh.maxBytes, VOICE_STT_MAX_BYTES);

  // Enabled flag without required provider URL/command must NOT advertise enabled: true
  const unconfiguredHttp = getGatewayVoiceSttCapability({
    FARMSLOT_VOICE_STT_ENABLED: '1',
    FARMSLOT_VOICE_STT_PROVIDER: 'openai-compatible',
  });
  assert.equal(unconfiguredHttp.enabled, false);
  assert.equal(unconfiguredHttp.provider, undefined);

  const unconfiguredCli = getGatewayVoiceSttCapability({
    FARMSLOT_VOICE_STT_ENABLED: '1',
    FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
  });
  assert.equal(unconfiguredCli.enabled, false);
  assert.equal(unconfiguredCli.provider, undefined);
});

test('normalizeAudioContentType strips codecs parameter and enforces allowlist', () => {
  assert.equal(normalizeAudioContentType('audio/webm;codecs=opus'), 'audio/webm');
  assert.equal(normalizeAudioContentType('AUDIO/MP4; codecs="mp4a.40.2"'), 'audio/mp4');
  assert.equal(normalizeAudioContentType('audio/ogg; codecs=opus'), 'audio/ogg');
  assert.equal(normalizeAudioContentType('audio/x-wav'), 'audio/x-wav');
  assert.equal(normalizeAudioContentType('application/json'), null);
  assert.equal(normalizeAudioContentType('video/mp4'), null);
  assert.equal(normalizeAudioContentType(undefined), null);
});

test('parseVoiceSttCommandTemplate tokenizes quotes and substitutes {file} and {model} without shell', () => {
  const parsed = parseVoiceSttCommandTemplate(
    `/usr/local/bin/whisper-cli --model "{model}" --file '{file}' --no-timestamps`,
    { filePath: '/tmp/audio; rm -rf /.m4a', model: 'ggml-base.en.bin' },
  );
  assert.equal(parsed.executable, '/usr/local/bin/whisper-cli');
  assert.deepEqual(parsed.args, [
    '--model',
    'ggml-base.en.bin',
    '--file',
    '/tmp/audio; rm -rf /.m4a',
    '--no-timestamps',
  ]);

  const appended = parseVoiceSttCommandTemplate('whisper-cli --output-json', {
    filePath: '/tmp/sample.webm',
  });
  assert.equal(appended.executable, 'whisper-cli');
  assert.deepEqual(appended.args, ['--output-json', '/tmp/sample.webm']);
});

test('POST /api/voice/transcribe returns 503 VOICE_STT_DISABLED when disabled', async () => {
  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, { env: {} }),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm;codecs=opus' },
        body: Buffer.from('fake-audio'),
      });
      assert.equal(response.status, 503);
      const body = (await response.json()) as { error: string; message: string };
      assert.equal(body.error, 'VOICE_STT_DISABLED');
    },
  );
});

test('POST /api/voice/transcribe rejects unsupported Content-Type (415) and empty body (400)', async () => {
  const deps: VoiceSttHandlerDeps = {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:9999',
    },
  };
  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, deps),
    async (baseUrl) => {
      const badMime = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'hello',
      });
      assert.equal(badMime.status, 415);
      const badMimeBody = (await badMime.json()) as { error: string };
      assert.equal(badMimeBody.error, 'UNSUPPORTED_MEDIA_TYPE');

      const empty = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm' },
        body: Buffer.alloc(0),
      });
      assert.equal(empty.status, 400);
      const emptyBody = (await empty.json()) as { error: string };
      assert.equal(emptyBody.error, 'EMPTY_AUDIO');
    },
  );
});

test('POST /api/voice/transcribe enforces streaming maxBytes cap with 413', async () => {
  const maxBytes = VOICE_STT_MIN_BYTES; // 64 KiB
  const deps: VoiceSttHandlerDeps = {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:9999',
      FARMSLOT_VOICE_STT_MAX_BYTES: String(maxBytes),
    },
  };
  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, deps),
    async (baseUrl) => {
      // Fast-reject via Content-Length
      const oversized = Buffer.alloc(maxBytes + 1024, 0x41);
      const res1 = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/mp4' },
        body: oversized,
      });
      assert.equal(res1.status, 413);
      const body1 = (await res1.json()) as { error: string; maxBytes: number };
      assert.equal(body1.error, 'PAYLOAD_TOO_LARGE');
      assert.equal(body1.maxBytes, maxBytes);

      // Streaming cap without Content-Length (Transfer-Encoding: chunked)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40 * 1024));
          controller.enqueue(new Uint8Array(40 * 1024));
          controller.close();
        },
      });
      const res2 = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm;codecs=opus' },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      assert.equal(res2.status, 413);
      const body2 = (await res2.json()) as { error: string };
      assert.equal(body2.error, 'PAYLOAD_TOO_LARGE');
    },
  );
});

test('an upload rejected before its temp file opens is cleaned up only after that open', async (t) => {
  // The disk opens the file only once the oversized body was refused.
  let refused!: () => void;
  const refusal = new Promise<void>((resolve) => (refused = resolve));
  const destroy = fs.WriteStream.prototype.destroy;
  t.mock.method(
    fs.WriteStream.prototype,
    'destroy',
    function (this: fs.WriteStream, error?: Error) {
      refused();
      return destroy.call(this, error);
    },
  );
  const open = fs.open.bind(fs);
  const events: string[] = [];
  let staged = '';
  t.mock.method(fs, 'open', (file: string, flags: string, mode: number, done: OpenCallback) => {
    staged = file;
    void refusal.then(() =>
      open(file, flags, mode, (error, fd) => {
        events.push(error ? `open failed: ${error.code}` : 'opened');
        done(error, fd);
      }),
    );
  });
  const remove = fsPromises.rm;
  t.mock.method(fsPromises, 'rm', (...args: Parameters<typeof remove>) => {
    events.push('removed');
    return remove(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  // One chunk, not a socket: a body split at the stream's buffer size waits for the held open.
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.headers['content-type'] = 'audio/webm';
  req.push(Buffer.alloc(VOICE_STT_MIN_BYTES + 1));
  const res = new ServerResponse(req);
  await handleVoiceTranscribeHttpRequest(req, res, {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:9999',
      FARMSLOT_VOICE_STT_MAX_BYTES: String(VOICE_STT_MIN_BYTES),
    },
  });
  assert.equal(res.statusCode, 413);
  assert.deepEqual(events, ['opened', 'removed']);
  assert.equal(existsSync(path.dirname(staged)), false, 'temp directory must be cleaned up');
});

test('a write error reported while the temp file closes fails the upload', async (t) => {
  const close = fs.close.bind(fs);
  t.mock.method(fs, 'close', (fd: number, done: (error: Error | null) => void) =>
    close(fd, () => done(new Error('EIO: delayed write failed'))),
  );
  await withServer(
    (req, res) =>
      handleVoiceTranscribeHttpRequest(req, res, {
        env: {
          FARMSLOT_VOICE_STT_ENABLED: '1',
          FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
          FARMSLOT_VOICE_STT_COMMAND: 'whisper-cli {file}',
        },
        execFileImpl: async () => ({ stdout: 'transcribed a damaged file', stderr: '' }),
      }),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm' },
        body: Buffer.from('clip'),
      });
      assert.equal(response.status, 500);
      assert.equal(((await response.json()) as { error: string }).error, 'TEMP_WRITE_ERROR');
    },
  );
});

test('openai-compatible provider forwards audio, auth, model, language and returns VoiceTranscribeResult', async () => {
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedModel = '';
  let capturedLanguage = '';
  let capturedFilename = '';
  let capturedSize = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = init?.headers as Record<string, string>;
    capturedAuth = headers?.Authorization ?? '';
    const form = init?.body as FormData;
    capturedModel = String(form.get('model') ?? '');
    capturedLanguage = String(form.get('language') ?? '');
    const file = form.get('file') as File;
    capturedFilename = file.name;
    capturedSize = file.size;
    return new Response(
      JSON.stringify({ text: '  deploy staging now  ', language: 'en', duration: 3.45 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  let clock = 1000;
  const deps: VoiceSttHandlerDeps = {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_PROVIDER: 'openai-compatible',
      FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:8000',
      FARMSLOT_VOICE_STT_API_KEY: 'sk-test-123',
      FARMSLOT_VOICE_STT_MODEL: 'whisper-large-v3',
    },
    fetchImpl,
    now: () => {
      clock += 42;
      return clock;
    },
  };

  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, deps),
    async (baseUrl) => {
      const audio = Buffer.from('compressed-opus-bytes');
      const response = await fetch(`${baseUrl}/api/voice/transcribe?language=en`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm;codecs=opus' },
        body: audio,
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.text, 'deploy staging now');
      assert.equal(body.language, 'en');
      assert.equal(body.durationMs, 3450);
      assert.equal(body.latencyMs, 42);
      assert.equal(body.provider, 'openai-compatible');
      assert.equal(capturedUrl, 'http://127.0.0.1:8000/v1/audio/transcriptions');
      assert.equal(capturedAuth, 'Bearer sk-test-123');
      assert.equal(capturedModel, 'whisper-large-v3');
      assert.equal(capturedLanguage, 'en');
      assert.equal(capturedFilename, 'audio.webm');
      assert.equal(capturedSize, audio.byteLength);
    },
  );
});

test('echobridge provider resolves default /api/transcribe path and parses transcript payload', async () => {
  let capturedUrl = '';
  const fetchImpl: typeof fetch = async (input) => {
    capturedUrl = String(input);
    return new Response(
      JSON.stringify({ transcript: 'check the build status', duration_ms: 2100, language: 'en' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const deps: VoiceSttHandlerDeps = {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_PROVIDER: 'echobridge',
      FARMSLOT_VOICE_STT_URL: 'http://127.0.0.1:8124',
    },
    fetchImpl,
  };

  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, deps),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/m4a' },
        body: Buffer.from('aac-bytes'),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.text, 'check the build status');
      assert.equal(body.durationMs, 2100);
      assert.equal(body.provider, 'echobridge');
      assert.equal(capturedUrl, 'http://127.0.0.1:8124/api/transcribe');
    },
  );
});

test('whisper-cli provider uses execFile with temp audio file and cleans up in finally', async () => {
  let observedFile = '';
  let observedArgs: readonly string[] = [];
  let existedDuringExec = false;

  const deps: VoiceSttHandlerDeps = {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
      FARMSLOT_VOICE_STT_COMMAND: '/usr/local/bin/whisper-cli -m {model} -f {file}',
      FARMSLOT_VOICE_STT_MODEL: '/models/ggml-base.bin',
    },
    execFileImpl: async (_file, args) => {
      observedArgs = args;
      observedFile = args[3] ?? '';
      existedDuringExec = existsSync(observedFile);
      return { stdout: 'hello from whisper cli\n', stderr: '' };
    },
  };

  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, deps),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/ogg;codecs=opus' },
        body: Buffer.from('ogg-audio-bytes'),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.text, 'hello from whisper cli');
      assert.equal(body.provider, 'whisper-cli');
      assert.equal(observedArgs[0], '-m');
      assert.equal(observedArgs[1], '/models/ggml-base.bin');
      assert.equal(observedArgs[2], '-f');
      assert.equal(existedDuringExec, true);
      assert.equal(existsSync(observedFile), false, 'temp audio file must be cleaned up');
      assert.equal(
        existsSync(path.dirname(observedFile)),
        false,
        'temp directory must be cleaned up',
      );
    },
  );
});

test('POST /api/voice/transcribe behind authorizeHttpRequest rejects unauthenticated and node credentials', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'farmslot-voice-auth-'));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FARMSLOT_HOME: home,
      GATEWAY_HOST: '0.0.0.0',
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
      FARMSLOT_VOICE_STT_COMMAND: 'whisper-cli {file}',
    };
    const runtime = createGatewayAuthRuntime(env);
    const admin = runtime.writer.createPrincipal(
      { type: 'service', displayName: 'Owner Service' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const adminCred = runtime.writer.issueCredential(admin.id, 'owner-token');

    const node = runtime.writer.createPrincipal(
      { type: 'node', displayName: 'Worker Node', machine: 'worker-1' },
      [],
    );
    const nodeCred = runtime.writer.issueCredential(node.id, 'node-token');

    const nativeOwner = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'Native Owner' },
      [],
    );
    const nativeOwnerCred = runtime.writer.issueCredential(nativeOwner.id, 'native-owner-token');
    runtime.writer.createPrincipal(
      {
        type: 'node',
        displayName: 'Own node',
        machine: 'native-owner-box',
        nativeOwnerPrincipalId: nativeOwner.id,
      },
      [],
    );
    const nativeOwnerGrant = await runtime.writer.exchangePersonCredential(nativeOwnerCred.secret, {
      deviceName: 'Native Owner Browser',
      deviceKind: 'command-center',
    });

    await withServer(
      async (req, res) => {
        if (
          await authorizeHttpRequest({
            runtime,
            req,
            res,
            resource: 'voice-transcribe',
            headerOnly: true,
          })
        ) {
          await handleVoiceTranscribeHttpRequest(req, res, {
            env,
            execFileImpl: async () => ({ stdout: 'authorized ok', stderr: '' }),
          });
        }
      },
      async (baseUrl) => {
        // Unauthenticated -> 401
        const unauth = await fetch(`${baseUrl}/api/voice/transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/webm' },
          body: Buffer.from('abc'),
        });
        assert.equal(unauth.status, 401);

        // Node credential -> 403
        const nodeRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
          method: 'POST',
          headers: {
            'Content-Type': 'audio/webm',
            Authorization: `Bearer ${nodeCred.secret}`,
          },
          body: Buffer.from('abc'),
        });
        assert.equal(nodeRes.status, 403);

        // Query-string token must be rejected because headerOnly: true
        const queryRes = await fetch(
          `${baseUrl}/api/voice/transcribe?token=${encodeURIComponent(adminCred.secret)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'audio/webm' },
            body: Buffer.from('abc'),
          },
        );
        assert.equal(queryRes.status, 401);

        // Admin Bearer token -> 200
        const okRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
          method: 'POST',
          headers: {
            'Content-Type': 'audio/webm',
            Authorization: `Bearer ${adminCred.secret}`,
          },
          body: Buffer.from('abc'),
        });
        assert.equal(okRes.status, 200);
        const body = (await okRes.json()) as { text: string };
        assert.equal(body.text, 'authorized ok');

        // Enrolled native-owner person session access token -> 200
        const nativeRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
          method: 'POST',
          headers: {
            'Content-Type': 'audio/webm',
            Authorization: `Bearer ${nativeOwnerGrant.accessToken}`,
          },
          body: Buffer.from('abc'),
        });
        assert.equal(nativeRes.status, 200);
      },
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('POST /api/voice/transcribe enforces bounded concurrency with 429 VOICE_STT_BUSY', async () => {
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    // resolved when execFileImpl starts
    releaseFirst = resolve;
  });
  let finishFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });

  const deps: VoiceSttHandlerDeps = {
    env: {
      FARMSLOT_VOICE_STT_ENABLED: '1',
      FARMSLOT_VOICE_STT_PROVIDER: 'whisper-cli',
      FARMSLOT_VOICE_STT_COMMAND: 'whisper-cli {file}',
      FARMSLOT_VOICE_STT_MAX_CONCURRENT: '1',
    },
    execFileImpl: async () => {
      releaseFirst();
      await firstGate;
      return { stdout: 'first done', stderr: '' };
    },
  };

  await withServer(
    (req, res) => handleVoiceTranscribeHttpRequest(req, res, deps),
    async (baseUrl) => {
      const firstReq = fetch(`${baseUrl}/api/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm' },
        body: Buffer.from('clip-1'),
      });
      try {
        await firstEntered;

        const secondRes = await fetch(`${baseUrl}/api/voice/transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/webm' },
          body: Buffer.from('clip-2'),
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(secondRes.status, 429);
        const secondBody = (await secondRes.json()) as { error: string };
        assert.equal(secondBody.error, 'VOICE_STT_BUSY');
      } finally {
        finishFirst();
      }
      const firstRes = await firstReq;
      assert.equal(firstRes.status, 200);
    },
  );
});
