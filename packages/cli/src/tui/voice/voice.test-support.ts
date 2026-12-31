// Recorder processes, tones and a speech endpoint for the voice tests.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { VOICE_SAMPLE_RATE } from './pcm.js';
import type { RecorderCommand } from './recorder.js';

export interface TestScope {
  after: (fn: () => void) => void;
}

/** A 440 Hz tone; an amplitude of 0 is the exact silence of a muted input. */
export function tone(ms: number, amplitude = 0.3): Buffer {
  const pcm = Buffer.alloc(((VOICE_SAMPLE_RATE * ms) / 1_000) * 2);
  for (let i = 0; i < pcm.length / 2; i += 1)
    pcm.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 440 * i) / VOICE_SAMPLE_RATE) * amplitude * 32_767),
      i * 2,
    );
  return pcm;
}

export async function until(condition: () => boolean, what: string, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export interface TestRecorder {
  command: RecorderCommand;
  started: () => boolean;
  /** Resolves once the process runs. */
  pid: () => Promise<number>;
}

/** A real process that writes 100 ms of a tone every 10 ms until it is told to stop. */
export function testRecorder(
  t: TestScope,
  { amplitude = 0.3, ignoreSigterm = false } = {},
): TestRecorder {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-voice-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'pid');
  const script = `
    ${ignoreSigterm ? "process.on('SIGTERM', () => {});" : ''}
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const pcm = Buffer.from(${JSON.stringify(tone(100, amplitude).toString('base64'))}, 'base64');
    setInterval(() => process.stdout.write(pcm), 10);`;
  const started = () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '';
  return {
    started,
    command: { bin: process.execPath, args: ['-e', script] },
    pid: async () => {
      await until(started, 'recorder');
      return Number(readFileSync(pidFile, 'utf8'));
    },
  };
}

export interface SpeechRequest {
  url: URL;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

/** Answers `POST /api/voice/transcribe` over real HTTP, and keeps what it was sent. */
export async function speechServer(
  t: TestScope,
  answer: (res: ServerResponse, request: SpeechRequest) => void | Promise<void>,
): Promise<{ gatewayUrl: string; requests: SpeechRequest[] }> {
  const requests: SpeechRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://gateway');
      if (req.method !== 'POST' || url.pathname !== '/api/voice/transcribe') {
        res.writeHead(404).end();
        return;
      }
      const request = { url, headers: req.headers, body: Buffer.concat(chunks) };
      requests.push(request);
      void answer(res, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { gatewayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

export function sendEvents(res: ServerResponse, ...events: object[]): void {
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  for (const event of events) res.write(`${JSON.stringify(event)}\n`);
}

export function sendTranscript(res: ServerResponse, text: string): void {
  sendEvents(
    res,
    { type: 'progress', stage: 'transcribing', elapsedMs: 0 },
    { type: 'partial', text: text.slice(0, 4) },
    { type: 'result', result: { text, latencyMs: 1, provider: 'test' } },
  );
  res.end();
}

export function sendRefusal(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'VOICE_TEST', message }));
}
