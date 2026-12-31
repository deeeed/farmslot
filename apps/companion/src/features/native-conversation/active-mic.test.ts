import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';

import { ActiveMic } from './active-mic';
import {
  createLocalVoiceDictationSession,
  type DictationModelSnapshot,
  type FinishedDictation,
} from './local-voice-dictation-session';

const READY: DictationModelSnapshot = {
  model: { id: 'model', name: 'Model' },
  status: 'ready',
  source: 'managed',
  progress: 1,
  message: 'Ready',
};

/** One device: opening its recorder while it runs is the failure these tests look for. */
function createDevice() {
  const mic = new ActiveMic();
  const kept: FinishedDictation[] = [];
  const log: string[] = [];
  let openedBy: string | null = null;
  /** How long the hardware takes to start and to stop. */
  const slow = { start: 0, stop: 0 };
  const wait = async (ticks: number) => {
    for (let tick = 0; tick < ticks; tick += 1) await nextTick();
  };

  function createField(name: string) {
    const claims = new Set<string>();
    const session = createLocalVoiceDictationSession(
      {
        sessionScope: name,
        clipOwner: { scope: 'voice-field', gatewayKey: 'profile', principalId: 'owner' },
        clipField: name,
        editable: true,
        composerVisible: true,
        focused: true,
        canSendInput: false,
        hasUploadingAttachments: false,
        attachModalOpen: false,
      },
      {
        mic,
        getRecorder: () => ({
          startRecording: async () => {
            assert.equal(openedBy, null, `${name} opened the recorder of ${openedBy}`);
            openedBy = name;
            await wait(slow.start);
            log.push(`${name} starts`);
          },
          stopRecording: async () => {
            assert.equal(openedBy, name, `${name} stopped the recorder of ${openedBy}`);
            await wait(slow.stop);
            openedBy = null;
            log.push(`${name} stops`);
            return { fileUri: `file:///docs/${name}.wav` };
          },
        }),
        getRuntimeState: async () => ({ available: true, message: 'Ready' }),
        resolveSelectedModelId: async (current) => current,
        getModelState: async () => READY,
        downloadModel: async () => READY,
        ensurePermission: async () => ({ granted: true }),
        holdComposer: () => ({ draft: '', pastes: [], files: [] }),
        claimRecording: async ({ id }) => void claims.add(id),
        dropClaim: async (id) => void claims.delete(id),
        keepRecording: async (dictation) => {
          if (dictation.id) claims.delete(dictation.id);
          kept.push(dictation);
        },
        ownsRecording: async () => false,
        getTempDirectory: () => null,
        listDirectory: async () => [],
        deleteFile: async (uri) => void log.push(`delete ${uri}`),
        triggerHaptic: async () => undefined,
        warn: (...args) => assert.fail(args.join(' ')),
        now: () => 1_700_000_000_000,
        initialModelId: 'model',
        onStateChange: () => undefined,
      },
    );
    return { session, claims, phase: () => session.getState().phase };
  }

  return { createField, kept, log, slow, openedBy: () => openedBy };
}

test('starting on another field transcribes the first into its own field, then records', async () => {
  const device = createDevice();
  const first = device.createField('first');
  const second = device.createField('second');
  device.slow.stop = 3;

  await first.session.start();
  assert.equal(first.phase(), 'recording');
  await second.session.start();

  assert.deepEqual(device.log, ['first starts', 'first stops', 'second starts']);
  assert.equal(first.phase(), 'idle');
  assert.equal(second.phase(), 'recording');
  assert.equal(device.kept.length, 1);
  assert.equal(device.kept[0]?.field, 'first');
  assert.equal(device.kept[0]?.autoSend, false);
  assert.equal(device.kept[0]?.interruption, undefined);
});

test('a cancelled recording is deleted, and another field waits until it has stopped', async () => {
  const device = createDevice();
  const first = device.createField('first');
  const second = device.createField('second');
  device.slow.stop = 5;

  await first.session.start();
  const cancelled = first.session.cancel();
  await second.session.start();
  await cancelled;

  assert.deepEqual(device.log, [
    'first starts',
    'first stops',
    'delete file:///docs/first.wav',
    'second starts',
  ]);
  assert.deepEqual(device.kept, []);
  assert.equal(first.claims.size, 0);
  assert.equal(second.phase(), 'recording');
});

test('a field whose microphone is still opening gives it up without keeping anything', async () => {
  const device = createDevice();
  const first = device.createField('first');
  const second = device.createField('second');
  device.slow.start = 4;

  const opening = first.session.start();
  while (device.openedBy() === null) await nextTick();
  await second.session.start();
  await opening;

  assert.equal(first.phase(), 'idle');
  assert.equal(first.claims.size, 0);
  assert.deepEqual(device.kept, []);
  assert.equal(second.phase(), 'recording');
  assert.equal(device.openedBy(), 'second');
});

test('of several fields started at once, only the last one records', async () => {
  const device = createDevice();
  const fields = ['first', 'second', 'third'].map(device.createField);
  device.slow.start = 2;
  device.slow.stop = 2;

  await Promise.all(fields.map(({ session }) => session.start()));

  assert.deepEqual(
    fields.map(({ phase }) => phase()),
    ['idle', 'idle', 'recording'],
  );
  assert.equal(device.openedBy(), 'third');
});

test('one that fails to stop fails the next start, not the one after it', async () => {
  const mic = new ActiveMic();
  const idle = { yieldMic: async () => undefined };
  await mic.take({ yieldMic: () => Promise.reject(new Error('stuck')) });
  await assert.rejects(mic.take(idle), /stuck/);
  await mic.take({ ...idle });
});
