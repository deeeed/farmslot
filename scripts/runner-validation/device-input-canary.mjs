#!/usr/bin/env node
// device-input-canary.mjs — ADR-081 Phase 2 input canary on real devices, through the node's own
// device RPC handler. No mocks: each lane installs a throwaway full-screen probe app that reports
// the touch coordinates the OS delivered (UIKit `location(in: nil)` on its console, Android
// `getRawX/Y` in logcat), so accuracy is read back from the device, not from what was sent.
//
// Usage: node scripts/runner-validation/device-input-canary.mjs --android-serial emulator-5680
//          --ios-udid <UDID> [--out report.json]
// Needs javac + an Android SDK, Xcode and ffmpeg. Only an emulator and a simulator, never a pool
// device: it rotates the device, types into it and takes over its stream.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { register } from 'tsx/esm/api';

import {
  AndroidStream,
  APP,
  buildAndroidProbe,
  buildDecoyWindow,
  buildIosProbe,
  children,
  frameLuma,
  ProbeLog,
  run,
  sleep,
} from '../../services/node/scripts/device-input-probes.mjs';

const { values: args } = parseArgs({
  options: {
    'android-serial': { type: 'string' },
    'ios-udid': { type: 'string' },
    out: { type: 'string' },
  },
});
const serial = args['android-serial'];
const udid = args['ios-udid'];
if ((!serial && !udid) || (serial && !/^emulator-\d+$/.test(serial))) {
  console.error('Pass --android-serial emulator-<port> and/or --ios-udid <UDID>.');
  process.exit(2);
}

const work = mkdtempSync('/tmp/fs-input-');
// Forward records, sockets and sealed builds of this run stay out of the real farm home.
process.env.FARMSLOT_HOME = join(work, 'home');
process.env.CAPTURE_HELPER_PATH ??= fileURLToPath(
  new URL('../../packages/capture-helper/.build/release/capture-helper', import.meta.url),
);
register();
const node = (file) => import(new URL(`../../services/node/src/commands/${file}`, import.meta.url));
const { handleDeviceRpc, stopAllDeviceControl } = await node('device-rpc.ts');
const { IdbInputBackend } = await node('device-input-ios.ts');
const screen = await node('screen.ts');
const { decodeNodeFrameV2, NODE_DEVICE_METHODS: M } = await import('@farmslot/protocol');

/** Android is tapped on its very corners; an iPhone screen is round there, so 10% inside. */
const corners = (low, high) => [low, high].flatMap((v) => [low, high].map((u) => [u, v]));
const ANDROID_CORNERS = corners(0, 0.99999);
const IOS_CORNERS = corners(0.1, 0.9);
const report = { startedAt: new Date().toISOString(), gates: {} };
const round = (value) => Math.round(value * 10) / 10;

function gate(name, pass, detail) {
  report.gates[name] = { pass: Boolean(pass), ...detail };
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);
}

async function refusalCode(promise) {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    return String(error.message).startsWith(`${error.code}: `) ? error.code : `odd: ${error}`;
  }
}

// ─── iOS ───

const iosDevice = { platform: 'ios', identity: { key: 'udid', value: udid } };
const iosTool = (action) => handleDeviceRpc(M.tool, { ...iosDevice, action });

async function tapCorners(log, size, points, tap) {
  const errors = [];
  for (const [u, v] of points) {
    const from = log.lines.length;
    await tap(u, v);
    const down = await log.next(from, (l) => l.kind === 'touch' && l.words[0] === 'down');
    const [x, y] = down ? down.words.slice(-2).map(Number) : [Number.NaN, Number.NaN];
    if (!down) console.error('missed corner', u, v, JSON.stringify(log.lines.slice(-6)));
    errors.push(round(Math.max(Math.abs(x - u * size.width), Math.abs(y - v * size.height))));
  }
  return { screen: `${size.width}x${size.height}`, errors, worst: Math.max(...errors) };
}

async function iosGestures(log, backend, source) {
  const count = 100;
  const from = log.lines.length;
  const failures = [];
  const ms = [];
  for (let i = 0; i < count; i++) {
    const start = log.lines.length;
    const endV = 0.4 + (i % 5) * 0.05;
    const t0 = performance.now();
    try {
      await backend.touch('down', 0, 0.3, 0.4, source);
      for (let step = 1; step <= 8; step++) {
        await sleep(8);
        await backend.touch('move', 0, 0.3 + step * 0.05, endV, source);
      }
      await backend.touch(i % 2 ? 'cancel' : 'up', 0, 0.7, endV, source);
      ms.push(performance.now() - t0);
    } catch (error) {
      failures.push(`${i}: ${error.message}`);
      continue;
    }
    const up = await log.next(start, (l) => l.kind === 'touch' && l.words[0] === 'up', 1_000);
    const seen = log.lines.slice(start).filter((l) => l.kind === 'touch');
    const phases = seen.map((l) => l.words[0]).join(',');
    const offBy = up
      ? Math.max(Math.abs(up.words[1] - 0.7 * 402), Math.abs(up.words[2] - endV * 874))
      : Number.NaN;
    // UIKit delivers at most one move per display frame, so 8 moves arrive merged into fewer.
    if (!/^down,move,move,(move,)*up$/.test(phases) || !(offBy <= 1)) {
      failures.push(`${i}: device saw ${phases || 'nothing'}, up off by ${round(offBy)} pt`);
    }
  }
  const phases = log.lines.slice(from).map((l) => l.words[0]);
  gate('ios.100DragCancelGestures<=2%', failures.length <= count * 0.02, {
    failureRatePct: (failures.length / count) * 100,
    failures: failures.slice(0, 5),
    gestureP50Ms: percentile(ms, 50),
    gestureP95Ms: percentile(ms, 95),
    downs: phases.filter((p) => p === 'down').length,
    ups: phases.filter((p) => p === 'up').length,
  });
}

async function iosRefusals() {
  const start = { controlId: 'canary-ios', ...iosDevice };
  const started = await handleDeviceRpc(M.start, start);
  const send = (generations) =>
    refusalCode(
      handleDeviceRpc(M.input, {
        controlId: 'canary-ios',
        ...generations,
        event: { type: 'touch', phase: 'down', pointerId: 0, u: 0.5, v: 0.5 },
      }),
    );
  const noVideo = await send({ captureGeneration: 1, geometryGeneration: 0 });
  children.push(spawn(await buildDecoyWindow(work), [udid], { stdio: 'ignore' }));
  await sleep(1_500);
  const capture = {
    slotId: 'canary-ios',
    platform: 'ios',
    iosWindowName: udid,
    protocolVersion: 2,
  };
  const stream = await screen.startCapture(capture, { send: () => {}, bufferedAmount: () => 0 });
  const untrusted = await send({
    captureGeneration: stream.captureGen,
    geometryGeneration: stream.geomGen,
  });
  screen.stopCapture(capture);
  await handleDeviceRpc(M.stop, { controlId: 'canary-ios' });
  gate(
    'ios.untrustedGeometryRefused',
    [noVideo, untrusted].every((c) => c === 'GEOMETRY_UNTRUSTED'),
    {
      noVideo,
      untrustedStream: untrusted,
      streamGeometryTrusted: stream.geometryTrusted,
      started,
    },
  );
}

async function iosLane(app) {
  await run('xcrun', ['simctl', 'install', udid, app]);
  const launch = ['simctl', 'launch', '--console-pty', '--terminate-running-process', udid, APP];
  const log = new ProbeLog('xcrun', launch);
  await log.layout(false);
  await sleep(500);
  const backend = await IdbInputBackend.open(udid);
  const source = { width: 402, height: 874, captureGen: 1, geomGen: 1, geometryTrusted: true };
  const tap = async (u, v) => {
    await backend.touch('down', 0, u, v, source);
    await sleep(30);
    await backend.touch('up', 0, u, v, source);
  };
  try {
    const accuracy = { portrait: await tapCorners(log, await log.layout(false), IOS_CORNERS, tap) };
    for (const orientation of ['landscape-left', 'landscape-right']) {
      // Through portrait: turning from one landscape to the other lays out nothing new.
      await iosTool({ tool: 'rotate', orientation: 'portrait' });
      await log.layout(false);
      await iosTool({ tool: 'rotate', orientation });
      Object.assign(source, { width: 874, height: 402, geomGen: source.geomGen + 1 });
      accuracy[orientation] = await tapCorners(log, await log.layout(true), IOS_CORNERS, tap);
    }
    gate(
      'ios.cornerAccuracy<=1pt',
      Object.values(accuracy).every((c) => c.worst <= 1),
      accuracy,
    );
    await iosTool({ tool: 'rotate', orientation: 'portrait' });
    Object.assign(source, { width: 402, height: 874, geomGen: source.geomGen + 1 });
    await log.layout(false);
    const from = log.lines.length;
    await backend.text('aB?');
    await log.next(from, (l) => l.kind === 'key' && l.words[0] === '63');
    const typed = log.lines.slice(from).filter((l) => l.kind === 'key' && Number(l.words[0]) > 32);
    const text = String.fromCharCode(...typed.map((l) => Number(l.words[0])));
    gate('ios.text', text === 'aB?', { text });
    await iosGestures(log, backend, source);
  } finally {
    await iosTool({ tool: 'rotate', orientation: 'portrait' });
    await backend.close();
  }
  await iosRefusals();
}

// ─── Android ───

const adb = (...argv) => run('adb', ['-s', serial, ...argv]);
const androidDevice = { platform: 'android', identity: { key: 'adb_serial', value: serial } };
const androidTool = (action) => handleDeviceRpc(M.tool, { ...androidDevice, action });

/** Keyframe latency of RESET_VIDEO, asked 1 s after the last keyframe so a periodic one (2 s) cannot pass for it. */
async function resetVideoLatency(stream) {
  const ms = [];
  for (let i = 0; i < 8; i++) {
    const last = stream.frames.findLast((f) => f.keyFrame);
    await sleep(Math.max(0, last.atMs + 1_000 - performance.now()));
    const from = stream.frames.length;
    const t0 = performance.now();
    const { supported } = screen.requestCaptureIdr({
      slotId: 'canary-android',
      platform: 'android',
    });
    if (!supported) throw new Error('an interactive source refused a keyframe request');
    const key = await stream.next(from, (f) => f.keyFrame, 900);
    ms.push(key ? key.atMs - t0 : 900);
  }
  const p95 = percentile(ms, 95);
  gate('android.resetVideoKeyframe<=300ms', p95 <= 300, { p50Ms: percentile(ms, 50), p95Ms: p95 });
}

/** Every tap flips the whole screen between black and white; the decoded stream shows when. */
async function tapToFrame(stream) {
  const first = stream.frames.findLastIndex((f) => f.keyFrame);
  const taps = [];
  for (let i = 0; i < 30; i++) {
    taps.push(performance.now());
    await stream.touch('down', 0.5, 0.5);
    await stream.touch('up', 0.5, 0.5);
    await sleep(500);
  }
  const frames = stream.frames.slice(first);
  const luma = await frameLuma(work, frames);
  if (luma.length !== frames.length) {
    throw new Error(`ffmpeg decoded ${luma.length} of ${frames.length} frames`);
  }
  const ms = [];
  for (const at of taps) {
    const index = frames.findIndex((f) => f.atMs >= at);
    const before = luma[index - 1];
    const changed = frames.findIndex((f, i) => i >= index && Math.abs(luma[i] - before) > 40);
    if (index > 0 && changed >= 0 && frames[changed].atMs < at + 1_000)
      ms.push(frames[changed].atMs - at);
  }
  gate('android.tapToFirstChangedFrame', ms.length === taps.length, {
    trials: taps.length,
    changed: ms.length,
    p50Ms: percentile(ms, 50),
    p95Ms: percentile(ms, 95),
  });
}

/** Whatever ends or invalidates a gesture must lift the finger on the device. */
async function androidRefusalsAndRelease(log, stream) {
  const lifted = async (from) =>
    // Rotating under a finger, Android itself may cancel the gesture before our release lands.
    (await log.next(from, (l) => l.kind === 'touch' && /^(up|cancel)$/.test(l.words[0]))) !== null;
  const { captureGen, geomGen } = stream.frames.at(-1);
  let from = log.lines.length;
  await stream.touch('down', 0.4, 0.4);
  const stale = await refusalCode(
    stream.touch('move', 0.5, 0.5, { captureGeneration: captureGen - 1 }),
  );
  const staleLifted = await lifted(from);
  const staleGeometry = await refusalCode(
    stream.touch('down', 0.5, 0.5, { geometryGeneration: geomGen + 1 }),
  );
  const foreign = await refusalCode(stream.touch('down', 0.5, 0.5, { controlId: 'someone-else' }));
  from = log.lines.length;
  await stream.touch('down', 0.4, 0.4);
  await androidTool({ tool: 'rotate', orientation: 'portrait' });
  await stream.next(stream.frames.length, (f) => f.geomGen !== geomGen);
  const rotationLifted = await lifted(from);
  gate(
    'android.staleGenerationRefused',
    [stale, staleGeometry].every((code) => code === 'STALE_DEVICE_GENERATION') &&
      foreign === 'CONTROL_NOT_HELD' &&
      staleLifted &&
      rotationLifted,
    { stale, staleGeometry, foreign, staleLifted, rotationLifted },
  );
  from = log.lines.length;
  await stream.touch('down', 0.4, 0.4);
  const t0 = performance.now();
  await handleDeviceRpc(M.stop, { controlId: 'canary-android' });
  const stopMs = round(performance.now() - t0);
  const stopLifted = await lifted(from);
  const last = stream.frames.at(-1).captureGen;
  const passive = await stream.next(stream.frames.length, (f) => f.captureGen !== last);
  const serverControls = async () =>
    (await adb('shell', 'ps -A -o ARGS'))
      .split('\n')
      .filter((line) => line.startsWith('app_process') && line.includes('scid='))
      .map((line) => /control=\w+/.exec(line)?.[0]);
  let controls = await serverControls();
  // The interactive server exits on its own once its sockets are closed.
  for (let i = 0; i < 20 && controls.length > 1; i++) {
    await sleep(250);
    controls = await serverControls();
  }
  gate(
    'android.stopReleasesAndGoesPassive',
    stopLifted && passive && controls.join() === 'control=false',
    {
      stopLifted,
      stopMs,
      servers: controls,
    },
  );
}

async function androidInputKinds(log, stream) {
  const from = log.lines.length;
  await stream.send({ type: 'text', text: 'aB?' });
  await stream.send({ type: 'scroll', u: 0.5, v: 0.5, dx: 0, dy: 100 });
  const scroll = await log.next(from, (l) => l.kind === 'scroll');
  await log.next(from, (l) => l.kind === 'key' && l.words[0] === '63');
  const keys = log.lines.slice(from).filter((l) => l.kind === 'key' && l.words[0] !== '0');
  const text = String.fromCharCode(...keys.map((l) => Number(l.words[0])));
  gate('android.textAndScroll', text === 'aB?' && Number(scroll?.words[0]) < 0, {
    text,
    vscroll: scroll?.words[0],
  });
}

async function androidLane(apk) {
  const settings = [
    'system accelerometer_rotation',
    'system user_rotation',
    // Its first-use hint would cover the top of the full-screen probe.
    'secure immersive_mode_confirmations',
    // A "System UI isn't responding" dialog on a loaded host would cover the probe too.
    'global hide_error_dialogs',
  ];
  const original = [];
  for (const key of settings) original.push((await adb('shell', `settings get ${key}`)).trim());
  const stream = new AndroidStream(serial, { ...screen, handleDeviceRpc, decodeNodeFrameV2 });
  try {
    const quiet = 'secure immersive_mode_confirmations confirmed; settings put global';
    await adb('shell', `settings put ${quiet} hide_error_dialogs 1; pm uninstall ${APP} || true`);
    await androidTool({ tool: 'rotate', orientation: 'portrait' });
    const { sha256 } = await androidTool({ tool: 'digest-build', path: apk });
    const artifact = { path: apk, sha256 };
    const install = await androidTool({ tool: 'install-build', artifact });
    const wrongPin = { tool: 'install-build', artifact: { path: apk, sha256: '0'.repeat(64) } };
    const refused = await refusalCode(androidTool(wrongPin));
    gate('android.sealedInstall', install.ok && refused === 'SEALED_ARTIFACT_REQUIRED', {
      refused,
    });
    const log = new ProbeLog('adb', [
      '-s',
      serial,
      'logcat',
      '-T',
      '1',
      '-v',
      'raw',
      '-s',
      'FsInputProbe',
    ]);
    await adb('shell', 'am', 'start', '-W', '-n', `${APP}/.P`);
    const portrait = await log.layout(false);
    // Touches during the launch animation do not reach the new window.
    await sleep(2_000);
    await stream.start();
    const passive = await stream.next(0, (f) => f.keyFrame);
    const t0 = performance.now();
    const started = await handleDeviceRpc(M.start, {
      controlId: 'canary-android',
      ...androidDevice,
    });
    const first = await stream.next(0, (f) => f.captureGen !== passive.captureGen);
    report.androidTakeControl = { ...started, firstFrameMs: round(first.atMs - t0) };
    const tap = async (u, v) => {
      await stream.touch('down', u, v);
      await stream.touch('up', u, v);
    };
    const accuracy = { portrait: await tapCorners(log, portrait, ANDROID_CORNERS, tap) };
    await androidInputKinds(log, stream);
    await tapToFrame(stream);
    await resetVideoLatency(stream);
    const before = stream.frames.at(-1).geomGen;
    await androidTool({ tool: 'rotate', orientation: 'landscape-left' });
    await stream.next(0, (f) => f.width > f.height && f.geomGen !== before);
    accuracy.landscape = await tapCorners(log, await log.layout(true), ANDROID_CORNERS, tap);
    // A tap addresses a whole video pixel, which covers several display pixels, plus rounding.
    const { width, height } = stream.frames.at(-1);
    const allowedPx = round(
      Math.max(portrait.width, portrait.height) / Math.max(width, height) + 1,
    );
    gate(
      'android.cornerAccuracy<=1videoPixel',
      Object.values(accuracy).every((c) => c.worst <= allowedPx),
      { allowedPx, video: `${width}x${height}`, ...accuracy },
    );
    await androidRefusalsAndRelease(log, stream);
  } finally {
    await stopAllDeviceControl();
    screen.stopCapture(stream.config);
    for (const [i, key] of settings.entries()) {
      const restore = ['', 'null'].includes(original[i])
        ? `delete ${key}`
        : `put ${key} ${original[i]}`;
      await adb('shell', `settings ${restore}`);
    }
    await adb('shell', `pm uninstall ${APP}`);
  }
}

// ─── run ───

async function leftovers() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const forwards = serial ? await run('adb', ['forward', '--list']) : '';
    const owned = forwards
      .split('\n')
      .filter((l) => l.startsWith(`${serial} `) && l.includes('scrcpy_'));
    const processes = await run('ps', ['-Ao', 'args=']);
    const companions = processes.split('\n').filter((l) => l.includes(`${work}/home/idb/`));
    if (owned.length + companions.length === 0) return [];
    if (attempt === 19) return [...owned, ...companions];
    await sleep(250);
  }
}

async function lane(name, build, body) {
  try {
    const app = await build;
    const t0 = performance.now();
    await body(app);
    report[`${name}LaneMs`] = Math.round(performance.now() - t0);
  } catch (error) {
    gate(`${name}.completed`, false, { error: error.stack });
  }
}

async function abort(reason) {
  console.error(`device-input-canary: ${reason}`);
  await stopAllDeviceControl();
  for (const child of children) child.kill('SIGKILL');
  process.exit(1);
}
const deadline = setTimeout(() => void abort('170 s deadline'), 170_000);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void abort(signal));
const t0 = performance.now();
try {
  const builds = [serial && buildAndroidProbe(work), udid && buildIosProbe(work)];
  await Promise.allSettled(builds);
  if (serial) await lane('android', builds[0], androidLane);
  if (udid) await lane('ios', builds[1], iosLane);
} finally {
  await stopAllDeviceControl();
  screen.stopAllCaptures();
  for (const child of children) child.kill('SIGKILL');
  if (udid) await run('xcrun', ['simctl', 'uninstall', udid, APP]);
  const left = await leftovers();
  gate('cleanup', left.length === 0, { left });
  rmSync(work, { recursive: true, force: true });
  clearTimeout(deadline);
}
report.totalMs = Math.round(performance.now() - t0);
report.pass = Object.values(report.gates).every((entry) => entry.pass);
const text = JSON.stringify(report, null, 2);
if (args.out) writeFileSync(args.out, `${text}\n`);
console.log(text);
process.exit(report.pass ? 0 : 1);
