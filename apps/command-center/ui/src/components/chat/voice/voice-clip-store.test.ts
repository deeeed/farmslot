import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { VoiceTranscriber } from '@farmslot/protocol/voice';

import { GatewayUploadTimeoutError } from '../../../utils/gateway-upload.js';

import { gatewayTranscriber } from './gateway-transcriber.js';
import { type VoiceClipRecord, voiceClipStageLabel } from './voice-clip.js';
import { CHOSE_ON_DEVICE, VoiceClipStore, type VoiceClipStoreDeps } from './voice-clip-store.js';

const OWNER = { scope: 'draft:one', account: 'gateway-a:ada' };
const OPEN = new AbortController().signal;
const recording = () => ({
  ...OWNER,
  audio: new Blob(['spoken words'], { type: 'audio/webm' }),
  durationMs: 3_000,
  microphone: 'BlackHole 2ch (Virtual)',
  context: { keywords: ['macwork'] },
  engine: 'gateway' as const,
});

function world(overrides: Partial<VoiceClipStoreDeps> = {}) {
  const disk = new Map<string, VoiceClipRecord>();
  const waits: number[] = [];
  let ids = 0;
  const deps: VoiceClipStoreDeps = {
    records: {
      load: async (scope) => [...disk.values()].filter((record) => record.scope === scope),
      save: async (record) => void disk.set(record.id, record),
      remove: async (id) => void disk.delete(id),
    },
    gateway: async () => ({ text: 'from the gateway' }),
    local: async () => ({ text: 'from this device' }),
    downloadModel: async () => undefined,
    account: () => OWNER.account,
    gatewayAllowed: () => true,
    wait: async (ms) => void waits.push(ms),
    createId: () => `clip-${(ids += 1)}`,
    now: () => ids,
    warn: () => undefined,
    ...overrides,
  };
  const store = new VoiceClipStore(deps);
  const until = (stage: string, id = 'clip-1') =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (store.get(id)?.stage !== stage) return;
        stop();
        resolve();
      };
      const stop = store.subscribe(check);
      check();
    });
  return { store, deps, disk, waits, until };
}

const offline = gatewayTranscriber(async () => {
  throw new Error('Failed to connect');
});

test('an upload that fails to connect loses nothing: playable, retryable, transcribed locally', async () => {
  let gateway: VoiceTranscriber<Blob> = offline;
  const { store, disk, waits, until } = world({ gateway: (...args) => gateway(...args) });
  const id = store.add(recording());
  assert.equal(store.get(id)?.stage, 'uploading', 'shown before anything is answered');

  await until('failed');
  await store.settled();
  assert.deepEqual(waits, [1_000, 2_500]);
  assert.equal(store.get(id)?.error, 'Voice upload failed: Failed to connect');
  assert.equal(await store.get(id)?.audio.text(), 'spoken words');
  assert.equal(await disk.get(id)?.audio.text(), 'spoken words', 'also after a reload');
  assert.equal(disk.get(id)?.microphone, 'BlackHole 2ch (Virtual)');

  store.retryGateway(id);
  await until('retrying');
  await until('failed');
  assert.equal(waits.length, 4);

  const sent: string[] = [];
  store.transcribeLocally(id);
  await until('ready');
  store.deliver(OWNER.scope, (text) => sent.push(text) > 0);
  assert.deepEqual(sent, ['from this device']);
  assert.equal(store.snapshot.length, 0);
  await store.settled();
  assert.equal(disk.size, 0);

  gateway = async () => ({ text: 'mac work is back' });
  store.add(recording());
  await until('ready', 'clip-2');
  store.deliver(OWNER.scope, (text) => sent.push(text) > 0);
  assert.equal(sent[1], 'macwork is back', 'the glossary of the session is applied');
});

test('a gateway that restarts for a moment needs no action', async () => {
  let attempts = 0;
  const flaky = gatewayTranscriber(async () => {
    attempts += 1;
    return attempts < 3
      ? { status: 503, contentType: 'text/plain', body: 'Service Unavailable' }
      : { status: 200, contentType: 'application/json', body: '{"text":"back again"}' };
  });
  const { store, until, waits } = world({ gateway: flaky });
  store.add(recording());
  await until('ready');
  assert.deepEqual(waits, [1_000, 2_500]);
});

test('answers no retry can change are not repeated', async () => {
  for (const upload of [
    async () => ({
      status: 503,
      contentType: 'application/json',
      body: '{"error":"VOICE_STT_DISABLED","message":"Gateway voice dictation is disabled."}',
    }),
    async () => {
      throw new GatewayUploadTimeoutError('Timed out');
    },
  ]) {
    const { store, until, waits } = world({ gateway: gatewayTranscriber(upload) });
    store.add(recording());
    await until('failed');
    assert.deepEqual(waits, []);
  }
});

test('a page that closed gives its recordings back, and sends none of them unasked', async () => {
  const first = world({ gateway: () => new Promise(() => undefined) });
  first.store.add(recording());
  await first.store.settled();

  let sent = 0;
  const second = world({
    records: first.deps.records,
    gateway: async () => {
      sent += 1;
      return { text: 'later' };
    },
  });
  await second.store.restore('draft:other', OPEN);
  assert.equal(second.store.snapshot.length, 0, 'left for a tab that shows its conversation');
  await second.store.restore(OWNER.scope, OPEN);
  const clip = second.store.get('clip-1');
  assert.equal(clip?.stage, 'failed');
  assert.match(clip?.error ?? '', /Interrupted when the page closed/);
  assert.equal(sent, 0);
  second.store.retryGateway('clip-1');
  await second.until('ready');
});

test('nothing goes to the gateway once On device is chosen, or for another sign-in', async () => {
  const hanging = world({ gateway: () => new Promise(() => undefined) });
  hanging.store.add(recording());
  hanging.store.stopUploads();
  assert.equal(hanging.store.get('clip-1')?.error, CHOSE_ON_DEVICE);

  let sent = 0;
  const gateway = async () => {
    sent += 1;
    return { text: 'sent' };
  };
  const other = world({ gateway, account: () => 'gateway-b:ada' });
  other.store.add(recording());
  await other.until('failed');
  assert.match(other.store.get('clip-1')?.error ?? '', /another gateway or sign-in/);
  assert.equal(sent, 0);
});

test('texts join the draft of their own composer, in the order they were spoken', async () => {
  const answers = new Map<string, (text: string) => void>();
  const { store, until } = world({
    gateway: (audio) =>
      new Promise((resolve) => {
        void audio.text().then((name) => answers.set(name, (text) => resolve({ text })));
      }),
  });
  for (const name of ['first', 'second']) store.add({ ...recording(), audio: new Blob([name]) });
  await new Promise((resolve) => setImmediate(resolve));
  const sent: string[] = [];
  const deliver = (scope = OWNER.scope) => store.deliver(scope, (text) => sent.push(text) > 0);

  answers.get('second')?.('two');
  await until('ready', 'clip-2');
  deliver();
  assert.deepEqual(sent, [], 'waits for the one before it');
  answers.get('first')?.('one');
  await until('ready', 'clip-1');
  deliver('draft:other');
  assert.deepEqual(sent, []);
  deliver();
  assert.deepEqual(sent, ['one', 'two']);
});

test('the bubble names the upload percentage, the model download and what is recognized', async () => {
  const seen: string[] = [];
  const { store, until } = world({
    gateway: async (_audio, _context, onProgress) => {
      onProgress?.({ stage: 'uploading', fraction: 0.42 });
      onProgress?.({ stage: 'transcribing' });
      onProgress?.({ stage: 'transcribing', text: 'ship' });
      throw new Error('stopped');
    },
    downloadModel: async (onProgress) => onProgress(0.5),
  });
  store.subscribe(() => {
    const [clip] = store.snapshot;
    if (clip) seen.push([voiceClipStageLabel(clip), clip.partial].filter(Boolean).join(' '));
  });
  store.add(recording());
  await until('failed');
  store.transcribeLocally('clip-1', { download: true });
  await until('ready');
  for (const label of [
    'Uploading 42%',
    'Transcribing…',
    'Transcribing… ship',
    'stopped',
    'Downloading voice model 50%',
    'Transcribing on this device…',
  ])
    assert.ok(seen.includes(label), `${label} in ${seen.join(' | ')}`);
});

test('a browser that cannot save says so and keeps the recording on the page', async () => {
  const { store, until, deps } = world({ gateway: offline });
  deps.records.save = async () => {
    throw new Error('quota');
  };
  store.add(recording());
  await until('failed');
  await store.settled();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.get('clip-1')?.unsaved, true);
  assert.equal(await store.get('clip-1')?.audio.text(), 'spoken words');
});

test('a view that delivers on every change gets each text once, in order', async () => {
  const answers: ((text: string) => void)[] = [];
  const { store, until } = world({
    gateway: () => new Promise((resolve) => answers.push((text) => resolve({ text }))),
  });
  const sent: string[] = [];
  store.subscribe(() => store.deliver(OWNER.scope, (text) => sent.push(text) > 0));
  store.add(recording());
  store.add(recording());
  answers[1]?.('B');
  await until('ready', 'clip-2');
  assert.deepEqual(sent, []);
  answers[0]?.('A');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ['A', 'B']);
});

test('a text whose draft cannot be saved waits with its recording for the user', async () => {
  const { store, disk, until, deps } = world();
  const full: string[] = [];
  const put = (text: string, unsaved: boolean) => {
    if (unsaved) full.push(text);
    return unsaved;
  };
  store.subscribe(() => store.deliver(OWNER.scope, put));
  store.add(recording());
  await until('failed');
  await store.settled();
  assert.match(store.get('clip-1')?.error ?? '', /could not save the text in your draft/);
  assert.equal(store.get('clip-1')?.transcript, 'from the gateway');
  assert.equal(disk.get('clip-1')?.transcript, 'from the gateway');
  store.retryGateway('clip-1');
  assert.equal(store.get('clip-1')?.stage, 'failed', 'it is transcribed already');

  // After a reload the same full storage is tried once more, and no more than once.
  const next = world({ records: deps.records });
  let tries = 0;
  next.store.subscribe(() =>
    next.store.deliver(OWNER.scope, () => {
      tries += 1;
      return false;
    }),
  );
  await next.store.restore(OWNER.scope, OPEN);
  assert.equal(tries, 1);
  assert.equal(next.store.get('clip-1')?.stage, 'failed');

  store.addUnsaved('clip-1');
  await store.settled();
  assert.deepEqual(full, ['from the gateway']);
  assert.equal(store.snapshot.length, 0);
  assert.equal(disk.size, 0);
});
