import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  isLoopbackUrl,
  parseImageDimensions,
  resolveAndroidSerialParam,
  resolveIosSimulatorParam,
  resolveLoopbackCdpEndpoint,
  screenshotForSlot,
} from './screen-screenshot.js';

function makeFakePng(width: number, height: number, extraPayloadBytes = 0): Buffer {
  const header = Buffer.alloc(24 + extraPayloadBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function makeFakeJpeg(width: number, height: number): Buffer {
  // SOI (FF D8) + SOF0 (FF C0, len=11, precision=8, height, width, components=3) + EOI (FF D9)
  const buf = Buffer.alloc(17);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3;
  buf[15] = 0xff;
  buf[16] = 0xd9;
  return buf;
}

/**
 * Fake `xcrun` and `sips` on PATH. `xcrun simctl list` reports `booted` as the
 * booted simulators; `xcrun simctl io` takes `ioSeconds`, then writes a PNG.
 * Every call is appended to `calls`.
 */
function fakeTools(t: test.TestContext, booted: string[], ioSeconds: number) {
  const bin = mkdtempSync(path.join(tmpdir(), 'farmslot-thumb-tools-'));
  const calls = path.join(bin, 'calls');
  writeFileSync(calls, '');
  const devices = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': booted.map((name) => ({
        name,
        udid: `${name}-udid`,
        state: 'Booted',
      })),
    },
  });
  writeFileSync(
    path.join(bin, 'xcrun'),
    [
      '#!/bin/sh',
      `echo "xcrun $*" >> '${calls}'`,
      `if [ "$2" = list ]; then printf '%s' '${devices}'; exit 0; fi`,
      `sleep ${ioSeconds}`,
      'for last; do :; done',
      `printf 'png' > "$last"`,
    ].join('\n'),
  );
  writeFileSync(path.join(bin, 'sips'), `#!/bin/sh\necho "sips $*" >> '${calls}'\n`);
  chmodSync(path.join(bin, 'xcrun'), 0o755);
  chmodSync(path.join(bin, 'sips'), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous ?? ''}`;
  t.after(() => {
    process.env.PATH = previous;
    rmSync(bin, { recursive: true, force: true });
  });
  return { calls: () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) };
}

test("a slow simulator screenshot leaves the node's event loop free", async (t) => {
  fakeTools(t, ['mm-2'], 1);
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 50);
  try {
    const shot = await screenshotForSlot({ platform: 'ios', iosSimulator: 'mm-2', maxWidth: 0 });
    assert.equal(Buffer.from(shot.data, 'base64').toString(), 'png');
  } finally {
    clearInterval(ticker);
  }
  // A blocking capture lets no timer run for the whole second.
  assert.ok(ticks >= 10, `other work ran during the capture (${ticks} ticks)`);
});

test('a simulator that is not booted is refused without asking it for a screenshot', async (t) => {
  const tools = fakeTools(t, ['mm-2'], 30);
  const started = Date.now();
  await assert.rejects(
    screenshotForSlot({ platform: 'ios', iosSimulator: 'mmrp-1', maxWidth: 0 }),
    /iOS simulator mmrp-1 is not booted/,
  );
  assert.ok(Date.now() - started < 5_000, 'refused at once, not after a hung capture');
  assert.ok(!tools.calls().some((call) => call.includes('simctl io')));
});

test('parseImageDimensions parses PNG IHDR and JPEG SOF headers accurately', () => {
  assert.deepEqual(parseImageDimensions(makeFakePng(1179, 2556)), {
    mimeType: 'image/png',
    width: 1179,
    height: 2556,
  });
  assert.deepEqual(parseImageDimensions(makeFakeJpeg(1280, 720)), {
    mimeType: 'image/jpeg',
    width: 1280,
    height: 720,
  });
  assert.equal(parseImageDimensions(Buffer.from('not-an-image')), null);
});

test('target parameter resolvers accept canonical and alias slot metadata keys', () => {
  assert.equal(resolveAndroidSerialParam({ androidSerial: 'PIXEL-1' }), 'PIXEL-1');
  assert.equal(resolveAndroidSerialParam({ deviceSerial: 'PIXEL-2' }), 'PIXEL-2');
  assert.equal(resolveAndroidSerialParam({ adbDevice: 'emulator-5556' }), 'emulator-5556');
  assert.equal(resolveAndroidSerialParam({ adbPort: 5558 }), 'emulator-5558');
  assert.equal(
    resolveIosSimulatorParam({ simulatorUdid: 'UDID-1', iosSimulator: 'iPhone' }),
    'UDID-1',
  );
  assert.equal(resolveIosSimulatorParam({ iosSimulator: 'mm-1', slotId: 'slot-1' }), 'mm-1');
  assert.deepEqual(resolveLoopbackCdpEndpoint({ cdpPort: 9222 }), {
    listUrl: 'http://127.0.0.1:9222/json',
  });
  assert.deepEqual(resolveLoopbackCdpEndpoint({ debugPort: '9333' }), {
    listUrl: 'http://127.0.0.1:9333/json',
  });
  assert.deepEqual(
    resolveLoopbackCdpEndpoint({ browserDebugUrl: 'ws://127.0.0.1:9222/devtools/page/1' }),
    {
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    },
  );
  assert.equal(isLoopbackUrl('http://127.0.0.1:9222/json', ['http:']), true);
  assert.equal(isLoopbackUrl('http://169.254.169.254/latest', ['http:']), false);
  assert.throws(
    () => resolveLoopbackCdpEndpoint({ browserDebugUrl: 'http://example.com:9222/json' }),
    /loopback host/,
  );
});

test('Android screenshot invokes adb exec-out screencap and returns parsed PNG dimensions', async () => {
  const png = makeFakePng(1080, 2400);
  const commands: Array<{ file: string; args: string[] }> = [];
  const shot = await screenshotForSlot(
    { platform: 'android', deviceSerial: '1A051FDF600ABC', maxWidth: 0 },
    {
      platform: 'linux',
      resolveAdb: async () => '/opt/android/adb',
      runCommand: async (file, args) => {
        commands.push({ file, args });
        return png;
      },
    },
  );
  assert.deepEqual(commands, [
    { file: '/opt/android/adb', args: ['-s', '1A051FDF600ABC', 'exec-out', 'screencap', '-p'] },
  ]);
  assert.equal(shot.mimeType, 'image/png');
  assert.equal(shot.width, 1080);
  assert.equal(shot.height, 2400);
  assert.equal(shot.data, png.toString('base64'));
});

test('Android screenshot rejects non-PNG stdout error payloads cleanly', async () => {
  await assert.rejects(
    screenshotForSlot(
      { platform: 'android', androidSerial: 'emulator-5554', maxWidth: 0 },
      {
        platform: 'linux',
        resolveAdb: async () => 'adb',
        runCommand: async () => Buffer.from('error: device offline'),
      },
    ),
    /did not return a PNG: error: device offline/,
  );
});

test('CDP screenshot picks loopback page target over service worker and downgrades to JPEG over maxBytes', async () => {
  const largePng = makeFakePng(1440, 900, 1024);
  const compactJpeg = makeFakeJpeg(1440, 900);
  const cdpCalls: Array<{ wsUrl: string; format: string; quality: number | undefined }> = [];

  const shot = await screenshotForSlot(
    { platform: 'chrome-extension', cdpPort: 9225, maxWidth: 0, maxBytes: 512 },
    {
      platform: 'linux',
      fetchJson: async (url) => {
        assert.equal(url, 'http://127.0.0.1:9225/json');
        return [
          { type: 'service_worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9225/devtools/page/sw' },
          { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9225/devtools/page/main' },
        ];
      },
      captureCdpScreenshot: async (wsUrl, format, quality) => {
        cdpCalls.push({ wsUrl, format, quality });
        return format === 'png' ? largePng : compactJpeg;
      },
    },
  );

  assert.deepEqual(cdpCalls, [
    { wsUrl: 'ws://127.0.0.1:9225/devtools/page/main', format: 'png', quality: undefined },
    { wsUrl: 'ws://127.0.0.1:9225/devtools/page/main', format: 'jpeg', quality: 82 },
  ]);
  assert.equal(shot.mimeType, 'image/jpeg');
  assert.equal(shot.width, 1440);
  assert.equal(shot.height, 900);
  assert.equal(shot.data, compactJpeg.toString('base64'));
});

test('CDP screenshot rejects non-loopback target URLs returned by /json', async () => {
  await assert.rejects(
    screenshotForSlot(
      { platform: 'web', cdpPort: 9226, maxWidth: 0 },
      {
        platform: 'linux',
        fetchJson: async () => [
          { type: 'page', webSocketDebuggerUrl: 'ws://198.51.100.10:9226/devtools/page/evil' },
        ],
      },
    ),
    /No active loopback CDP browser page target found/,
  );
});

test('unsupported screenshot platform fails with actionable error', async () => {
  await assert.rejects(
    screenshotForSlot({ platform: 'terminal', maxWidth: 0 }),
    /Unsupported screenshot platform: terminal/,
  );
});

test('Linux Android capture resizes and compresses oversized PNGs within maxBytes budget', async () => {
  const oversizedPng = makeFakePng(1440, 3120, 2048);
  const resizedPng = makeFakePng(590, 1280, 1024);
  const compactJpeg = makeFakeJpeg(590, 1280);
  const invokedTools: string[] = [];

  const shot = await screenshotForSlot(
    { platform: 'android', androidSerial: 'PIXEL-LINUX', maxWidth: 1280, maxBytes: 512 },
    {
      platform: 'linux',
      resolveAdb: async () => '/usr/bin/adb',
      runCommand: async (file, args) => {
        invokedTools.push(file);
        if (file === '/usr/bin/adb') return oversizedPng;
        const outPath = args[args.length - 1]!;
        if (outPath.endsWith('.png')) {
          writeFileSync(outPath, resizedPng);
          return Buffer.alloc(0);
        }
        writeFileSync(outPath, compactJpeg);
        return Buffer.alloc(0);
      },
    },
  );

  assert.equal(invokedTools[0], '/usr/bin/adb');
  assert.ok(invokedTools.includes('ffmpeg'));
  assert.equal(shot.mimeType, 'image/jpeg');
  assert.equal(shot.width, 590);
  assert.equal(shot.height, 1280);
  assert.equal(shot.data, compactJpeg.toString('base64'));
});

test('single end-to-end deadline stops fallback retries once budget is exhausted', async () => {
  let clock = 1_000;
  const largePng = makeFakePng(1440, 900, 1024);
  let captureAttempts = 0;

  await assert.rejects(
    screenshotForSlot(
      { platform: 'web', cdpPort: 9225, maxWidth: 0, maxBytes: 256, timeoutMs: 2_000 },
      {
        platform: 'linux',
        now: () => clock,
        fetchJson: async () => [
          { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9225/devtools/page/main' },
        ],
        captureCdpScreenshot: async () => {
          captureAttempts += 1;
          clock += 1_900;
          return largePng;
        },
      },
    ),
    /Screenshot capture timed out/,
  );
  assert.equal(captureAttempts, 1);
});

test('Linux Android capture fails explicitly when image exceeds maxWidth and no resize tool is available', async () => {
  const oversizedPng = makeFakePng(1440, 3120);
  await assert.rejects(
    screenshotForSlot(
      { platform: 'android', androidSerial: 'PIXEL-LINUX', maxWidth: 1280 },
      {
        platform: 'linux',
        resolveAdb: async () => '/usr/bin/adb',
        runCommand: async (file) => {
          if (file === '/usr/bin/adb') return oversizedPng;
          throw new Error(`${file}: ENOENT`);
        },
      },
    ),
    /Could not resize screenshot to fit maxWidth=1280/,
  );
});
