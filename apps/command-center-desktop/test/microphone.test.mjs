import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { createMicrophone } from '../src/microphone.mjs';

function harness(platform = 'darwin') {
  const asked = [];
  const opened = [];
  const handlers = new Map();
  const microphone = createMicrophone({
    platform,
    systemPreferences: {
      askForMediaAccess: async (type) => {
        asked.push(type);
        return false;
      },
      getMediaAccessStatus: () => 'denied',
    },
    shell: { openExternal: async (url) => void opened.push(url) },
  });
  microphone.registerIpc({ handle: (name, run) => handlers.set(name, run) }, (event) => {
    if (!event.trusted) throw new Error('Untrusted desktop request.');
  });
  return { microphone, asked, opened, handlers };
}

test('macOS is asked for the microphone, and its answer counts', async () => {
  const { microphone, asked } = harness();
  assert.equal(await microphone.request(), false);
  assert.deepEqual(asked, ['microphone']);
  const other = harness('linux');
  assert.equal(await other.microphone.request(), true);
  assert.deepEqual(other.asked, []);
});

test('a page gets the microphone only when both the app and macOS allow it', async () => {
  const ask = async (allows, permission, answer) => {
    const errors = [];
    const microphone = createMicrophone({
      platform: 'darwin',
      systemPreferences: { askForMediaAccess: answer },
      shell: {},
      reportError: (title) => errors.push(title),
    });
    let handle;
    let check;
    microphone.guard(
      {
        setPermissionRequestHandler: (handler) => (handle = handler),
        setPermissionCheckHandler: (handler) => (check = handler),
      },
      () => allows,
    );
    assert.equal(check({}, permission, 'origin', {}), allows);
    return { allowed: await new Promise((resolve) => handle({}, permission, resolve, {})), errors };
  };
  const unasked = () => assert.fail('macOS is not asked');
  assert.equal((await ask(true, 'media', async () => true)).allowed, true);
  assert.equal((await ask(true, 'media', async () => false)).allowed, false);
  assert.equal((await ask(false, 'media', unasked)).allowed, false);
  assert.equal((await ask(true, 'notifications', unasked)).allowed, true);
  const failed = await ask(true, 'media', async () => Promise.reject(new Error('no')));
  assert.deepEqual(failed, { allowed: false, errors: ['Microphone access failed'] });
});

test('only the app page reads the access and opens the settings', async () => {
  const { handlers, opened } = harness();
  const access = handlers.get('desktop:microphone-access');
  const settings = handlers.get('desktop:open-microphone-settings');
  assert.equal(access({ trusted: true }), 'denied');
  await settings({ trusted: true });
  assert.match(opened[0], /^x-apple\.systempreferences:.*Privacy_Microphone$/);
  assert.throws(() => access({}), /Untrusted/);
  await assert.rejects(settings({}), /Untrusted/);
  assert.equal(opened.length, 1);
});

test('the packaged app may ask for the microphone and says why', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(
    read('../build/entitlements.mac.plist'),
    /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/,
  );
  const { extendInfo } = JSON.parse(read('../package.json')).build.mac;
  assert.match(extendInfo.NSMicrophoneUsageDescription, /dictate/);
  assert.equal(extendInfo.NSCameraUsageDescription, undefined);
});
