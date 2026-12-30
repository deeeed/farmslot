import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { decodeVoiceTranscriptionContext } from '@farmslot/protocol/voice';

import { NO_SIGN_IN, type VoiceClipOwner, voiceClipStageLabel } from './voice-clip';
import type { VoiceClipStoreDeps } from './voice-clip-store';
import { flush, TEST_CLIP_OWNER, TEST_RECORDING } from './voice-clips.fixtures';

/** The phone's document directory, on this machine's disk. */
const documents = mkdtempSync(path.join(tmpdir(), 'voice-clips-'));
after(() => rmSync(documents, { recursive: true, force: true }));
const documentUri = `${pathToFileURL(documents).href}/`;

const fileSystem = {
  documentDirectory: documentUri,
  FileSystemUploadType: { BINARY_CONTENT: 0 },
  getInfoAsync: async (uri: string) =>
    fs.stat(fileURLToPath(uri)).then(
      (info) => ({ exists: true, size: info.size }),
      () => ({ exists: false }),
    ),
  readDirectoryAsync: (uri: string) => fs.readdir(fileURLToPath(uri)),
  readAsStringAsync: (uri: string) => fs.readFile(fileURLToPath(uri), 'utf8'),
  writeAsStringAsync: (uri: string, text: string) => fs.writeFile(fileURLToPath(uri), text),
  makeDirectoryAsync: (uri: string) => fs.mkdir(fileURLToPath(uri), { recursive: true }),
  deleteAsync: (uri: string) => fs.rm(fileURLToPath(uri), { force: true }),
  /** A real request, so a gateway that is down refuses the connection for real. */
  createUploadTask: (
    url: string,
    uri: string,
    options: { headers: Record<string, string> },
    onProgress: (sent: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void,
  ) => {
    const abort = new AbortController();
    return {
      uploadAsync: async () => {
        const body = await fs.readFile(fileURLToPath(uri));
        const response = await fetch(url, {
          method: 'POST',
          headers: options.headers,
          body,
          signal: abort.signal,
        }).catch((cause: unknown) => {
          throw new Error(`Failed to connect to ${new URL(url).host}`, { cause });
        });
        onProgress({ totalBytesSent: body.length / 4, totalBytesExpectedToSend: body.length });
        onProgress({ totalBytesSent: body.length, totalBytesExpectedToSend: body.length });
        return { status: response.status, body: await response.text() };
      },
      cancelAsync: async () => abort.abort(),
    };
  },
};
mock.module('expo-file-system/legacy', { namedExports: fileSystem });

const conversions: Array<{ fileUri: string; outputFormat?: unknown }> = [];
mock.module('@siteed/audio-studio', {
  namedExports: {
    trimAudio: async (options: { fileUri: string; outputFileName: string }) => {
      conversions.push(options);
      const file = path.join(documents, `${options.outputFileName}.wav`);
      writeFileSync(file, 'wav');
      // Android answers with a plain path.
      return { uri: file };
    },
  },
});

const localRequests: Array<{
  uri: string;
  existed: boolean;
  model: unknown;
  context: unknown;
}> = [];
let localResult = { status: 'transcript_ready', transcript: 'said on the device', message: '' };
mock.module('../../lib/voice-copilot', {
  namedExports: {
    VOICE_MODEL_STORAGE_KEY: 'model',
    getConfiguredSherpaAsrModelId: () => null,
    getPreferredVoiceAsrModelId: () => 'tinyasr-en-ru-uk',
    resolveVoiceAsrModelPreference: ({ currentModelId }: { currentModelId: string }) => ({
      modelId: currentModelId,
    }),
    downloadVoiceAsrModel: async () => undefined,
    transcribeVoiceInstructionFile: async (
      uri: string,
      model: unknown,
      _signal: AbortSignal,
      context: unknown,
    ) => {
      localRequests.push({ uri, existed: existsSync(fileURLToPath(uri)), model, context });
      return localResult;
    },
  },
});
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => (key.includes('engine') ? enginePreference : null),
  },
});
let enginePreference: string | null = null;
const connection = {
  activeProfileId: TEST_CLIP_OWNER.gatewayKey,
  principalId: TEST_CLIP_OWNER.principalId as string | null,
  gatewayUrl: '',
  activeProfileAuthMode: 'token',
  activeProfileHttpAuthHeaders: { Authorization: 'Bearer token' },
  gatewayVoiceStt: null,
};
mock.module('../../store/connection', {
  namedExports: { useConnectionStore: { getState: () => connection } },
});

/** A gateway on a fixed port, which can be stopped and started like a real one. */
let server: Server | undefined;
let port = 0;
const uploads: Array<{ authorization?: string; bytes: number }> = [];
const uploadUrls: string[] = [];
async function startGateway(answer: RequestListener = answerWith('ship the fix')) {
  server = createServer(answer);
  await new Promise<void>((resolve) => server!.listen(port, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  connection.gatewayUrl = `ws://127.0.0.1:${port}/ws`;
}
async function stopGateway() {
  const stopping = server;
  server = undefined;
  if (!stopping) return;
  stopping.closeAllConnections();
  await new Promise((resolve) => stopping.close(resolve));
}
function answerWith(text: string): RequestListener {
  return (request, response) => {
    let bytes = 0;
    request.on('data', (chunk: Buffer) => (bytes += chunk.length));
    request.on('end', () => {
      uploadUrls.push(request.url ?? '');
      uploads.push({ authorization: request.headers.authorization, bytes });
      response.end(JSON.stringify({ text }));
    });
  };
}
after(stopGateway);

const audioFiles = () => readdirSync(documents).filter((name) => name.includes('dictation'));
const recordFiles = () =>
  existsSync(path.join(documents, 'voice-clips'))
    ? readdirSync(path.join(documents, 'voice-clips'))
    : [];

/** Their last writes must not land in the next test's directory. */
const stores: Array<{ settled: () => Promise<void> }> = [];

async function createStore(overrides: Partial<VoiceClipStoreDeps> = {}) {
  const { VoiceClipStore } = await import('./voice-clip-store');
  const { voiceClipRecords } = await import('./voice-clip-records');
  const transcription = await import('./voice-clip-transcription');
  let ids = 0;
  const store = new VoiceClipStore({
    records: voiceClipRecords,
    transcribeOnGateway: transcription.transcribeClipOnGateway,
    transcribeOnDevice: transcription.transcribeClipOnDevice,
    downloadModel: transcription.downloadSelectedVoiceModel,
    wait: async () => undefined,
    createId: () => `clip-${Date.now()}-${(ids += 1)}`,
    now: () => Date.now(),
    warn: (message, cause) => assert.fail(`${message} ${String(cause)}`),
    ...overrides,
  });
  stores.push(store);
  return store;
}
type Store = Awaited<ReturnType<typeof createStore>>;

function record() {
  writeFileSync(path.join(documents, 'farmslot-voice-dictation-1-1.m4a'), 'spoken words');
  return { ...TEST_RECORDING, fileUri: `${documentUri}farmslot-voice-dictation-1-1.m4a` };
}

/** The stages a clip goes through until it reaches `stage`. */
function stagesUntil(store: Store, stage: string): Promise<string[]> {
  const seen: string[] = [];
  return new Promise((resolve) => {
    const unsubscribe = store.subscribe(() => {
      const current = store.getSnapshot()[0]?.stage;
      if (!current || seen.at(-1) === current) return;
      seen.push(current);
      if (current !== stage) return;
      unsubscribe();
      resolve(seen);
    });
  });
}

beforeEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.settled()));
  await stopGateway();
  rmSync(documents, { recursive: true, force: true });
  await fs.mkdir(documents);
  uploads.length = 0;
  uploadUrls.length = 0;
  enginePreference = null;
  conversions.length = 0;
  localRequests.length = 0;
  localResult = { status: 'transcript_ready', transcript: 'said on the device', message: '' };
  connection.activeProfileId = TEST_CLIP_OWNER.gatewayKey;
  connection.principalId = TEST_CLIP_OWNER.principalId;
  connection.activeProfileAuthMode = 'token';
  // Learns a free port, then leaves it refusing connections.
  await startGateway();
  await stopGateway();
});

test('an upload refused during a gateway restart succeeds on the retry, with no error shown', async () => {
  const waits: number[] = [];
  const store = await createStore({
    wait: async (ms) => {
      waits.push(ms);
      if (waits.length === 2) await startGateway();
    },
  });
  const errors: unknown[] = [];
  store.subscribe(() => errors.push(store.getSnapshot()[0]?.error ?? null));
  const ready = stagesUntil(store, 'ready');
  await store.add(record());
  assert.deepEqual(await ready, ['uploading', 'retrying', 'uploading', 'transcribing', 'ready']);
  assert.deepEqual(waits, [1_000, 2_500]);
  assert.ok(errors.every((error) => error === null));
  assert.deepEqual(uploads, [{ authorization: 'Bearer token', bytes: 12 }]);
  assert.equal(store.getSnapshot()[0]?.transcript, 'ship the fix');
  assert.equal(audioFiles().length, 1, 'kept until the message is sent');
});

test('a gateway that stays down keeps the recording through a restart; Retry then delivers and deletes it', async () => {
  const store = await createStore();
  const failed = stagesUntil(store, 'failed');
  await store.add({ ...record(), held: { draft: 'typed first', pastes: [], files: [] } });
  await failed;
  assert.match(
    store.getSnapshot()[0]!.error ?? '',
    /Gateway voice upload failed: Failed to connect to 127\.0\.0\.1/,
  );
  await store.settled();
  assert.equal(audioFiles().length, 1);
  assert.equal(recordFiles().length, 1);

  // The app is closed and opened again: another store reads the same disk.
  const reopened = await createStore();
  await Promise.all([reopened.restore(), reopened.restore()]);
  const [clip] = reopened.getSnapshot();
  assert.equal(reopened.getSnapshot().length, 1);
  assert.equal(clip?.stage, 'failed');
  assert.match(clip?.error ?? '', /Failed to connect/);
  assert.equal(clip?.held?.draft, 'typed first');
  assert.equal(clip?.scope, TEST_CLIP_OWNER.scope);
  assert.equal(reopened.ownsFile('farmslot-voice-dictation-1-1.m4a'), true);

  await startGateway();
  const ready = stagesUntil(reopened, 'ready');
  reopened.retry(clip!.id);
  await ready;
  assert.equal(reopened.beginDelivery(clip!.id), true);
  assert.equal(reopened.beginDelivery(clip!.id), false, 'one view sends it');
  assert.equal(audioFiles().length, 1);
  reopened.complete(clip!.id);
  await reopened.settled();
  assert.deepEqual([audioFiles(), recordFiles()], [[], []]);
});

test('502 and 503 are retried; a gateway that says no is not', async () => {
  const run = async (status: number, body: object) => {
    await stopGateway();
    let requests = 0;
    await startGateway((request, response) => {
      requests += 1;
      request.resume();
      request.on('end', () => response.writeHead(status).end(JSON.stringify(body)));
    });
    const store = await createStore();
    const failed = stagesUntil(store, 'failed');
    const id = await store.add(record());
    await failed;
    store.discard(id);
    await store.settled();
    return requests;
  };
  assert.equal(await run(502, { message: 'Provider is down.' }), 3);
  assert.equal(await run(503, {}), 3);
  assert.equal(await run(503, { error: 'VOICE_STT_DISABLED', message: 'Disabled.' }), 1);
  assert.equal(await run(413, { message: 'Too large.' }), 1);
});

test('Transcribe Locally converts the compressed clip to the WAV the engine reads, then removes it', async () => {
  const store = await createStore();
  const failed = stagesUntil(store, 'failed');
  const id = await store.add(record());
  await failed;
  const ready = stagesUntil(store, 'ready');
  store.transcribeLocally(id);
  await ready;
  assert.equal(store.get(id)?.transcript, 'said on the device');
  assert.deepEqual(conversions[0]?.outputFormat, {
    format: 'wav',
    sampleRate: 16_000,
    channels: 1,
    bitDepth: 16,
  });
  assert.equal(localRequests.length, 1);
  assert.match(localRequests[0]!.uri, /^file:\/\/\/.*farmslot-voice-asr-.*\.wav$/);
  assert.equal(localRequests[0]!.existed, true);
  assert.equal(localRequests[0]!.model, 'tinyasr-en-ru-uk');
  assert.ok(!readdirSync(documents).some((name) => name.endsWith('.wav')));
  assert.equal(audioFiles().length, 1, 'the recording itself stays until it is sent');
});

test('a missing voice model is offered as a download that then transcribes', async () => {
  localResult = { status: 'model_unavailable', transcript: '', message: 'Not downloaded.' };
  const store = await createStore({
    downloadModel: async (onProgress) => {
      onProgress(0.5);
      localResult = { status: 'transcript_ready', transcript: 'after the download', message: '' };
    },
  });
  const failed = stagesUntil(store, 'failed');
  const id = await store.add(record());
  await failed;
  const refused = stagesUntil(store, 'failed');
  store.transcribeLocally(id);
  await refused;
  assert.equal(store.get(id)?.modelMissing, true);
  const ready = stagesUntil(store, 'ready');
  store.transcribeLocally(id, { download: true });
  assert.deepEqual(await ready, ['transcribing', 'downloading', 'transcribing', 'ready']);
  assert.equal(store.get(id)?.transcript, 'after the download');
});

test('the names of the session go along with a recording and correct its text', async () => {
  const context = { keywords: ['macwork'] };
  await startGateway(answerWith('restart mac work'));
  const store = await createStore();
  const labels: string[] = [];
  store.subscribe(() => {
    const [clip] = store.getSnapshot();
    if (clip) labels.push(voiceClipStageLabel(clip));
  });
  const { owner, ...recording } = record();
  await store.claim({ ...recording, id: 'spoken', owner, context });
  const ready = stagesUntil(store, 'ready');
  const id = await store.add({ ...recording, owner, id: 'spoken' });
  await ready;
  assert.equal(store.get(id)?.transcript, 'restart macwork');
  const { searchParams } = new URL(uploadUrls[0]!, 'http://gateway.test');
  assert.deepEqual(decodeVoiceTranscriptionContext(searchParams.get('context')), context);
  assert.ok(labels.includes('Uploading 25%'), labels.join(' | '));
  assert.ok(labels.includes('Transcribing…'), labels.join(' | '));
});

test('Discard stops a retry that is waiting and deletes the recording', async () => {
  const { abortableWait } = await import('./voice-clips');
  const store = await createStore({ wait: abortableWait });
  const retrying = stagesUntil(store, 'retrying');
  const id = await store.add(record());
  await retrying;
  const started = Date.now();
  assert.equal(store.discard(id)?.id, id);
  assert.deepEqual(store.getSnapshot(), []);
  await store.settled();
  assert.deepEqual([audioFiles(), recordFiles()], [[], []]);
  await startGateway();
  await flush();
  assert.ok(Date.now() - started < 900, 'the wait ended with the clip');
  assert.equal(uploads.length, 0);
});

test('a recording is never uploaded to another gateway or person, nor before both are known', async () => {
  await startGateway();
  const refused = async (change: object, clipOwner = TEST_CLIP_OWNER as VoiceClipOwner) => {
    Object.assign(connection, {
      activeProfileId: TEST_CLIP_OWNER.gatewayKey,
      principalId: TEST_CLIP_OWNER.principalId,
      ...change,
    });
    const store = await createStore();
    const failed = stagesUntil(store, 'failed');
    const id = await store.add({ ...record(), owner: clipOwner });
    await failed;
    assert.equal(audioFiles().length, 1);
    return store.get(id)?.error ?? '';
  };
  assert.match(await refused({ activeProfileId: 'profile-2' }), /Switch back to the gateway/);
  assert.match(await refused({ principalId: 'owner-2' }), /another person/);
  assert.match(await refused({ principalId: null }), /Not signed in/);
  assert.match(
    await refused({}, { ...TEST_CLIP_OWNER, principalId: null }),
    /before sign-in was confirmed/,
  );
  assert.match(
    await refused({ principalId: null }, { ...TEST_CLIP_OWNER, principalId: null }),
    /before sign-in was confirmed/,
    'two unknowns are no match',
  );
  assert.equal(uploads.length, 0);
});

test('a profile without sign-in can use its gateway', async () => {
  await startGateway();
  Object.assign(connection, { principalId: null, activeProfileAuthMode: 'none' });
  const store = await createStore();
  const ready = stagesUntil(store, 'ready');
  await store.add({ ...record(), owner: { ...TEST_CLIP_OWNER, principalId: NO_SIGN_IN } });
  await ready;
  assert.equal(uploads.length, 1);
});

test('a recording the app died during is found again by its claim', async () => {
  const store = await createStore();
  const id = 'farmslot-voice-dictation-1-1';
  await store.claim({
    id,
    owner: TEST_CLIP_OWNER,
    engine: 'device',
    modelId: null,
    fileUri: `${documentUri}${id}`,
  });
  assert.equal(store.ownsFile(`${id}.m4a`), true);
  assert.deepEqual(store.getSnapshot(), []);
  record();

  const reopened = await createStore();
  await reopened.restore();
  const [clip] = reopened.getSnapshot();
  assert.deepEqual([clip?.id, clip?.stage, clip?.intent], [id, 'failed', 'draft']);
  assert.match(clip?.error ?? '', /closed while this was recorded/);
  assert.equal(clip?.fileUri, `${documentUri}${id}.m4a`);
  assert.equal(clip?.scope, TEST_CLIP_OWNER.scope);

  // A claim whose microphone never opened leaves nothing to show.
  reopened.discard(id);
  await reopened.settled();
  await store.claim({
    id: 'farmslot-voice-dictation-2-2',
    owner: TEST_CLIP_OWNER,
    engine: 'device',
    modelId: null,
    fileUri: `${documentUri}farmslot-voice-dictation-2-2`,
  });
  const again = await createStore();
  await again.restore();
  assert.deepEqual([again.getSnapshot(), recordFiles()], [[], []]);
});

test('choosing on-device only stops the retries of an upload that failed', async () => {
  const store = await createStore({
    wait: async () => {
      enginePreference = 'device';
      if (!server) await startGateway();
    },
  });
  const failed = stagesUntil(store, 'failed');
  await store.add(record());
  await failed;
  assert.match(store.getSnapshot()[0]?.error ?? '', /on-device only/);
  assert.equal(uploads.length, 0);
});

test('a clip whose record cannot be written is kept and says so', async () => {
  const warnings: string[] = [];
  const { voiceClipRecords } = await import('./voice-clip-records');
  const store = await createStore({
    records: { ...voiceClipRecords, save: () => Promise.reject(new Error('disk full')) },
    warn: (message) => void warnings.push(message),
  });
  const id = await store.add({ ...record(), interruption: 'Recording stopped.' });
  assert.equal(store.get(id)?.unsaved, true);
  assert.equal(audioFiles().length, 1);
  assert.equal(warnings.length, 1);
});

test('an update that moved the app’s directory does not lose the recording', async () => {
  const store = await createStore();
  await store.add({ ...record(), interruption: 'Recording stopped.' });
  const [name] = recordFiles();
  const file = path.join(documents, 'voice-clips', name!);
  const saved = JSON.parse(await fs.readFile(file, 'utf8')) as { fileUri: string };
  saved.fileUri = 'file:///old-container/Documents/farmslot-voice-dictation-1-1.m4a';
  await fs.writeFile(file, JSON.stringify(saved));
  const reopened = await createStore();
  await reopened.restore();
  assert.equal(
    reopened.getSnapshot()[0]?.fileUri,
    `${documentUri}farmslot-voice-dictation-1-1.m4a`,
  );
});

test('a record cut off while it was written costs neither the clip nor any recording', async () => {
  const store = await createStore();
  const failed = stagesUntil(store, 'failed');
  await store.add(record());
  await failed;
  await store.settled();
  const [name] = recordFiles();
  const [, id, revision] = /^(.+)\.(\d+)\.json$/.exec(name!)!;
  const records = path.join(documents, 'voice-clips');
  // The app died while it wrote the next revision.
  await fs.writeFile(path.join(records, `${id}.${Number(revision) + 1}.json`), '{"id":');
  const warn = mock.method(console, 'warn', () => undefined);
  const reopened = await createStore();
  await reopened.restore();
  assert.equal(reopened.getSnapshot()[0]?.id, id);
  assert.equal(reopened.ownsFile('farmslot-voice-dictation-9-9.wav'), false);

  // No whole revision is left: any file may be the one it named, so the sweep takes none.
  await fs.rm(path.join(records, name!));
  const damaged = await createStore();
  await damaged.restore();
  warn.mock.restore();
  assert.deepEqual(damaged.getSnapshot(), []);
  assert.equal(damaged.ownsFile('farmslot-voice-dictation-1-1.m4a'), true);
});
