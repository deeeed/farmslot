#!/usr/bin/env node
// device-stream-bench.mjs — ADR-081 Phase 1 streaming benchmark (real runtime, no mocks).
//
// iOS/macOS lane: builds a throwaway animated + static AppKit window it owns, captures them through
// the real node capture owner + capture-helper v2, fans frames through the real gateway per-viewer
// delivery, and measures focus FPS, warm late-join TTFF (animated + static), geometry change
// ("rotation") reconfiguration, slow-viewer isolation and a concurrent recording's decodability.
// Android lane (opt-in `--android-serial <emulator-serial>`): passive scrcpy-server source, cold
// TTFF, warm late join through the gateway GOP replay, rotation via `user_rotation`, and a soak.
//
// Usage: node scripts/runner-validation/device-stream-bench.mjs [--ios] [--android-serial S]
//          [--soak-min N] [--out report.json] [--helper /path/to/capture-helper]
// Never point --android-serial at a pool/slot device.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { tsImport } from 'tsx/esm/api';

const { values: args } = parseArgs({
  options: {
    ios: { type: 'boolean', default: false },
    'android-serial': { type: 'string' },
    'soak-min': { type: 'string', default: '0' },
    out: { type: 'string' },
    helper: { type: 'string' },
  },
});
const runIos = args.ios || !args['android-serial'];
// Bench the checkout's helper build (or --helper), never an inherited older global binary.
process.env.CAPTURE_HELPER_PATH =
  args.helper ??
  fileURLToPath(new URL('../../packages/capture-helper/native/capture-helper', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'device-stream-bench-'));
const P = await tsImport('./lib/device-stream-pipeline.mts', import.meta.url);
const { sleep, nowMs } = P;
const report = { startedAt: new Date().toISOString(), gates: {} };
const children = [];

function gate(name, pass, detail) {
  report.gates[name] = { pass: Boolean(pass), ...detail };
}

const ANIM_SWIFT = `
import AppKit
let animate = !CommandLine.arguments.contains("--static")
final class V: NSView {
  var phase = 0.0
  override func draw(_ r: NSRect) {
    NSColor(hue: CGFloat(phase.truncatingRemainder(dividingBy: 1)), saturation: 0.7, brightness: 0.9, alpha: 1).setFill()
    bounds.fill()
    NSColor.white.setFill()
    NSRect(x: (sin(phase * 6.283) * 0.5 + 0.5) * Double(bounds.width - 80), y: 60, width: 80, height: 80).fill()
  }
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let w = NSWindow(contentRect: NSRect(x: animate ? 40 : 720, y: 80, width: 560, height: 900), styleMask: [.titled], backing: .buffered, defer: false)
w.title = animate ? "device-stream-bench-anim" : "device-stream-bench-static"
let v = V(frame: w.contentLayoutRect)
w.contentView = v
w.orderFrontRegardless()
signal(SIGUSR1, SIG_IGN)
let rot = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
rot.setEventHandler { let f = w.frame; w.setContentSize(NSSize(width: f.height - 28, height: f.width + 28)) }
rot.resume()
if animate {
  let t = Timer(timeInterval: 1.0 / 120.0, repeats: true) { _ in v.phase += 1.0 / 120.0; v.needsDisplay = true }
  RunLoop.main.add(t, forMode: .common)
}
app.run()
`;

function buildWindowApp() {
  const src = join(work, 'anim.swift');
  writeFileSync(src, ANIM_SWIFT);
  execFileSync('swiftc', ['-O', src, '-o', join(work, 'anim')], { stdio: 'inherit' });
  return join(work, 'anim');
}

function spawnWindow(bin, extra = []) {
  const child = spawn(bin, extra, { stdio: 'ignore' });
  children.push(child);
  return child;
}

async function lateJoins(source, label, count) {
  const ttffs = [];
  for (let i = 0; i < count; i++) {
    const viewer = source.addViewer(`${label}-late-${i}`, 'grid');
    const ms = await P.firstKeyframeMs(viewer, 3000);
    if (ms !== null) ttffs.push(ms);
    await sleep(350);
  }
  return {
    joins: count,
    keyframed: ttffs.length,
    p50Ms: Math.round(P.percentile(ttffs, 50)),
    p95Ms: Math.round(P.percentile(ttffs, 95)),
    maxMs: Math.round(Math.max(...ttffs)),
  };
}

async function iosLane() {
  const bin = buildWindowApp();
  const anim = spawnWindow(bin);
  const still = spawnWindow(bin, ['--static']);
  await sleep(1500);

  const source = await P.startBenchSource({
    slotId: 'bench-anim',
    platform: 'ios',
    tier: 'focus',
    targetPid: anim.pid,
  });
  const a = source.addViewer('A', 'focus');
  const recPath = join(work, 'recording.h264');
  await P.screen.startMacOsRecording({
    recordingId: 'bench-rec',
    outputPath: recPath,
    targetPid: anim.pid,
    maxFps: 60,
  });
  await sleep(1500);
  let t0 = nowMs();
  await sleep(5000);
  const focusFps = P.fpsBetween(a, t0, nowMs());
  // Delivered (not presented) FPS: arrivals at an in-process viewer socket, no decode/paint.
  gate('ios.focusDeliveredFps>=55', focusFps >= 55, { fps: Number(focusFps.toFixed(1)) });

  const animatedJoin = await lateJoins(source, 'anim', 8);
  gate(
    'ios.lateJoinAnimated<=150ms',
    animatedJoin.p95Ms <= 150 && animatedJoin.keyframed === 8,
    animatedJoin,
  );

  // Slow viewer B: its socket stays congested for 1.5 s; A must keep its rate.
  const b = source.addViewer('B', 'focus');
  await sleep(800);
  const before = P.fpsBetween(a, nowMs() - 800, nowMs());
  b.bufferedAmount = 512 * 1024;
  t0 = nowMs();
  await sleep(1500);
  const during = P.fpsBetween(a, t0, nowMs());
  const bDuring = b.frames.filter((f) => f.atMs >= t0).length;
  b.bufferedAmount = 0;
  const cleared = nowMs();
  await sleep(1200);
  const recovered = b.frames.find((f) => f.atMs >= cleared);
  gate(
    'ios.slowViewerIsolation',
    during >= before * 0.9 && bDuring === 0 && recovered?.keyFrame && recovered?.discontinuity,
    {
      aFpsBefore: Number(before.toFixed(1)),
      aFpsDuring: Number(during.toFixed(1)),
      bFramesWhileCongested: bDuring,
      bRecovery: recovered
        ? {
            keyFrame: recovered.keyFrame,
            discontinuity: recovered.discontinuity,
            ms: Math.round(recovered.atMs - cleared),
          }
        : null,
    },
  );

  // "Rotation": swap the window aspect; expect a new geometry generation with new dims on a keyframe.
  const geomBefore = a.frames.at(-1);
  process.kill(anim.pid, 'SIGUSR1');
  await sleep(2500);
  const rotatedKey = a.frames.find(
    (f) => f.atMs > (geomBefore?.atMs ?? 0) && f.geomGen !== geomBefore?.geomGen,
  );
  const aDecode = P.decodeCheck(a.frames, join(work, 'viewer-a.h264'));
  gate('ios.rotationReconfigure', rotatedKey?.keyFrame && aDecode.errors === 'none', {
    before: geomBefore ? `${geomBefore.width}x${geomBefore.height} g${geomBefore.geomGen}` : null,
    after: rotatedKey
      ? `${rotatedKey.width}x${rotatedKey.height} g${rotatedKey.geomGen} key=${rotatedKey.keyFrame}`
      : null,
    viewerDecode: aDecode,
  });

  P.screen.stopMacOsRecording('bench-rec');
  await sleep(400);
  const rec = { bytes: statSync(recPath).size, ...P.decodeFile(recPath) };
  gate('ios.recordingDecodesClean', rec.errors === 'none' && rec.decodedFrames > 0, rec);
  source.stop();

  const stillSource = await P.startBenchSource({
    slotId: 'bench-static',
    platform: 'ios',
    tier: 'grid',
    targetPid: still.pid,
  });
  stillSource.addViewer('S0', 'grid');
  await sleep(2500);
  const staticJoin = await lateJoins(stillSource, 'static', 8);
  gate(
    'ios.lateJoinStatic<=150ms',
    staticJoin.p95Ms <= 150 && staticJoin.keyframed === 8,
    staticJoin,
  );
  stillSource.stop();
}

function adb(serial, ...rest) {
  return execFileSync('adb', ['-s', serial, ...rest], { encoding: 'utf8' }).trim();
}

function readSystemSetting(serial, key) {
  return adb(serial, 'shell', 'settings', 'get', 'system', key);
}

function restoreSystemSetting(serial, key, value) {
  // `settings get` prints `null` for a key that was never set: delete it to restore that state.
  if (value === 'null') adb(serial, 'shell', 'settings', 'delete', 'system', key);
  else adb(serial, 'shell', 'settings', 'put', 'system', key, value);
}

async function androidLane(serial, soakMin) {
  const original = {
    accelerometer_rotation: readSystemSetting(serial, 'accelerometer_rotation'),
    user_rotation: readSystemSetting(serial, 'user_rotation'),
  };
  let animate = null;
  try {
    animate = await androidLaneRun(serial, soakMin, (timer) => {
      animate = timer;
    });
  } finally {
    if (animate) clearInterval(animate);
    for (const [key, value] of Object.entries(original)) restoreSystemSetting(serial, key, value);
  }
}

async function androidLaneRun(serial, soakMin, onAnimate) {
  adb(serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0');
  adb(serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '0');
  const tStart = nowMs();
  const source = await P.startBenchSource({
    slotId: 'bench-android',
    platform: 'android',
    tier: 'focus',
    androidSerial: serial,
  });
  const first = source.addViewer('A', 'focus');
  const cold = await P.firstKeyframeMs(first, 20000);
  report.androidColdTtffMs = cold === null ? null : Math.round(cold + (first.joinedAtMs - tStart));
  // Async swipes: a failure (device unplugged) is recorded and fails the lane through its
  // awaited path, so the finally block still restores the rotation settings.
  const animate = setInterval(() => {
    execFile(
      'adb',
      ['-s', serial, 'shell', 'input', 'swipe', '540', '1600', '540', '600', '120'],
      (err) => {
        if (err) report.androidSwipeError ??= err.message;
      },
    );
  }, 400);
  onAnimate(animate);
  await sleep(3000);
  let t0 = nowMs();
  await sleep(10000);
  report.androidFocusFps = Number(P.fpsBetween(first, t0, nowMs()).toFixed(1));

  const warm = await lateJoins(source, 'android', 5);
  const lastLate = source.viewers.at(-1);
  const lateDecode = P.decodeCheck(lastLate.frames, join(work, 'android-late.h264'));
  gate(
    'android.warmJoin<=2000ms',
    warm.maxMs <= 2000 && warm.keyframed === 5 && lateDecode.errors === 'none',
    { ...warm, idrSupported: source.idrSupported, lateDecode },
  );

  const geomBefore = first.frames.at(-1);
  adb(serial, 'shell', 'settings', 'put', 'system', 'user_rotation', '1');
  await sleep(4000);
  const rotated = first.frames.find(
    (f) => f.atMs > geomBefore.atMs && f.geomGen !== geomBefore.geomGen,
  );
  const decode = P.decodeCheck(first.frames, join(work, 'android-a.h264'));
  gate('android.rotationReconfigure', rotated?.keyFrame && decode.errors === 'none', {
    before: `${geomBefore.width}x${geomBefore.height} g${geomBefore.geomGen}`,
    after: rotated ? `${rotated.width}x${rotated.height} g${rotated.geomGen}` : null,
    decode,
  });

  if (soakMin > 0) {
    const gensBefore = source.captureGens.size;
    t0 = nowMs();
    const framesBefore = first.frames.length;
    await sleep(soakMin * 60_000);
    gate(`android.soak${soakMin}min`, source.captureGens.size === gensBefore, {
      restarts: source.captureGens.size - gensBefore,
      frames: first.frames.length - framesBefore,
      minutes: Number(((nowMs() - t0) / 60_000).toFixed(2)),
    });
  }
  source.stop();
  return animate;
}

try {
  if (runIos) await iosLane();
  if (args['android-serial']) await androidLane(args['android-serial'], Number(args['soak-min']));
} finally {
  P.screen.stopAllCaptures();
  for (const child of children) child.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
}
report.pass = !report.androidSwipeError && Object.values(report.gates).every((g) => g.pass);
const text = JSON.stringify(report, null, 2);
if (args.out) writeFileSync(args.out, `${text}\n`);
console.log(text);
await sleep(300);
process.exit(report.pass ? 0 : 1);
