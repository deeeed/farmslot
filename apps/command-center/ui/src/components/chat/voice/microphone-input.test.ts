import assert from 'node:assert/strict';
import test from 'node:test';

import { type MicrophoneList, watchMicrophones } from './microphone-input.js';
import { type MediaStreamLike, resolveVoiceCapture } from './voice-recorder.js';

const settled = () => new Promise((resolve) => setImmediate(resolve));

/** Counts its listeners, so a test sees whether they are taken off again. */
class CountingTarget extends EventTarget {
  listeners = 0;
  override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
    this.listeners += 1;
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>): void {
    this.listeners -= 1;
    super.removeEventListener(...args);
  }
}

class FakeDevices extends CountingTarget {
  devices = [{ kind: 'audioinput', deviceId: '', label: '' }];
  enumerateDevices = async () => this.devices;
}

const NAMED = [
  { kind: 'audioinput', deviceId: 'default', label: 'Default - Built-in' },
  { kind: 'audioinput', deviceId: 'a1', label: 'Built-in' },
  { kind: 'audioinput', deviceId: 'b2', label: 'USB mic' },
  { kind: 'audiooutput', deviceId: 'c3', label: 'Speakers' },
  { kind: 'videoinput', deviceId: 'd4', label: 'Camera' },
];

test('microphones are listed again when allowed, plugged in or removed, until the page leaves', async () => {
  const devices = new FakeDevices();
  const permission = new CountingTarget();
  const lists: MicrophoneList[] = [];
  const errors: unknown[] = [];
  const watch = watchMicrophones(
    { onList: (list) => lists.push(list), onError: (cause) => errors.push(cause) },
    devices,
    async () => permission,
  );
  await settled();
  assert.deepEqual(lists.at(-1), { named: false, microphones: [] }, 'no name before access');

  devices.devices = NAMED;
  permission.dispatchEvent(new Event('change'));
  await settled();
  assert.deepEqual(lists.at(-1), {
    named: true,
    microphones: [
      { deviceId: 'a1', label: 'Built-in' },
      { deviceId: 'b2', label: 'USB mic' },
    ],
  });

  devices.devices = NAMED.slice(0, 2);
  devices.dispatchEvent(new Event('devicechange'));
  await settled();
  assert.deepEqual(
    lists.at(-1)?.microphones.map(({ deviceId }) => deviceId),
    ['a1'],
  );

  devices.enumerateDevices = async () => {
    throw new DOMException('not active', 'InvalidStateError');
  };
  devices.dispatchEvent(new Event('devicechange'));
  await settled();
  assert.equal(errors.length, 1, 'a list that cannot be read is reported');
  devices.enumerateDevices = async () => devices.devices;

  const seen = lists.length;
  devices.dispatchEvent(new Event('devicechange'));
  watch.stop();
  await settled();
  assert.equal(lists.length, seen, 'a list still being read is dropped');
  assert.deepEqual([devices.listeners, permission.listeners], [0, 0]);
});

test('a permission given while the browser is asked about it is not missed', async () => {
  const devices = new FakeDevices();
  const lists: MicrophoneList[] = [];
  const watch = watchMicrophones(
    { onList: (list) => lists.push(list), onError: () => assert.fail('listed without an error') },
    devices,
    async () => {
      await settled();
      devices.devices = NAMED;
      return new CountingTarget();
    },
  );
  await settled();
  await settled();
  await settled();
  assert.equal(lists.at(-1)?.named, true);
  watch.stop();
});

test('leaving before the permission answers adds no listener', async () => {
  const permission = new CountingTarget();
  watchMicrophones(
    { onList: () => {}, onError: () => assert.fail('listed without an error') },
    new FakeDevices(),
    async () => permission,
  ).stop();
  await settled();
  assert.equal(permission.listeners, 0);
});

const stream: MediaStreamLike = { getTracks: () => [] };

function capture(microphone: string, refuse?: string) {
  const asked: unknown[] = [];
  const opened = resolveVoiceCapture<MediaStreamLike>({
    microphoneChoice: () => microphone,
    getUserMedia: async ({ audio }) => {
      const deviceId = typeof audio === 'object' ? audio.deviceId : undefined;
      asked.push(deviceId);
      if (deviceId && refuse) throw new DOMException('refused', refuse);
      return stream;
    },
    recorderFactory: {
      create: () => ({
        state: 'inactive',
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start() {},
        stop() {},
      }),
    },
  });
  assert.ok(opened);
  return { asked, open: (isCurrent = () => true) => opened.open('audio/webm', isCurrent) };
}

test('records with the chosen microphone, and the system default without a choice', async () => {
  const chosen = capture('b2');
  assert.ok(await chosen.open());
  assert.deepEqual(chosen.asked, [{ exact: 'b2' }]);
  const none = capture('');
  assert.ok(await none.open());
  assert.deepEqual(none.asked, [undefined]);
});

test('a chosen microphone that is gone gives way to the system default', async () => {
  for (const error of ['OverconstrainedError', 'NotFoundError']) {
    const gone = capture('b2', error);
    assert.ok(await gone.open(), error);
    assert.deepEqual(gone.asked, [{ exact: 'b2' }, undefined], error);
  }
  const cancelled = capture('b2', 'OverconstrainedError');
  assert.equal(await cancelled.open(() => false), null);
  assert.equal(cancelled.asked.length, 1, 'a cancelled dictation asks for no second microphone');
  const denied = capture('b2', 'NotAllowedError');
  await assert.rejects(denied.open(), { name: 'NotAllowedError' });
  assert.equal(denied.asked.length, 1, 'a refusal is not asked again');
});
