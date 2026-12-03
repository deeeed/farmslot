import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods, type SlotCaptureScreenshotResult } from '@farmslot/protocol';

import {
  buildSlotCaptureFilename,
  captureLiveSlotScreenshot,
  toAttachmentPayloadFromLiveCapture,
  toUniversalTargetFromLiveCapture,
} from './slot-live-screenshot';

test('captureLiveSlotScreenshot refuses offline or blank slot with actionable reason', async () => {
  const offline = await captureLiveSlotScreenshot({
    client: null,
    connected: false,
    slotId: 'worker-a-ios-1',
  });
  assert.equal(offline.ok, false);
  if (!offline.ok) assert.match(offline.unavailableReason, /offline/i);

  const blank = await captureLiveSlotScreenshot({
    client: { request: async <T>() => ({ ok: false, unavailableReason: 'unused' }) as T },
    connected: true,
    slotId: '   ',
  });
  assert.equal(blank.ok, false);
  if (!blank.ok) assert.match(blank.unavailableReason, /No slot/i);
});

test('captureLiveSlotScreenshot invokes slot.captureScreenshot, writes cache file, and builds annotator + attachment payloads', async () => {
  const requests: Array<{ method: string; params: unknown }> = [];
  const written: Array<{ filename: string; base64: string }> = [];

  const outcome = await captureLiveSlotScreenshot({
    client: {
      request: async <T>(method: string, params?: unknown): Promise<T> => {
        requests.push({ method, params });
        const result: SlotCaptureScreenshotResult = {
          ok: true,
          mimeType: 'image/png',
          dataBase64: 'iVBORw0KGgo=\n',
          width: 1179,
          height: 2556,
          targetLabel: 'iOS · sim-1',
          source: 'ios',
          capturedAt: '2026-12-03T10:15:30.000Z',
        };
        return result as T;
      },
    },
    connected: true,
    slotId: 'worker-a-ios-1',
    runId: 'run-42',
    writeCacheFile: async (filename, base64) => {
      written.push({ filename, base64 });
      return `file:///tmp/cache/${filename}`;
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.method, Methods.SLOT_CAPTURE_SCREENSHOT);
  assert.deepEqual(requests[0]?.params, { slotId: 'worker-a-ios-1', maxWidth: 1280 });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  assert.equal(
    outcome.capture.uri,
    'file:///tmp/cache/slot-capture-worker-a-ios-1-ios-20261203101530.png',
  );
  assert.equal(outcome.capture.base64, 'iVBORw0KGgo=');
  assert.equal(written.length, 1);

  assert.deepEqual(toUniversalTargetFromLiveCapture(outcome.capture), {
    uri: 'file:///tmp/cache/slot-capture-worker-a-ios-1-ios-20261203101530.png',
    label: 'iOS · sim-1',
    width: 1179,
    height: 2556,
    runId: 'run-42',
  });

  assert.deepEqual(toAttachmentPayloadFromLiveCapture(outcome.capture), {
    filename: 'slot-capture-worker-a-ios-1-ios-20261203101530.png',
    mimeType: 'image/png',
    base64: 'iVBORw0KGgo=',
    previewUri: 'file:///tmp/cache/slot-capture-worker-a-ios-1-ios-20261203101530.png',
  });
});

test('captureLiveSlotScreenshot falls back to data URI when cache file cannot be written', async () => {
  const outcome = await captureLiveSlotScreenshot({
    client: {
      request: async <T>(): Promise<T> =>
        ({
          ok: true,
          mimeType: 'image/jpeg',
          dataBase64: '/9j/4AAQ',
          width: 1280,
          height: 720,
          targetLabel: 'Browser · CDP :9222',
          source: 'cdp',
          capturedAt: '2026-12-03T10:15:30.000Z',
        }) as T,
    },
    connected: true,
    slotId: 'host-ext-1',
    writeCacheFile: async () => {
      throw new Error('disk full');
    },
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.capture.uri, 'data:image/jpeg;base64,/9j/4AAQ');
  assert.equal(outcome.capture.cacheFileUri, undefined);
  assert.equal(
    buildSlotCaptureFilename('Host / Ext 1', 'cdp', 'image/jpeg', '2026-12-03T10:15:30Z'),
    'slot-capture-host-ext-1-cdp-20261203101530.jpg',
  );
});

test('captureLiveSlotScreenshot surfaces gateway unavailableReason and maps legacy unknown-method errors', async () => {
  const unavailable = await captureLiveSlotScreenshot({
    client: {
      request: async <T>(): Promise<T> =>
        ({
          ok: false,
          unavailableReason: 'Slot worker-term-1 (terminal) has no active device target.',
        }) as T,
    },
    connected: true,
    slotId: 'worker-term-1',
  });
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) {
    assert.match(unavailable.unavailableReason, /no active device target/i);
  }

  const legacyGateway = await captureLiveSlotScreenshot({
    client: {
      request: async () => {
        throw new Error('Unknown method: slot.captureScreenshot');
      },
    },
    connected: true,
    slotId: 'worker-a-ios-1',
  });
  assert.equal(legacyGateway.ok, false);
  if (!legacyGateway.ok) {
    assert.match(
      legacyGateway.unavailableReason,
      /Gateway does not support live slot screenshot capture/i,
    );
  }
});

test('captureLiveSlotScreenshot deletes cache file and marks stale when cancelled mid-write', async () => {
  let stale = false;
  const deleted: string[] = [];
  const outcome = await captureLiveSlotScreenshot({
    client: {
      request: async <T>(): Promise<T> =>
        ({
          ok: true,
          mimeType: 'image/png',
          dataBase64: 'iVBORw0KGgo=',
          targetLabel: 'Android · emulator-5554',
          source: 'android',
          capturedAt: '2026-12-03T10:15:30.000Z',
        }) as T,
    },
    connected: true,
    slotId: 'worker-b-emu-1',
    writeCacheFile: async (filename) => {
      stale = true;
      return `file:///tmp/${filename}`;
    },
    deleteCacheFile: async (uri) => {
      deleted.push(uri);
    },
    isStale: () => stale,
  });

  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.stale, true);
  assert.equal(deleted.length, 1);
});
