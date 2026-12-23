import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';

import { decodeNodeFrame } from '@farmslot/capabilities/screen-frame';
import { decodeNodeFrameV2 } from '@farmslot/protocol';

import { untrustedPicture } from './device-control.js';
import {
  getMacOsCaptureOwnerStatus,
  HEADLESS_BROWSER_CAPTURE_ERROR,
  requestCaptureIdr,
  resolveAdbBinary,
  setScreenCaptureHooksForTests,
  startCapture,
  startMacOsProbe,
  startMacOsRecording,
  stopAllCaptures,
  stopCapture,
  stopMacOsProbe,
  stopMacOsRecording,
} from './screen.js';
import type { AndroidVideoFrame } from './screen-android.js';
import { waitForRetiringCaptures } from './screen-helper-process.js';
import { parseHelperFrames } from './screen-helper-v2.js';
import { currentMachineCapture } from './screen-macos.js';
import type {
  CaptureChildProcess,
  IdrClock,
  SimulatorViewer,
  StreamTransport,
} from './screen-types.js';

class FakeCaptureHelper extends EventEmitter implements CaptureChildProcess {
  pid: number | undefined;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly commands: string[] = [];
  spawnArgs: string[] = [];
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  ignoreSigterm = false;
  ignoreSigkill = false;
  failSigterm = false;
  autoExitOnSigterm = true;

  private stdinBuf = '';

  constructor(pid: number | undefined) {
    super();
    this.pid = pid;
    this.stdin.on('data', (chunk: Buffer) => {
      this.stdinBuf += chunk.toString();
      const lines = this.stdinBuf.split('\n');
      this.stdinBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.length > 0) this.commands.push(line);
      }
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (this.exitCode !== null || this.signalCode !== null) return false;
    if (signal === 'SIGTERM' && this.failSigterm) {
      return false;
    }
    if (signal === 'SIGKILL') {
      if (!this.ignoreSigkill) {
        setImmediate(() => this.finish(null, 'SIGKILL'));
      }
      return true;
    }
    if (signal === 'SIGTERM' && !this.ignoreSigterm && this.autoExitOnSigterm) {
      setImmediate(() => this.finish(null, 'SIGTERM'));
      return true;
    }
    return true;
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stderr.end();
  }

  emitStderrJson(payload: Record<string, unknown>): void {
    this.stderr.write(`${JSON.stringify(payload)}\n`);
  }

  emitFramedVideoV2(
    windowIndex: number,
    payload: Uint8Array,
    meta: {
      key?: boolean;
      gen: number;
      geomGen?: number;
      trusted?: boolean;
      ptsUs?: number;
      discontinuity?: boolean;
    },
  ): void {
    const header = Buffer.alloc(18);
    header.writeUInt32BE(payload.length, 0);
    header[4] =
      (meta.key ? 1 : 0) | (meta.discontinuity ? 2 : 0) | (meta.trusted === false ? 0 : 4);
    header[5] = windowIndex;
    header.writeUInt16BE(meta.gen, 6);
    header.writeUInt16BE(meta.geomGen ?? 0, 8);
    header.writeBigUInt64BE(BigInt(meta.ptsUs ?? 1_000), 10);
    this.stdout.write(Buffer.concat([header, Buffer.from(payload)]));
  }

  jsonCommands(): Array<Record<string, unknown>> {
    return this.commands.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  emitFramedVideo(windowIndex: number, payload: Uint8Array, keyFrame = true): void {
    const header = Buffer.alloc(6);
    header.writeUInt32BE(payload.length, 0);
    header[4] = keyFrame ? 1 : 0;
    header[5] = windowIndex;
    this.stdout.write(Buffer.concat([header, Buffer.from(payload)]));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Manually advanced IDR clock: coalescing windows elapse only when a test says so. */
function manualClock() {
  let nowMs = 0;
  const timers = new Set<{ at: number; fn: () => void }>();
  const clock: IdrClock = {
    now: () => nowMs,
    schedule: (fn, ms) => {
      const timer = { at: nowMs + ms, fn };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  };
  const advance = (ms: number) => {
    nowMs += ms;
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at > nowMs) continue;
      timers.delete(timer);
      timer.fn();
    }
  };
  return { clock, advance };
}

/** Lets queued stream events (fake helper stdin/stdout) deliver; not a timed wait. */
const flushIo = () => new Promise<void>((resolve) => setImmediate(resolve));

const noopTransport: StreamTransport = { send: () => {}, bufferedAmount: () => 0 };

function collect(frames: Uint8Array[], bufferedAmount = () => 0): StreamTransport {
  return { send: (frame) => frames.push(frame), bufferedAmount };
}

async function waitForProc(procs: FakeCaptureHelper[], index: number): Promise<FakeCaptureHelper> {
  for (let i = 0; i < 100; i += 1) {
    if (procs[index]) return procs[index]!;
    await sleep(5);
  }
  throw new Error(`timed out waiting for fake helper #${index}`);
}

async function waitForCommands(proc: FakeCaptureHelper, count: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (proc.commands.length >= count) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${count} commands (got ${proc.commands.length})`);
}

const LEGACY_VIEWER: SimulatorViewer = {
  kind: 'simulator',
  appName: 'Simulator',
  appPath: '/Xcode.app/Contents/Developer/Applications/Simulator.app',
};

function setupFakeHelper(
  t: test.TestContext,
  options?: {
    ensureLiveBrowserPid?: (config: Parameters<typeof startCapture>[0]) => Promise<number>;
    execCommand?: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;
    findBootedSimulatorUdid?: (name: string) => Promise<string | null>;
    openSimulatorApp?: (udid: string) => Promise<void>;
    /** Resolve the viewer from the selected Xcode instead of assuming Simulator.app. */
    realViewer?: boolean;
    isHeadlessBrowserProcess?: (pid: number) => Promise<boolean>;
    simulatorGuiWaitMs?: number;
    killGraceMs?: number;
    postKillGraceMs?: number;
    waitTimeoutMs?: number;
    helloTimeoutMs?: number;
    idrClock?: IdrClock;
    /** Speak protocol v2 (emit `hello`); default emulates an old helper that rejects the flag. */
    v2?: boolean;
    configureProc?: (proc: FakeCaptureHelper, spawnIndex: number) => void;
  },
) {
  const procs: FakeCaptureHelper[] = [];
  const rejectedV2: FakeCaptureHelper[] = [];
  let nextPid = 41_000;

  setScreenCaptureHooksForTests({
    captureHelperPath: () => '/fake/capture-helper',
    ...(options?.execCommand ? { execCommand: options.execCommand } : {}),
    ...(options?.findBootedSimulatorUdid
      ? { findBootedSimulatorUdid: options.findBootedSimulatorUdid }
      : options?.execCommand
        ? {}
        : { findBootedSimulatorUdid: async () => null }),
    ...(options?.openSimulatorApp
      ? { openSimulatorApp: options.openSimulatorApp }
      : options?.execCommand
        ? {}
        : { openSimulatorApp: async () => {} }),
    ...(options?.realViewer ? {} : { resolveSimulatorViewer: async () => LEGACY_VIEWER }),
    isHeadlessBrowserProcess: options?.isHeadlessBrowserProcess ?? (async () => false),
    simulatorGuiWaitMs: options?.simulatorGuiWaitMs ?? 10,
    killGraceMs: options?.killGraceMs ?? 50,
    postKillGraceMs: options?.postKillGraceMs ?? 50,
    waitTimeoutMs: options?.waitTimeoutMs ?? 500,
    helloTimeoutMs: options?.helloTimeoutMs ?? 200,
    ...(options?.idrClock ? { idrClock: options.idrClock } : {}),
    ...(options?.ensureLiveBrowserPid
      ? { ensureLiveBrowserPid: options.ensureLiveBrowserPid }
      : {}),
    spawn: (_command, args) => {
      const proc = new FakeCaptureHelper(++nextPid);
      if (args.includes('--protocol-version')) {
        if (!options?.v2) {
          // An old helper exits with a usage error on the unknown flag.
          rejectedV2.push(proc);
          setImmediate(() => proc.finish(1));
          return proc;
        }
        setImmediate(() => proc.emitStderrJson({ type: 'hello', protocolVersion: 2 }));
      }
      proc.spawnArgs = [...args];
      const index = procs.length;
      procs.push(proc);
      options?.configureProc?.(proc, index);
      return proc;
    },
  });

  t.after(async () => {
    stopAllCaptures();
    for (const proc of procs) {
      proc.finish(0, 'SIGKILL');
    }
    setScreenCaptureHooksForTests();
    await sleep(5);
  });

  return { procs, rejectedV2 };
}

test('add_failed terminates idle capture-helper instead of leaking it', async (t) => {
  const { procs } = setupFakeHelper(t);

  const startPromise = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );

  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  assert.equal(procs.length, 1);
  assert.deepEqual(proc.commands, ['+match Simulator\tmm-1']);

  proc.emitStderrJson({ type: 'add_failed', error: 'no window matching mm-1 in Simulator' });

  await assert.rejects(startPromise, /no window matching mm-1 in Simulator/);
  assert.deepEqual(proc.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 0);
});

test('add_failed keeps capture-helper alive when another session is active or another add is queued', async (t) => {
  const { procs } = setupFakeHelper(t);

  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await first;

  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );
  await waitForCommands(proc, 2);
  proc.emitStderrJson({ type: 'add_failed', error: 'no window matching mm-2 in Simulator' });
  await assert.rejects(second, /no window matching mm-2 in Simulator/);

  assert.deepEqual(proc.signals, []);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, proc.pid);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);

  stopCapture({ slotId: 'mm-1', platform: 'ios' });
  assert.deepEqual(proc.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Now verify queued adds drain before stopping on add_failed.
  const q1 = startCapture(
    { slotId: 'mm-a', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-a' },
    noopTransport,
  );
  const q2 = startCapture(
    { slotId: 'mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    noopTransport,
  );
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  assert.equal(procs.length, 2);

  proc2.emitStderrJson({ type: 'add_failed', error: 'missing mm-a' });
  await assert.rejects(q1, /missing mm-a/);
  assert.deepEqual(proc2.signals, []);
  await waitForCommands(proc2, 2);
  assert.deepEqual(proc2.commands, ['+match Simulator\tmm-a', '+match Simulator\tmm-b']);

  proc2.emitStderrJson({ type: 'add_failed', error: 'missing mm-b' });
  await assert.rejects(q2, /missing mm-b/);
  assert.deepEqual(proc2.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('removed event terminates idle capture-helper when last window closes', async (t) => {
  const { procs } = setupFakeHelper(t);

  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await first;

  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );
  await waitForCommands(proc, 2);
  proc.emitStderrJson({ type: 'added', index: 1, width: 390, height: 844 });
  await second;

  // Closing window 0 leaves window 1 active — helper must stay alive.
  proc.emitStderrJson({ type: 'removed', index: 0 });
  assert.deepEqual(proc.signals, []);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);

  // Closing window 1 leaves zero sessions — helper must be terminated.
  proc.emitStderrJson({ type: 'removed', index: 1 });
  assert.deepEqual(proc.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 0);
});

test(
  'recording writes every access unit from the first keyframe and closes the file on removed',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { procs } = setupFakeHelper(t);
    const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-screen-rec-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'out.h264');

    const recPromise = startMacOsRecording({
      recordingId: 'rec-1',
      outputPath: outPath,
      windowName: 'mm-1',
      appName: 'Simulator',
      maxFps: 50,
    });

    const proc = await waitForProc(procs, 0);
    await waitForCommands(proc, 1);
    proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
    await recPromise;

    // A delta before the first keyframe cannot be decoded and is never written.
    proc.emitFramedVideo(0, new Uint8Array([0, 0, 0, 1, 0x41, 0x01]), false);
    proc.emitFramedVideo(0, new Uint8Array([0, 0, 0, 1, 0x65, 0xaa]), true);
    proc.emitFramedVideo(0, new Uint8Array([0, 0, 0, 1, 0x41, 0x02]), false);
    proc.emitFramedVideo(0, new Uint8Array([0, 0, 0, 1, 0x41, 0x03]), false);
    await sleep(10);

    proc.emitStderrJson({ type: 'removed', index: 0 });
    assert.deepEqual(proc.signals, ['SIGTERM']);
    assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
    await sleep(20);
    assert.deepEqual(
      [...readFileSync(outPath)],
      [0, 0, 0, 1, 0x65, 0xaa, 0, 0, 0, 1, 0x41, 0x02, 0, 0, 0, 1, 0x41, 0x03],
    );
  },
);

test('addMacOsSink resolves live browser PID before spawning capture-helper', async (t) => {
  let pidLookups = 0;
  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => {
      pidLookups += 1;
      throw new Error('no live browser for slot=web-1');
    },
  });

  await assert.rejects(
    startCapture({ slotId: 'web-1', platform: 'web', browserPid: 999_999 }, noopTransport),
    /no live browser for slot=web-1/,
  );

  assert.equal(pidLookups, 1);
  assert.equal(procs.length, 0, 'capture-helper must not spawn when browser PID lookup fails');
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('addMacOsSink uses refreshed live browser PID for chrome-extension after resolving it', async (t) => {
  const events: string[] = [];
  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => {
      events.push('resolve-pid');
      return 55_123;
    },
    configureProc: () => {
      events.push('spawn');
    },
  });

  const startPromise = startCapture(
    { slotId: 'ext-1', platform: 'chrome-extension', browserPid: 11_111 },
    noopTransport,
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  assert.deepEqual(events, ['resolve-pid', 'spawn']);
  assert.equal(procs.length, 1);
  assert.deepEqual(proc.commands, ['+pid 55123']);

  proc.emitStderrJson({ type: 'added', index: 0, width: 1280, height: 800 });
  await startPromise;
  assert.equal(getMacOsCaptureOwnerStatus().sessions[0]?.targetKey, 'pid:55123');
});

test('stopAllCaptures cancels in-flight browser capture starts before spawning capture-helper', async (t) => {
  let resolvePid = (_pid: number) => {};
  const pidPromise = new Promise<number>((resolve) => {
    resolvePid = resolve;
  });

  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => pidPromise,
  });

  const staleStart = startCapture(
    { slotId: 'web-stale', platform: 'web', browserPid: 11_111 },
    noopTransport,
  );

  // Teardown occurs while browser PID resolution is still awaiting.
  stopAllCaptures();
  resolvePid(66_777);

  await assert.rejects(staleStart, /capture cancelled during teardown/);
  assert.equal(procs.length, 0, 'stale browser capture must not spawn after stopAllCaptures');
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Subsequent starts after stopAllCaptures proceed normally.
  const freshStart = startCapture(
    { slotId: 'mm-fresh', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-fresh' },
    noopTransport,
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await freshStart;
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, proc.pid);
});

test('node shutdown waits until a helper that ignores SIGTERM is killed after its grace', async (t) => {
  // The service manager no longer kills the node's process group, so shutdown owns this exit.
  const { procs } = setupFakeHelper(t, {
    configureProc: (proc) => {
      proc.ignoreSigterm = true;
    },
  });
  const capture = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await capture;

  // The kill timer is unref'd: in the daemon the open gateway socket keeps the loop alive.
  const gatewaySocket = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(gatewaySocket));
  stopAllCaptures();
  await waitForRetiringCaptures();
  assert.deepEqual(proc.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(proc.signalCode, 'SIGKILL', 'the helper has exited before the node does');
});

test('replacement capture waits for retiring capture-helper to exit before spawning', async (t) => {
  const { procs } = setupFakeHelper(t, {
    killGraceMs: 2_000,
    configureProc: (proc, idx) => {
      if (idx === 0) proc.autoExitOnSigterm = false;
    },
  });

  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'not ready yet' });
  await assert.rejects(first, /not ready yet/);
  assert.deepEqual(proc1.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Two rapid follow-up subscriptions arrive while proc1 has not exited yet.
  const second = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const secondProbe = startMacOsProbe({
    probeId: 'probe-1',
    appName: 'Simulator',
    windowName: 'mm-1',
  });

  await sleep(30);
  assert.equal(procs.length, 1, 'must not spawn replacement while retiring helper is still alive');

  // Once proc1 exits, exactly one replacement helper spawns and satisfies both callers.
  proc1.finish(0, 'SIGTERM');
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  assert.equal(procs.length, 2);
  assert.deepEqual(proc2.commands, ['+match Simulator\tmm-1']);

  proc2.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await second;
  await secondProbe;
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, proc2.pid);
  assert.equal(getMacOsCaptureOwnerStatus().sessions[0]?.sinks.length, 2);
});

test('concurrent starts with different tiers waiting on retiring helper share one replacement helper', async (t) => {
  const { procs } = setupFakeHelper(t, {
    killGraceMs: 2_000,
    configureProc: (proc, idx) => {
      if (idx === 0) proc.autoExitOnSigterm = false;
    },
  });

  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'not ready' });
  await assert.rejects(first, /not ready/);

  // Grid and focus callers wait on the same retiring helper; no per-config owners exist anymore.
  const startGrid = startCapture(
    {
      slotId: 'mm-15',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-15',
      maxFps: 15,
    },
    noopTransport,
  );
  const startFocus = startCapture(
    {
      slotId: 'mm-30',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-30',
      maxFps: 30,
    },
    noopTransport,
  );

  await sleep(20);
  assert.equal(procs.length, 1);
  proc1.finish(0, 'SIGTERM');

  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await waitForCommands(proc2, 2);
  proc2.emitStderrJson({ type: 'added', index: 1, width: 390, height: 844 });
  const [grid, focus] = await Promise.all([startGrid, startFocus]);
  assert.equal(procs.length, 2);
  assert.deepEqual(proc2.signals, []);
  assert.deepEqual(proc2.commands, ['+match Simulator\tmm-15', '+match Simulator\tmm-30']);
  // A v1 helper runs every window at grid; the focus request reports what it really gets.
  assert.equal(grid.effectiveTier, 'grid');
  assert.deepEqual([focus.requestedTier, focus.effectiveTier], ['focus', 'grid']);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 2);
});

test('unconfirmed retirement or failed signal blocks replacement spawns until exit is confirmed', async (t) => {
  const { procs } = setupFakeHelper(t, {
    killGraceMs: 30,
    postKillGraceMs: 30,
    configureProc: (proc, idx) => {
      if (idx === 0) {
        proc.ignoreSigterm = true;
        proc.ignoreSigkill = true;
      } else if (idx === 1) {
        proc.failSigterm = true;
      }
    },
  });

  // Case 1: helper ignores SIGTERM and never emits exit after SIGKILL.
  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(first, /no window/);

  const waiting = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );
  // Keep a referenced timer alive while awaiting because FakeCaptureHelper uses in-memory
  // streams and the production SIGTERM/SIGKILL timers are intentionally .unref()'d.
  const keepalive = setTimeout(() => {}, 2_000);
  try {
    await assert.rejects(waiting, /did not confirm exit after SIGKILL/);
  } finally {
    clearTimeout(keepalive);
  }
  assert.equal(procs.length, 1, 'must not spawn while prior helper exit is unconfirmed');

  // Subsequent start also fails explicitly until proc1 actually exits.
  await assert.rejects(
    startCapture(
      { slotId: 'mm-3', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-3' },
      noopTransport,
    ),
    /did not confirm exit after SIGKILL/,
  );
  assert.equal(procs.length, 1);

  // Once proc1 actually exits, spawning resumes.
  proc1.finish(null, 'SIGKILL');

  // Case 2: signaling fails on a live process -> waiting starts fail explicitly without spawning.
  const second = startCapture(
    { slotId: 'mm-4', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-4' },
    noopTransport,
  );
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(second, /no window/);

  await assert.rejects(
    startCapture(
      { slotId: 'mm-5', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-5' },
      noopTransport,
    ),
    /failed to signal retiring capture-helper/,
  );
  assert.equal(procs.length, 2);

  proc2.finish(null, 'SIGKILL');

  // Case 3: child 'error' on a live process (pid defined) does NOT mark exit confirmed.
  const third = startCapture(
    { slotId: 'mm-6', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-6' },
    noopTransport,
  );
  const proc3 = await waitForProc(procs, 2);
  await waitForCommands(proc3, 1);
  proc3.emit('error', new Error('kill EPERM'));
  await assert.rejects(third, /kill EPERM/);

  await assert.rejects(
    startCapture(
      { slotId: 'mm-7', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-7' },
      noopTransport,
    ),
    /kill EPERM/,
  );
  assert.equal(procs.length, 3, 'live errored helper must block replacement until exit fires');

  proc3.finish(1, null);
});

test('stopping a subscriber cancels its pending start during PID lookup or retirement wait', async (t) => {
  let resolvePid = (_pid: number) => {};
  const pidPromise = new Promise<number>((resolve) => {
    resolvePid = resolve;
  });

  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => pidPromise,
    killGraceMs: 2_000,
    configureProc: (proc, idx) => {
      if (idx === 0) proc.autoExitOnSigterm = false;
    },
  });

  // Cancel during browser PID lookup via stopCapture(slotId).
  const webStart = startCapture(
    { slotId: 'web-stop', platform: 'web', browserPid: 11_111 },
    noopTransport,
  );
  stopCapture('web-stop');
  resolvePid(77_888);
  await assert.rejects(webStart, /capture cancelled for web-stop:web/);
  assert.equal(procs.length, 0);

  // Cancel probe awaiting a retiring helper via stopMacOsProbe.
  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(first, /no window/);

  const probeStart = startMacOsProbe({
    probeId: 'probe-stop',
    appName: 'Simulator',
    windowName: 'mm-1',
  });
  stopMacOsProbe('probe-stop');
  proc1.finish(0, 'SIGTERM');

  await assert.rejects(probeStart, /capture cancelled for probe:probe-stop/);
  assert.equal(procs.length, 1, 'stopped probe must not spawn a replacement capture-helper');
});

test('stopping a subscriber while awaiting added skips sink attachment and stops idle helper', async (t) => {
  const { procs } = setupFakeHelper(t);

  // Case 1: sole primary add is stopped before `added` arrives -> window removed and helper stopped.
  const cancelledPrimary = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);

  stopCapture({ slotId: 'mm-1', platform: 'ios' });
  proc1.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });

  await assert.rejects(cancelledPrimary, /capture cancelled for mm-1:ios/);
  assert.deepEqual(proc1.commands, ['+match Simulator\tmm-1', '-0']);
  assert.deepEqual(proc1.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Case 2: dedupe-add waiter is stopped while primary remains active -> only primary attaches.
  const activePrimary = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );
  const cancelledDedupe = startMacOsProbe({
    probeId: 'probe-cancel',
    appName: 'Simulator',
    windowName: 'mm-2',
  });
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);

  stopMacOsProbe('probe-cancel');
  await assert.rejects(cancelledDedupe, /capture cancelled for probe:probe-cancel/);
  proc2.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await activePrimary;
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);
  assert.deepEqual(
    getMacOsCaptureOwnerStatus().sessions[0]?.sinks.map((sink) => sink.key),
    ['mm-2:ios#mm-2'],
  );

  // Case 3: primary add is stopped while a dedupe-add waiter remains active -> session stays alive for waiter.
  const stoppedPrimary = startCapture(
    { slotId: 'mm-3', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-3' },
    noopTransport,
  );
  const activeDedupe = startMacOsProbe({
    probeId: 'probe-keep',
    appName: 'Simulator',
    windowName: 'mm-3',
  });
  await waitForCommands(proc2, 2);

  stopCapture({ slotId: 'mm-3', platform: 'ios' });
  proc2.emitStderrJson({ type: 'added', index: 1, width: 390, height: 844 });
  await assert.rejects(stoppedPrimary, /capture cancelled for mm-3:ios/);
  await activeDedupe;

  const session3 = getMacOsCaptureOwnerStatus().sessions.find(
    (s) => s.targetKey === 'ios-window:Simulator:mm-3',
  );
  assert.ok(session3);
  assert.deepEqual(
    session3.sinks.map((sink) => sink.key),
    ['probe:probe-keep'],
  );
});

test('stdin error retires capture-helper and rejects pending, queued, and dedupe callers', async (t) => {
  const { procs } = setupFakeHelper(t, { waitTimeoutMs: 60_000 });

  const pendingA = startCapture(
    { slotId: 'mm-a', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-a' },
    noopTransport,
  );
  const dedupeA = startMacOsProbe({
    probeId: 'probe-a',
    appName: 'Simulator',
    windowName: 'mm-a',
  });
  const queuedB = startCapture(
    { slotId: 'mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    noopTransport,
  );

  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);

  const started = Date.now();
  proc.stdin.emit('error', new Error('write EPIPE'));

  await assert.rejects(pendingA, /write EPIPE/);
  await assert.rejects(dedupeA, /write EPIPE/);
  await assert.rejects(queuedB, /write EPIPE/);
  assert.ok(Date.now() - started < 2_000, 'callers must fail fast on stdin error');
  assert.deepEqual(proc.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('dedupe-add for queued target fails fast on add_failed and spawn error cleans up owner', async (t) => {
  const { procs } = setupFakeHelper(t, {
    waitTimeoutMs: 60_000,
    configureProc: (proc, idx) => {
      // Simulate real Node spawn ENOENT where child.pid is undefined.
      if (idx === 1) proc.pid = undefined;
    },
  });

  // Target A is pendingAdd; Target B is in addQueue; probe B dedupes against queued Target B.
  const addA = startCapture(
    { slotId: 'mm-a', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-a' },
    noopTransport,
  );
  const addB = startCapture(
    { slotId: 'mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    noopTransport,
  );
  const probeB = startMacOsProbe({
    probeId: 'probe-b',
    appName: 'Simulator',
    windowName: 'mm-b',
  });

  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  const started = Date.now();
  proc1.emitStderrJson({ type: 'add_failed', error: 'missing mm-a' });
  await assert.rejects(addA, /missing mm-a/);
  await waitForCommands(proc1, 2);
  proc1.emitStderrJson({ type: 'add_failed', error: 'missing mm-b' });
  await assert.rejects(addB, /missing mm-b/);
  await assert.rejects(probeB, /missing mm-b/);
  assert.ok(Date.now() - started < 2_000, 'queued dedupe-add waiter must fail fast');
  assert.deepEqual(proc1.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Spawn error (e.g. ENOENT) rejects both primary and dedupe waiter and clears owner.
  const startedErr = Date.now();
  const errPrimary = startCapture(
    { slotId: 'mm-c', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-c' },
    noopTransport,
  );
  const errWaiter = startMacOsProbe({
    probeId: 'probe-c',
    appName: 'Simulator',
    windowName: 'mm-c',
  });
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emit('error', new Error('spawn ENOENT'));
  await assert.rejects(errPrimary, /spawn ENOENT/);
  await assert.rejects(errWaiter, /spawn ENOENT/);
  assert.ok(Date.now() - startedErr < 2_000);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('dedupe-add fails fast when in-flight add fails or helper exits', async (t) => {
  const { procs } = setupFakeHelper(t, { waitTimeoutMs: 60_000 });

  const started = Date.now();
  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const second = startMacOsProbe({
    probeId: 'probe-1',
    appName: 'Simulator',
    windowName: 'mm-1',
  });

  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  assert.equal(procs.length, 1);
  assert.deepEqual(proc1.commands, ['+match Simulator\tmm-1']);

  proc1.emitStderrJson({ type: 'add_failed', error: 'no window matching mm-1 in Simulator' });

  await assert.rejects(first, /no window matching mm-1 in Simulator/);
  await assert.rejects(second, /no window matching mm-1 in Simulator/);
  assert.ok(Date.now() - started < 2_000, 'dedupe-add waiter must fail fast, not wait 60s');
  assert.deepEqual(proc1.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Also test dedupe-add when helper exits unexpectedly before responding.
  const startedExit = Date.now();
  const third = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );
  const fourth = startMacOsProbe({
    probeId: 'probe-2',
    appName: 'Simulator',
    windowName: 'mm-2',
  });
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.finish(1, null);

  await assert.rejects(third, /capture owner disposed/);
  await assert.rejects(fourth, /capture owner disposed/);
  assert.ok(Date.now() - startedExit < 2_000, 'dedupe-add waiter must fail fast on helper exit');
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('dedupe-add attaches both sinks when in-flight add succeeds and keeps helper alive until both detach', async (t) => {
  const { procs } = setupFakeHelper(t);

  const streamStart = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const probeStart = startMacOsProbe({
    probeId: 'probe-1',
    appName: 'Simulator',
    windowName: 'mm-1',
  });

  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  assert.deepEqual(proc.commands, ['+match Simulator\tmm-1']);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });

  await streamStart;
  const probeResult = await probeStart;
  assert.equal(probeResult.targetKey, 'ios-window:Simulator:mm-1');
  assert.equal(getMacOsCaptureOwnerStatus().sessions[0]?.sinks.length, 2);

  stopCapture({ slotId: 'mm-1', platform: 'ios' });
  assert.deepEqual(proc.signals, []);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);

  stopMacOsProbe('probe-1');
  assert.deepEqual(proc.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('late exit of errored capture-helper cannot clobber newly spawned machineCapture', async (t) => {
  const { procs } = setupFakeHelper(t, {
    configureProc: (proc, idx) => {
      // Spawn failure leaves no OS process (pid undefined); late exit must still not clobber proc2.
      if (idx === 0) proc.pid = undefined;
    },
  });

  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emit('error', new Error('spawn ENOENT'));
  await assert.rejects(first, /spawn ENOENT/);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Replacement helper spawns and becomes active.
  const second = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await second;

  // Late exit from proc1 must NOT clear machineCapture pointing at proc2.
  proc1.finish(1, null);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, proc2.pid);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);
  assert.deepEqual(proc2.signals, []);
});

test('SIGKILL escalation fires when capture-helper ignores SIGTERM and cancels when it exits cleanly', async (t) => {
  const { procs } = setupFakeHelper(t, {
    killGraceMs: 40,
    configureProc: (proc, idx) => {
      if (idx === 0) proc.ignoreSigterm = true;
    },
  });

  // First process ignores SIGTERM -> escalates to SIGKILL.
  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(first, /no window/);
  assert.deepEqual(proc1.signals, ['SIGTERM']);

  await sleep(80);
  assert.deepEqual(proc1.signals, ['SIGTERM', 'SIGKILL']);

  // Second process exits cleanly on SIGTERM -> SIGKILL must never fire.
  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(second, /no window/);
  assert.deepEqual(proc2.signals, ['SIGTERM']);

  await sleep(80);
  assert.deepEqual(proc2.signals, ['SIGTERM']);
});

test('different tiers share the running helper, and stopAllCaptures escalates SIGKILL', async (t) => {
  const { procs } = setupFakeHelper(t, {
    killGraceMs: 40,
    configureProc: (proc) => {
      proc.ignoreSigterm = true;
    },
  });

  const pending = startCapture(
    {
      slotId: 'mm-1',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-1',
      maxFps: 15,
    },
    noopTransport,
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);

  // A focus request while an add is in flight queues on the same helper instead of failing.
  const queued = startCapture(
    {
      slotId: 'mm-2',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-2',
      maxFps: 60,
    },
    noopTransport,
  );
  await sleep(10);
  assert.equal(procs.length, 1);
  assert.deepEqual(proc.signals, []);

  stopAllCaptures();
  await assert.rejects(pending, /capture owner disposed/);
  await assert.rejects(queued, /capture owner disposed|capture cancelled/);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
  assert.deepEqual(proc.signals, ['SIGTERM']);

  await sleep(80);
  assert.deepEqual(proc.signals, ['SIGTERM', 'SIGKILL']);
});

test('real child process that traps SIGTERM is force-killed with SIGKILL on add_failed', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-fake-helper-'));
  const helperBin = path.join(dir, 'capture-helper');
  const spawnedChildren: ChildProcess[] = [];
  writeFileSync(
    helperBin,
    [
      `#!${process.execPath}`,
      // Emulates a pre-v2 helper: the unknown flag is a usage error.
      "if (process.argv.includes('--protocol-version')) process.exit(1);",
      "process.on('SIGTERM', () => {});",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', () => {",
      "  process.stderr.write(JSON.stringify({ type: 'add_failed', error: 'no window matching mm-1 in Simulator' }) + '\\n');",
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  chmodSync(helperBin, 0o755);

  setScreenCaptureHooksForTests({
    captureHelperPath: () => helperBin,
    findBootedSimulatorUdid: async () => null,
    resolveSimulatorViewer: async () => LEGACY_VIEWER,
    killGraceMs: 120,
    helloTimeoutMs: 1_000,
    spawn: (command, args, options) => {
      const child = spawn(command, args, options);
      spawnedChildren.push(child);
      return child;
    },
  });

  t.after(() => {
    stopAllCaptures();
    setScreenCaptureHooksForTests();
    for (const child of spawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already exited */
        }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  await assert.rejects(
    startCapture(
      { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
      noopTransport,
    ),
    /no window matching mm-1 in Simulator/,
  );

  // [0] is the rejected v2 negotiation attempt; [1] is the v1 helper that got the add.
  assert.equal(spawnedChildren[0]?.exitCode, 1);
  const child = spawnedChildren[1];
  assert.ok(child);
  await new Promise<void>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('child did not exit after SIGKILL')), 2_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  assert.equal(child.signalCode, 'SIGKILL');
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('resolveAdbBinary finds adb across ANDROID_HOME, ANDROID_SDK_ROOT, and standard macOS/Linux SDK paths', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-adb-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const emptyBin = path.join(root, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });

  const makeExec = (filePath: string) => {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, '#!/bin/sh\nexit 0\n');
    chmodSync(filePath, 0o755);
  };

  // Standard macOS ~/Library/Android/sdk/platform-tools/adb when PATH lacks platform-tools
  const macAdb = path.join(root, 'home-mac', 'Library', 'Android', 'sdk', 'platform-tools', 'adb');
  makeExec(macAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: path.join(root, 'home-mac'),
    }),
    macAdb,
  );

  // ANDROID_HOME takes precedence over ~/Library/Android/sdk
  const envHomeAdb = path.join(root, 'sdk-home', 'platform-tools', 'adb');
  makeExec(envHomeAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_HOME: path.join(root, 'sdk-home') },
      homeDir: path.join(root, 'home-mac'),
    }),
    envHomeAdb,
  );

  // ANDROID_SDK_ROOT works when ANDROID_HOME is unset
  const sdkRootAdb = path.join(root, 'sdk-root', 'platform-tools', 'adb');
  makeExec(sdkRootAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_SDK_ROOT: path.join(root, 'sdk-root') },
      homeDir: path.join(root, 'empty-home'),
    }),
    sdkRootAdb,
  );

  // Standard Linux ~/Android/Sdk/platform-tools/adb
  const linuxAdb = path.join(root, 'home-linux', 'Android', 'Sdk', 'platform-tools', 'adb');
  makeExec(linuxAdb);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin },
      homeDir: path.join(root, 'home-linux'),
    }),
    linuxAdb,
  );

  // Explicit PATH entry wins over SDK directories
  const pathAdb = path.join(root, 'custom-bin', 'adb');
  makeExec(pathAdb);
  assert.equal(
    resolveAdbBinary({
      env: {
        PATH: `${path.join(root, 'custom-bin')}:${emptyBin}`,
        ANDROID_HOME: path.join(root, 'sdk-home'),
      },
      homeDir: path.join(root, 'home-mac'),
    }),
    pathAdb,
  );

  // Non-executable file is skipped
  const nonExecAdb = path.join(root, 'non-exec', 'platform-tools', 'adb');
  mkdirSync(path.dirname(nonExecAdb), { recursive: true });
  writeFileSync(nonExecAdb, '#!/bin/sh\nexit 0\n');
  chmodSync(nonExecAdb, 0o644);
  assert.equal(
    resolveAdbBinary({
      env: { PATH: emptyBin, ANDROID_HOME: path.join(root, 'non-exec') },
      homeDir: path.join(root, 'home-mac'),
    }),
    macAdb,
  );
});

test('Android streams share one scrcpy source per serial, honor opt-in frameKey and reconfigure on tier change', async (t) => {
  const starts: Array<{ serial: string; maxFps: number }> = [];
  const reconfigures: number[] = [];
  let stops = 0;
  let deliver: ((frame: AndroidVideoFrame) => void) | null = null;
  setScreenCaptureHooksForTests({
    startAndroidSource: async (opts) => {
      starts.push({ serial: opts.serial, maxFps: opts.profile.maxFps });
      deliver = opts.onFrame;
      return {
        serial: opts.serial,
        captureGen: 3,
        width: 720,
        height: 1600,
        profile: opts.profile,
        reconfigure: async (profile) => {
          reconfigures.push(profile.maxFps);
        },
        requestIdr: () => ({ supported: false, reason: 'passive-control-disabled' }),
        setInteractive: async () => {},
        control: null,
        stop: async () => {
          stops += 1;
        },
      };
    },
  });
  t.after(() => {
    stopAllCaptures();
    setScreenCaptureHooksForTests();
  });

  const base = {
    slotId: 'macpro-mm-pixel6',
    resourceId: 'android-device',
    frameKey: 'macpro-mm-pixel6:android-device',
    platform: 'android',
    androidSerial: '49011FDKD0012X',
  };
  const v1Frames: Uint8Array[] = [];
  const v2Frames: Uint8Array[] = [];
  const legacy = await startCapture(base, collect(v1Frames));
  const v2 = await startCapture(
    { ...base, consumerId: 'gw-2', protocolVersion: 2, tier: 'grid' },
    collect(v2Frames),
  );
  assert.deepEqual(starts, [{ serial: '49011FDKD0012X', maxFps: 15 }]);
  assert.deepEqual([legacy.protocolVersion, v2.protocolVersion], [1, 2]);

  // Upsert to focus reconfigures the shared source instead of starting a second one.
  const focused = await startCapture(
    { ...base, consumerId: 'gw-2', protocolVersion: 2, tier: 'focus' },
    collect(v2Frames),
  );
  assert.equal(focused.effectiveTier, 'focus');
  assert.deepEqual(reconfigures, [60]);
  assert.equal(starts.length, 1);
  assert.deepEqual(
    requestCaptureIdr({ slotId: base.slotId, platform: 'android', resourceId: base.resourceId }),
    {
      ok: true,
      supported: false,
      reason: 'passive-control-disabled',
    },
  );

  const payload = new Uint8Array([0, 0, 0, 1, 0x65, 0x88]);
  deliver!({
    payload,
    keyFrame: true,
    ptsUs: 5_000,
    width: 720,
    height: 1600,
    // First frame of the restarted scrcpy session (captureGen 3 → 4): the focus tier is applied.
    captureGen: 4,
    geomGen: 2,
    discontinuity: true,
  });
  assert.equal(
    decodeNodeFrame(Buffer.from(v1Frames[0]!))?.slotId,
    'macpro-mm-pixel6:android-device',
  );
  const v2Frame = decodeNodeFrameV2(v2Frames[0]!);
  assert.deepEqual(
    [
      v2Frame?.frameKey,
      v2Frame?.captureGen,
      v2Frame?.geomGen,
      v2Frame?.capturePtsUs,
      v2Frame?.discontinuity,
      v2Frame?.focusTier,
    ],
    ['macpro-mm-pixel6:android-device', 4, 2, 5_000, true, true],
  );

  stopCapture({ ...base, consumerId: 'gw-2' });
  assert.deepEqual(reconfigures, [60, 15], 'last focus consumer leaving drops the source to grid');
  stopCapture(base);
  await sleep(1);
  assert.equal(stops, 1);
});

test('concurrent macOS streams honor opt-in frameKey and fall back to bare slotId when omitted by older gateways', async (t) => {
  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => 77_001,
  });

  const browserFrames: Uint8Array[] = [];
  const simFrames: Uint8Array[] = [];
  const olderGatewayFrames: Uint8Array[] = [];

  const browserStart = startCapture(
    {
      slotId: 'macpro-audiolab-1',
      resourceId: 'browser',
      frameKey: 'macpro-audiolab-1:browser',
      platform: 'web',
      browserPid: 77_001,
    },
    collect(browserFrames),
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 1280, height: 720 });
  await browserStart;

  const simStart = startCapture(
    {
      slotId: 'macpro-audiolab-1',
      resourceId: 'ios-sim',
      frameKey: 'macpro-audiolab-1:ios-sim',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'audiolab-1',
    },
    collect(simFrames),
  );
  await waitForCommands(proc, 2);
  proc.emitStderrJson({ type: 'added', index: 1, width: 390, height: 844 });
  await simStart;

  // Older gateway sends resourceId without frameKey (node-first rollout): node must send bare slotId.
  const legacyStart = startCapture(
    {
      slotId: 'macpro-legacy-1',
      resourceId: 'ios-sim',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'legacy-1',
    },
    collect(olderGatewayFrames),
  );
  await waitForCommands(proc, 3);
  proc.emitStderrJson({ type: 'added', index: 2, width: 390, height: 844 });
  await legacyStart;

  proc.emitFramedVideo(0, new Uint8Array([0x01, 0x02]), true);
  proc.emitFramedVideo(1, new Uint8Array([0x03, 0x04]), true);
  proc.emitFramedVideo(2, new Uint8Array([0x05, 0x06]), true);

  assert.equal(browserFrames.length, 1);
  assert.equal(simFrames.length, 1);
  assert.equal(olderGatewayFrames.length, 1);
  assert.equal(
    decodeNodeFrame(Buffer.from(browserFrames[0]!))?.slotId,
    'macpro-audiolab-1:browser',
  );
  assert.equal(decodeNodeFrame(Buffer.from(simFrames[0]!))?.slotId, 'macpro-audiolab-1:ios-sim');
  assert.equal(decodeNodeFrame(Buffer.from(olderGatewayFrames[0]!))?.slotId, 'macpro-legacy-1');
});

test('booted headless iOS simulator opens Simulator.app once and retries add-window', async (t) => {
  const openedUdids: string[] = [];
  const lookedUpNames: string[] = [];
  const { procs } = setupFakeHelper(t, {
    findBootedSimulatorUdid: async (name) => {
      lookedUpNames.push(name);
      return name === 'mm-1' ? 'SIM-UDID-123' : null;
    },
    openSimulatorApp: async (udid) => {
      openedUdids.push(udid);
    },
    simulatorGuiWaitMs: 5,
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    noopTransport,
  );

  // First attempt fails because Simulator.app GUI is not open yet.
  const firstProc = await waitForProc(procs, 0);
  await waitForCommands(firstProc, 1);
  firstProc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-1' in Simulator (visible: ; all: )",
  });

  // Auto-GUI opens Simulator.app once and retries on a new capture-helper once the idle one exits.
  const secondProc = await waitForProc(procs, 1);
  await waitForCommands(secondProc, 1);
  assert.deepEqual(lookedUpNames, ['mm-1']);
  assert.deepEqual(openedUdids, ['SIM-UDID-123']);
  assert.deepEqual(secondProc.commands, ['+match Simulator\tmm-1']);

  secondProc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await startPromise;
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);
});

test('booted headless iOS simulator retries add-window at most once when retry still fails', async (t) => {
  const openedUdids: string[] = [];
  const { procs } = setupFakeHelper(t, {
    findBootedSimulatorUdid: async () => 'SIM-UDID-456',
    openSimulatorApp: async (udid) => {
      openedUdids.push(udid);
    },
    simulatorGuiWaitMs: 5,
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    noopTransport,
  );

  const firstProc = await waitForProc(procs, 0);
  await waitForCommands(firstProc, 1);
  firstProc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-2' in Simulator (visible: ; all: )",
  });

  const secondProc = await waitForProc(procs, 1);
  await waitForCommands(secondProc, 1);
  secondProc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-2' in Simulator (visible: ; all: )",
  });

  await assert.rejects(startPromise, /no window matching 'mm-2' in Simulator/);
  assert.deepEqual(openedUdids, ['SIM-UDID-456']);
  assert.equal(procs.length, 2);
});

test('unbooted iOS simulator does not open Simulator.app on missing window', async (t) => {
  const openedUdids: string[] = [];
  const { procs } = setupFakeHelper(t, {
    findBootedSimulatorUdid: async () => null,
    openSimulatorApp: async (udid) => {
      openedUdids.push(udid);
    },
    simulatorGuiWaitMs: 5,
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-3', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-3' },
    noopTransport,
  );

  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-3' in Simulator (visible: ; all: )",
  });

  await assert.rejects(startPromise, /no window matching 'mm-3' in Simulator/);
  assert.deepEqual(openedUdids, []);
  assert.equal(procs.length, 1);
});

test('headless browser process fails cleanly without spawning capture-helper', async (t) => {
  const inspectedPids: number[] = [];
  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => 55_123,
    isHeadlessBrowserProcess: async (pid) => {
      inspectedPids.push(pid);
      return pid === 55_123;
    },
  });

  await assert.rejects(
    startCapture(
      {
        slotId: 'macpro-audiolab-1',
        resourceId: 'browser',
        platform: 'web',
        browserPid: 55_123,
      },
      noopTransport,
    ),
    (err: unknown) => err instanceof Error && err.message === HEADLESS_BROWSER_CAPTURE_ERROR,
  );
  assert.deepEqual(inspectedPids, [55_123]);
  assert.equal(procs.length, 0);
});

test('already-running Simulator.app receives startSession notification and simctl uses its 6s timeout', async (t) => {
  const commands: Array<{ file: string; args: readonly string[]; timeoutMs: number }> = [];
  const { procs } = setupFakeHelper(t, {
    simulatorGuiWaitMs: 5,
    execCommand: async (file, args, timeoutMs) => {
      commands.push({ file, args: [...args], timeoutMs });
      if (file === 'xcrun') {
        return JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
              { name: 'mm-4', udid: 'SIM-UDID-RUNNING', state: 'Booted' },
            ],
          },
        });
      }
      if (file === 'pgrep') return '11882\n';
      return '';
    },
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-4', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-4' },
    noopTransport,
  );

  const firstProc = await waitForProc(procs, 0);
  await waitForCommands(firstProc, 1);
  firstProc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-4' in Simulator (visible: ; all: )",
  });

  const secondProc = await waitForProc(procs, 1);
  await waitForCommands(secondProc, 1);
  secondProc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await startPromise;

  const simctl = commands.find((c) => c.file === 'xcrun');
  assert.ok(simctl);
  assert.equal(simctl.timeoutMs, 6_000);
  assert.deepEqual(
    commands.map((c) => c.file),
    ['xcrun', 'pgrep', 'open', 'osascript'],
  );
  const osa = commands.find((c) => c.file === 'osascript');
  assert.ok(osa);
  assert.equal(osa.args[osa.args.length - 1], 'SIM-UDID-RUNNING');
});

test('cold-launched Simulator.app skips startSession notification when pgrep finds no running Simulator', async (t) => {
  const commands: Array<{ file: string; args: readonly string[] }> = [];
  const { procs } = setupFakeHelper(t, {
    simulatorGuiWaitMs: 5,
    execCommand: async (file, args) => {
      commands.push({ file, args: [...args] });
      if (file === 'xcrun') {
        return JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
              { name: 'mm-5', udid: 'SIM-UDID-COLD', state: 'Booted' },
            ],
          },
        });
      }
      if (file === 'pgrep') throw Object.assign(new Error('exit code 1'), { code: 1 });
      return '';
    },
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-5', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-5' },
    noopTransport,
  );

  const firstProc = await waitForProc(procs, 0);
  await waitForCommands(firstProc, 1);
  firstProc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-5' in Simulator (visible: ; all: )",
  });

  const secondProc = await waitForProc(procs, 1);
  await waitForCommands(secondProc, 1);
  secondProc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await startPromise;

  assert.deepEqual(
    commands.map((c) => c.file),
    ['xcrun', 'pgrep', 'open'],
  );
});

test('simctl lookup failure logs warning and preserves lookup diagnostic detail instead of silent not-found', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  const { procs } = setupFakeHelper(t, {
    findBootedSimulatorUdid: async () => {
      throw new Error('simctl timed out after 6000ms');
    },
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-6', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-6' },
    noopTransport,
  );

  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-6' in Simulator (visible: ; all: )",
  });

  await assert.rejects(
    startPromise,
    /no window matching 'mm-6' in Simulator.*booted simulator lookup failed: simctl timed out after 6000ms/,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /simulator-lookup-failed slot=mini-mm-6 name=mm-6 simctl timed out/);
});

test('pgrep probe failure (non-exit-1) conservatively posts startSession after open', async (t) => {
  const commands: Array<{ file: string; args: readonly string[] }> = [];
  const { procs } = setupFakeHelper(t, {
    simulatorGuiWaitMs: 5,
    execCommand: async (file, args) => {
      commands.push({ file, args: [...args] });
      if (file === 'xcrun') {
        return JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
              { name: 'mm-7', udid: 'SIM-UDID-PROBE-ERR', state: 'Booted' },
            ],
          },
        });
      }
      if (file === 'pgrep')
        throw Object.assign(new Error('spawn pgrep ENOENT'), { code: 'ENOENT' });
      return '';
    },
  });

  const startPromise = startCapture(
    { slotId: 'mini-mm-7', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-7' },
    noopTransport,
  );

  const firstProc = await waitForProc(procs, 0);
  await waitForCommands(firstProc, 1);
  firstProc.emitStderrJson({
    type: 'add_failed',
    error: "no window matching 'mm-7' in Simulator (visible: ; all: )",
  });

  const secondProc = await waitForProc(procs, 1);
  await waitForCommands(secondProc, 1);
  secondProc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await startPromise;

  assert.deepEqual(
    commands.map((c) => c.file),
    ['xcrun', 'pgrep', 'open', 'osascript'],
  );
});

test('concurrent Stream All on two headless simulators serializes Simulator opens so the second posts startSession', async (t) => {
  let simulatorRunning = false;
  let openCallsInFlight = 0;
  let maxConcurrentOpens = 0;
  const events: string[] = [];

  const { procs } = setupFakeHelper(t, {
    simulatorGuiWaitMs: 5,
    execCommand: async (file, args) => {
      if (file === 'xcrun') {
        return JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
              { name: 'mm-a', udid: 'SIM-UDID-A', state: 'Booted' },
              { name: 'mm-b', udid: 'SIM-UDID-B', state: 'Booted' },
            ],
          },
        });
      }
      if (file === 'pgrep') {
        if (!simulatorRunning) throw Object.assign(new Error('exit code 1'), { code: 1 });
        return '11882\n';
      }
      if (file === 'open') {
        const udid = args[args.length - 1]!;
        openCallsInFlight += 1;
        maxConcurrentOpens = Math.max(maxConcurrentOpens, openCallsInFlight);
        events.push(`open:${udid}`);
        await sleep(15);
        simulatorRunning = true;
        openCallsInFlight -= 1;
        return '';
      }
      if (file === 'osascript') {
        const udid = args[args.length - 1]!;
        events.push(`startSession:${udid}`);
        return '';
      }
      return '';
    },
    configureProc: (proc) => {
      const opened = new Set<string>();
      proc.stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (!line.startsWith('+match Simulator\t')) continue;
          const name = line.slice('+match Simulator\t'.length);
          const udid = name === 'mm-a' ? 'SIM-UDID-A' : 'SIM-UDID-B';
          const ready =
            (udid === 'SIM-UDID-A' && events.includes('open:SIM-UDID-A')) ||
            (udid === 'SIM-UDID-B' && events.includes('startSession:SIM-UDID-B'));
          setImmediate(() => {
            if (ready) {
              opened.add(name);
              proc.emitStderrJson({
                type: 'added',
                index: opened.size - 1,
                width: 390,
                height: 844,
              });
            } else {
              proc.emitStderrJson({
                type: 'add_failed',
                error: `no window matching '${name}' in Simulator (visible: ; all: )`,
              });
            }
          });
        }
      });
    },
  });

  await Promise.all([
    startCapture(
      { slotId: 'mini-mm-a', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-a' },
      noopTransport,
    ),
    startCapture(
      { slotId: 'mini-mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
      noopTransport,
    ),
  ]);

  assert.equal(maxConcurrentOpens, 1, 'open calls must serialize');
  assert.deepEqual(events, ['open:SIM-UDID-A', 'open:SIM-UDID-B', 'startSession:SIM-UDID-B']);
  assert.ok(procs.length >= 1);
});

test('stopping a queued headless simulator capture skips Simulator.app open and startSession', async (t) => {
  let simulatorRunning = false;
  let releaseFirstOpen!: () => void;
  let notifyFirstOpenStarted!: () => void;
  const waitFirstOpenStarted = new Promise<void>((resolve) => {
    notifyFirstOpenStarted = resolve;
  });
  const events: string[] = [];

  setupFakeHelper(t, {
    simulatorGuiWaitMs: 5,
    execCommand: async (file, args) => {
      if (file === 'xcrun') {
        return JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
              { name: 'mm-a', udid: 'SIM-UDID-A', state: 'Booted' },
              { name: 'mm-b', udid: 'SIM-UDID-B', state: 'Booted' },
            ],
          },
        });
      }
      if (file === 'pgrep') {
        if (!simulatorRunning) throw Object.assign(new Error('exit code 1'), { code: 1 });
        return '11882\n';
      }
      if (file === 'open') {
        const udid = args[args.length - 1]!;
        events.push(`open:${udid}`);
        if (udid === 'SIM-UDID-A') {
          notifyFirstOpenStarted();
          await new Promise<void>((resolve) => {
            releaseFirstOpen = resolve;
          });
          simulatorRunning = true;
        }
        return '';
      }
      if (file === 'osascript') {
        const udid = args[args.length - 1]!;
        events.push(`startSession:${udid}`);
        return '';
      }
      return '';
    },
    configureProc: (proc) => {
      proc.stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (!line.startsWith('+match Simulator\t')) continue;
          const name = line.slice('+match Simulator\t'.length);
          const ready = name === 'mm-a' && events.includes('open:SIM-UDID-A');
          setImmediate(() => {
            if (ready) {
              proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
            } else {
              proc.emitStderrJson({
                type: 'add_failed',
                error: `no window matching '${name}' in Simulator (visible: ; all: )`,
              });
            }
          });
        }
      });
    },
  });

  const startA = startCapture(
    { slotId: 'mini-mm-a', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-a' },
    noopTransport,
  );
  const startB = startCapture(
    { slotId: 'mini-mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    noopTransport,
  );

  // Wait until SIM-UDID-A is inside `open` and SIM-UDID-B is queued behind it, then cancel B.
  await waitFirstOpenStarted;
  await sleep(10);
  const startBRejected = assert.rejects(startB, /capture cancelled/);
  stopCapture({ slotId: 'mini-mm-b', platform: 'ios' });
  releaseFirstOpen();

  await startA;
  await startBRejected;
  assert.deepEqual(events, ['open:SIM-UDID-A']);
});

// --- simulator viewer: Device Hub (Xcode 27+) or Simulator.app ---

/** An Xcode bundle on disk with the given viewer apps; returns its developer dir. */
function fakeXcode(t: TestContext, viewers: Array<'DeviceHub' | 'Simulator'>) {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-xcode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const contents = path.join(root, 'Xcode.app/Contents');
  const developerDir = path.join(contents, 'Developer');
  const apps = {
    DeviceHub: path.join(contents, 'Applications/DeviceHub.app'),
    Simulator: path.join(developerDir, 'Applications/Simulator.app'),
  };
  mkdirSync(developerDir, { recursive: true });
  for (const viewer of viewers) mkdirSync(apps[viewer], { recursive: true });
  return { developerDir, apps };
}

function withSimulatorAppEnv(t: TestContext, value?: string) {
  const before = process.env.MM_HARNESS_SIMULATOR_APP;
  const set = (next?: string) => {
    if (next === undefined) delete process.env.MM_HARNESS_SIMULATOR_APP;
    else process.env.MM_HARNESS_SIMULATOR_APP = next;
  };
  set(value);
  t.after(() => set(before));
}

/** A host whose selected Xcode is `developerDir`, with `mm-1` booted and no viewer running. */
function setupViewerHost(t: TestContext, developerDir: string | null, booted = true) {
  const commands: string[][] = [];
  const { procs } = setupFakeHelper(t, {
    simulatorGuiWaitMs: 5,
    realViewer: true,
    execCommand: async (file, args) => {
      if (file === 'xcode-select') {
        if (!developerDir) throw new Error('unable to get active developer directory');
        return `${developerDir}\n`;
      }
      if (file === 'xcrun') {
        const devices = booted ? [{ name: 'mm-1', udid: 'UDID-1', state: 'Booted' }] : [];
        return JSON.stringify({ devices: { 'iOS-27-2': devices } });
      }
      commands.push([file, ...args]);
      if (file === 'pgrep') throw Object.assign(new Error('exit code 1'), { code: 1 });
      return '';
    },
  });
  /** Answers each add in turn, returning the selector the helper was asked for. */
  const answer = async (index: number, reply: Record<string, unknown>) => {
    const proc = await waitForProc(procs, index);
    await waitForCommands(proc, 1);
    proc.emitStderrJson(reply);
    return proc.commands[0];
  };
  return { commands, procs, answer };
}

const ADDED = { type: 'added', index: 0, width: 390, height: 844 };
const missingIn = (app: string) => ({
  type: 'add_failed',
  error: `no window matching 'mm-1' in ${app} (visible: ; all: )`,
});
const IOS_SLOT = { slotId: 'mini-mm-1', platform: 'ios', iosWindowName: 'mm-1' };

// Older gateways send `Simulator`, newer ones leave the app to the node.
for (const windowAppName of [undefined, 'Simulator', 'DeviceHub', 'Device Hub']) {
  test(`Xcode 27 host opens and captures only Device Hub (gateway sends ${windowAppName})`, async (t) => {
    withSimulatorAppEnv(t);
    const { developerDir, apps } = fakeXcode(t, ['DeviceHub', 'Simulator']);
    const { commands, answer } = setupViewerHost(t, developerDir);

    const started = startCapture(
      { ...IOS_SLOT, ...(windowAppName ? { windowAppName } : {}) },
      noopTransport,
    );
    assert.equal(await answer(0, missingIn('Device Hub')), '+match Device Hub\tmm-1');
    assert.equal(await answer(1, ADDED), '+match Device Hub\tmm-1');
    await started;
    // No pgrep, startSession or bare `-a Simulator`: nothing here can start Simulator.app.
    assert.deepEqual(commands, [
      ['open', '-g', '-a', apps.DeviceHub, 'devices://device/open?id=UDID-1'],
    ]);
  });
}

test('host without DeviceHub.app opens the selected Xcode Simulator.app', async (t) => {
  withSimulatorAppEnv(t);
  const { developerDir, apps } = fakeXcode(t, ['Simulator']);
  const { commands, answer } = setupViewerHost(t, developerDir);

  const started = startCapture(IOS_SLOT, noopTransport);
  assert.equal(await answer(0, missingIn('Simulator')), '+match Simulator\tmm-1');
  await answer(1, ADDED);
  await started;
  assert.deepEqual(commands, [
    ['pgrep', '-x', 'Simulator'],
    ['open', '-g', '-a', apps.Simulator, '--args', '-CurrentDeviceUDID', 'UDID-1'],
  ]);
});

test('MM_HARNESS_SIMULATOR_APP picks the viewer when it names an existing one', async (t) => {
  const selected = fakeXcode(t, ['Simulator']);
  const other = fakeXcode(t, ['DeviceHub']);
  withSimulatorAppEnv(t, `${other.apps.DeviceHub}/`);
  const { commands, answer } = setupViewerHost(t, selected.developerDir);

  const started = startCapture(IOS_SLOT, noopTransport);
  assert.equal(await answer(0, missingIn('Device Hub')), '+match Device Hub\tmm-1');
  await answer(1, ADDED);
  await started;
  assert.equal(commands[0]?.[3], other.apps.DeviceHub);
});

test('MM_HARNESS_SIMULATOR_APP that is missing, relative or another bundle is ignored', async (t) => {
  withSimulatorAppEnv(t);
  const { developerDir, apps } = fakeXcode(t, ['DeviceHub']);
  const other = fakeXcode(t, ['Simulator']).apps.Simulator;
  const { answer } = setupViewerHost(t, developerDir);
  const invalid = [apps.Simulator, path.relative(process.cwd(), other), path.dirname(other)];
  for (const [index, value] of invalid.entries()) {
    process.env.MM_HARNESS_SIMULATOR_APP = value;
    const started = startCapture(IOS_SLOT, noopTransport);
    assert.equal(await answer(index, ADDED), '+match Device Hub\tmm-1', value);
    await started;
    stopAllCaptures();
  }
});

for (const windowAppName of [undefined, 'Simulator']) {
  test(`host with no simulator viewer says so and opens nothing (gateway sends ${windowAppName})`, async (t) => {
    withSimulatorAppEnv(t);
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (message: string) => warnings.push(message));
    const { commands, answer } = setupViewerHost(t, null);

    const started = startCapture(
      { ...IOS_SLOT, ...(windowAppName ? { windowAppName } : {}) },
      noopTransport,
    );
    const rejected = assert.rejects(started, /no DeviceHub\.app or Simulator\.app in the selected/);
    // Never any app: the slot's terminal may carry the same title.
    assert.equal(await answer(0, missingIn('Simulator')), '+match Simulator\tmm-1');
    await rejected;
    assert.deepEqual(commands, []);
    assert.match(warnings[0] ?? '', /simulator-viewer-unresolved unable to get active developer/);
  });
}

test('an unbooted simulator stream never shares the window of an any-app probe', async (t) => {
  withSimulatorAppEnv(t);
  const { developerDir } = fakeXcode(t, ['DeviceHub']);
  const { procs, answer } = setupViewerHost(t, developerDir, false);

  // A probe that names no app may match any window, such as the slot's terminal.
  const probe = startMacOsProbe({ probeId: 'p', windowName: 'mm-1' });
  assert.equal(await answer(0, ADDED), '+name mm-1');
  await probe;
  const started = startCapture(IOS_SLOT, noopTransport);
  await waitForCommands(procs[0]!, 2);
  assert.equal(procs[0]!.commands[1], '+match Device Hub\tmm-1');
  procs[0]!.emitStderrJson({ ...ADDED, index: 1 });
  await started;
});

test('an explicit non-simulator app name is captured as given', async (t) => {
  withSimulatorAppEnv(t);
  const { developerDir } = fakeXcode(t, ['DeviceHub']);
  const { commands, answer } = setupViewerHost(t, developerDir);

  const started = startCapture({ ...IOS_SLOT, windowAppName: 'QuickTime Player' }, noopTransport);
  const rejected = assert.rejects(started, /in QuickTime Player/);
  const failure = missingIn('QuickTime Player');
  assert.equal(await answer(0, failure), '+match QuickTime Player\tmm-1');
  await rejected;
  assert.deepEqual(commands, []);
});

// --- ADR-081 protocol v2 ---

async function startV2Stream(
  procs: FakeCaptureHelper[],
  overrides: Partial<Parameters<typeof startCapture>[0]> = {},
  transport: StreamTransport = noopTransport,
) {
  return startCapture(
    {
      slotId: 'mm-1',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-1',
      protocolVersion: 2,
      tier: 'grid',
      ...overrides,
    },
    transport,
  );
}

/** Acknowledges the `ordinal`-th `add` command (0-based) as slot `index`. */
async function ackAdd(proc: FakeCaptureHelper, ordinal: number, index: number) {
  const nthAdd = () => proc.jsonCommands().filter((c) => c.cmd === 'add')[ordinal];
  for (let i = 0; i < 100 && !nthAdd(); i += 1) await sleep(5);
  const add = nthAdd();
  assert.ok(add, `add #${ordinal} was never sent`);
  proc.emitStderrJson({
    type: 'added',
    targetId: add.targetId,
    index,
    generation: add.generation,
    width: 332,
    height: 720,
    geomGen: 0,
    geometryTrusted: true,
  });
  return add;
}

test('v2 hello negotiates JSON add with tier profile, content crop for a booted simulator and 0xAE frames', async (t) => {
  const { procs, rejectedV2 } = setupFakeHelper(t, {
    v2: true,
    findBootedSimulatorUdid: async () => 'UDID-1',
  });
  const frames: Uint8Array[] = [];
  const started = startV2Stream(procs, { tier: 'focus' }, collect(frames));
  const proc = await waitForProc(procs, 0);
  assert.deepEqual(proc.spawnArgs, ['stream', '--framed', '--protocol-version', '2']);
  const add = await ackAdd(proc, 0, 0);
  assert.deepEqual(add, {
    cmd: 'add',
    targetId: 'ios:UDID-1',
    generation: 1,
    fps: 60,
    size: 1080,
    bitrate: 3_000_000,
    cropMode: 'content',
    select: { title: 'mm-1', appName: 'Simulator' },
    udid: 'UDID-1',
  });
  const result = await started;
  assert.deepEqual(result, {
    ok: true,
    protocolVersion: 2,
    requestedTier: 'focus',
    effectiveTier: 'focus',
    captureGen: 1,
    geomGen: 0,
    width: 332,
    height: 720,
    geometryTrusted: true,
  });
  assert.equal(rejectedV2.length, 0);
  assert.equal(getMacOsCaptureOwnerStatus().protocolVersion, 2);

  // Join: the consumer drops deltas until a keyframe, then gets per-consumer seq + capture PTS.
  proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x41]), { gen: 1, ptsUs: 10 });
  proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x65]), {
    key: true,
    gen: 1,
    geomGen: 4,
    ptsUs: 20,
  });
  proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x41]), { gen: 1, geomGen: 4, ptsUs: 36 });
  const decoded = frames.map((frame) => decodeNodeFrameV2(frame)!);
  assert.deepEqual(
    decoded.map((f) => [f.keyFrame, f.seq, f.captureGen, f.geomGen, f.capturePtsUs, f.focusTier]),
    [
      [true, 0, 1, 4, 20, true],
      [false, 1, 1, 4, 36, true],
    ],
  );
});

test('helper that never says hello falls back to v1 after the hello timeout', async (t) => {
  const spawned: Array<{ args: readonly string[]; proc: FakeCaptureHelper }> = [];
  setScreenCaptureHooksForTests({
    captureHelperPath: () => '/fake/capture-helper',
    findBootedSimulatorUdid: async () => null,
    resolveSimulatorViewer: async () => LEGACY_VIEWER,
    helloTimeoutMs: 20,
    killGraceMs: 50,
    spawn: (_command, args) => {
      const proc = new FakeCaptureHelper(50_000 + spawned.length);
      spawned.push({ args, proc });
      return proc;
    },
  });
  t.after(() => {
    stopAllCaptures();
    for (const { proc } of spawned) proc.finish(0);
    setScreenCaptureHooksForTests();
  });

  const started = startV2Stream([], { tier: 'focus' });
  for (let i = 0; i < 100 && spawned.length < 2; i += 1) await sleep(5);
  assert.deepEqual(spawned[0]!.proc.signals, ['SIGKILL'], 'silent v2 attempt is discarded');
  assert.deepEqual(spawned[1]!.args, [
    'stream',
    '--framed',
    '--max-fps',
    '15',
    '--max-size',
    '720',
  ]);
  const v1 = spawned[1]!.proc;
  await waitForCommands(v1, 1);
  assert.deepEqual(v1.commands, ['+match Simulator\tmm-1']);
  v1.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  const result = await started;
  // 0xAE is still emitted for a v2 gateway, but the v1 helper can only run grid.
  assert.deepEqual(
    [result.protocolVersion, result.requestedTier, result.effectiveTier],
    [2, 'focus', 'grid'],
  );
  assert.deepEqual(requestCaptureIdr({ slotId: 'mm-1', platform: 'ios' }), {
    ok: true,
    supported: false,
    reason: 'capture-helper-v1',
  });
});

test('idempotent re-subscribe with a new tier reconfigures the slot without a re-add', async (t) => {
  const { procs } = setupFakeHelper(t, { v2: true });
  const first = startV2Stream(procs, { consumerId: 'gw-a' });
  const proc = await waitForProc(procs, 0);
  await ackAdd(proc, 0, 0);
  assert.equal((await first).effectiveTier, 'grid');

  const upgraded = await startV2Stream(procs, { consumerId: 'gw-a', tier: 'focus' });
  assert.equal(upgraded.effectiveTier, 'focus');
  const commands = proc.jsonCommands();
  assert.deepEqual(
    commands.map((c) => c.cmd),
    ['add', 'idr', 'reconfigure'],
  );
  assert.deepEqual(commands[2], {
    cmd: 'reconfigure',
    index: 0,
    generation: 1,
    fps: 60,
    size: 1080,
    bitrate: 3_000_000,
  });
  proc.emitStderrJson({
    type: 'reconfigured',
    index: 0,
    generation: 1,
    width: 498,
    height: 1080,
    geomGen: 1,
    geometryTrusted: true,
  });

  // Same tier again is a no-op; going back to grid reconfigures once more.
  await startV2Stream(procs, { consumerId: 'gw-a', tier: 'focus' });
  await startV2Stream(procs, { consumerId: 'gw-a', tier: 'grid' });
  assert.deepEqual(
    proc.jsonCommands().map((c) => c.cmd),
    ['add', 'idr', 'reconfigure', 'reconfigure'],
  );
  assert.equal(procs.length, 1);
  assert.deepEqual(proc.signals, []);
  assert.equal(getMacOsCaptureOwnerStatus().sessions[0]?.sinks.length, 1);
});

test('host cap admits at most two focus targets per node', async (t) => {
  const { procs } = setupFakeHelper(t, { v2: true });
  const results = [];
  for (const [i, name] of ['a', 'b', 'c'].entries()) {
    const started = startV2Stream(procs, { slotId: name, iosWindowName: name, tier: 'focus' });
    const proc = await waitForProc(procs, 0);
    await ackAdd(proc, i, i);
    results.push(await started);
  }
  assert.deepEqual(
    results.map((r) => [r.requestedTier, r.effectiveTier]),
    [
      ['focus', 'focus'],
      ['focus', 'focus'],
      ['focus', 'grid'],
    ],
  );
  const adds = procs[0]!.jsonCommands().filter((c) => c.cmd === 'add');
  assert.deepEqual(
    adds.map((c) => c.fps),
    [60, 60, 15],
  );

  // Releasing a focus target promotes the capped one without any re-subscribe.
  stopCapture({ slotId: 'a', platform: 'ios', iosWindowName: 'a' });
  await flushIo();
  assert.deepEqual(procs[0]!.jsonCommands().slice(-2), [
    { cmd: 'remove', index: 0, generation: 1 },
    { cmd: 'reconfigure', index: 2, generation: 3, fps: 60, size: 1080, bitrate: 3_000_000 },
  ]);
  const tiers = getMacOsCaptureOwnerStatus().sessions.map((s) => [s.targetKey, s.effectiveTier]);
  assert.deepEqual(tiers, [
    ['ios-window:Simulator:b', 'focus'],
    ['ios-window:Simulator:c', 'focus'],
  ]);
  const retried = await startV2Stream(procs, { slotId: 'c', iosWindowName: 'c', tier: 'focus' });
  assert.equal(retried.effectiveTier, 'focus');
});

test(
  'recording pins the encoder tier: no upgrade or downgrade while a record consumer is attached',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { procs } = setupFakeHelper(t, { v2: true });
    const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-screen-pin-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const rec = startMacOsRecording({
      recordingId: 'pin-1',
      outputPath: path.join(dir, 'out.h264'),
      windowName: 'mm-1',
      appName: 'Simulator',
    });
    const proc = await waitForProc(procs, 0);
    await ackAdd(proc, 0, 0);
    await rec;

    const viewerFrames: Uint8Array[] = [];
    const focus = await startV2Stream(
      procs,
      { consumerId: 'viewer', tier: 'focus' },
      collect(viewerFrames),
    );
    const key = () =>
      proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x65]), { key: true, gen: 1 });
    key();
    assert.deepEqual([focus.requestedTier, focus.effectiveTier], ['focus', 'grid']);
    assert.equal(proc.jsonCommands().filter((c) => c.cmd === 'reconfigure').length, 0);

    // Once the recording leaves, the pending focus request takes effect.
    stopMacOsRecording('pin-1');
    key(); // still encoded at grid: the helper has not acknowledged the reconfigure
    await flushIo();
    proc.emitStderrJson({
      type: 'reconfigured',
      index: 0,
      generation: 1,
      width: 498,
      height: 1080,
      geomGen: 1,
      geometryTrusted: true,
    });
    await flushIo();
    key();
    await flushIo();
    // The applied tier is announced in-band: focusTier flips only after the helper's ack.
    assert.deepEqual(
      viewerFrames.map((f) => decodeNodeFrameV2(f)?.focusTier),
      [false, false, true],
    );
    assert.deepEqual(proc.jsonCommands().at(-1), {
      cmd: 'reconfigure',
      index: 0,
      generation: 1,
      fps: 60,
      size: 1080,
      bitrate: 3_000_000,
    });
  },
);

test('generation-checked remove: a stale ack or frame never touches a successor that reused the index', async (t) => {
  const { procs } = setupFakeHelper(t, { v2: true });
  const firstFrames: Uint8Array[] = [];
  const keep = startV2Stream(procs, { slotId: 'keep', iosWindowName: 'keep' });
  const proc = await waitForProc(procs, 0);
  await ackAdd(proc, 0, 1);
  await keep;
  const first = startV2Stream(procs, {}, collect(firstFrames));
  await ackAdd(proc, 1, 0);
  await first;
  stopCapture({ slotId: 'mm-1', platform: 'ios', iosWindowName: 'mm-1' });
  assert.deepEqual(proc.jsonCommands().at(-1), { cmd: 'remove', index: 0, generation: 2 });

  const successorFrames: Uint8Array[] = [];
  const successor = startV2Stream(
    procs,
    { slotId: 'next', iosWindowName: 'next' },
    collect(successorFrames),
  );
  const add = await ackAdd(proc, 2, 0);
  assert.equal(add.generation, 3);
  await successor;

  proc.emitStderrJson({ type: 'removed', index: 0, generation: 2 });
  proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x65]), { key: true, gen: 2 });
  proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x65]), { key: true, gen: 3 });
  await sleep(5);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 2);
  assert.deepEqual(
    successorFrames.map((f) => decodeNodeFrameV2(f)?.captureGen),
    [3],
  );
  assert.equal(firstFrames.length, 0);
});

test('the reason a picture is untrusted follows the helper events into the input refusal', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { procs } = setupFakeHelper(t, { v2: true, findBootedSimulatorUdid: async () => 'UDID-1' });
  const started = startV2Stream(procs);
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  const base = { index: 0, generation: 1, width: 332, height: 720 };
  const untrustedReason = 'accessibility_not_trusted';
  proc.emitStderrJson({
    type: 'added',
    ...base,
    geomGen: 0,
    geometryTrusted: false,
    untrustedReason,
  });
  await started;
  const source = () => currentMachineCapture()!.sessions.get('ios:UDID-1')!;
  const refusal = (geometryGeneration: number, captureGeneration = 1) =>
    untrustedPicture(source(), { captureGeneration, geometryGeneration });
  const denied = await refusal(0);
  assert.equal(denied.code, 'GEOMETRY_UNTRUSTED');
  assert.deepEqual(denied.details, { untrustedReason });
  assert.match(denied.message, /\(accessibility_not_trusted\)/);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /ios:UDID-1 accessibility_not_trusted/);

  proc.emitStderrJson({ type: 'geometry', ...base, geomGen: 1, geometryTrusted: true });
  await flushIo();
  assert.equal(source().geometryTrusted, true);
  assert.equal(await source().whyUntrusted!(1), undefined);

  // An older helper says that the picture is untrusted, but not why.
  proc.emitStderrJson({ type: 'geometry', ...base, geomGen: 2, geometryTrusted: false });
  await flushIo();
  assert.equal(source().geometryTrusted, false);
  assert.equal((await refusal(2)).details, undefined);
  assert.match(
    (await untrustedPicture(null, { captureGeneration: 1, geometryGeneration: 2 })).message,
    /no live video/,
  );

  // Frames and events come through different pipes. A frame that is first waits for its reason...
  const frame = (geomGen: number) =>
    proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x65]), {
      key: true,
      gen: 1,
      geomGen,
      trusted: false,
    });
  const event = (geomGen: number, reason: string) =>
    proc.emitStderrJson({
      type: 'geometry',
      ...base,
      geomGen,
      geometryTrusted: false,
      untrustedReason: reason,
    });
  frame(3);
  await flushIo();
  const early = refusal(3);
  event(3, 'ax_window_not_found');
  assert.deepEqual((await early).details, { untrustedReason: 'ax_window_not_found' });
  // ...and an event that is first is not taken for the reason of the picture still shown.
  event(4, 'ax_frame_mismatch');
  frame(3);
  await flushIo();
  const shown = refusal(3);
  const unreported = refusal(5);
  frame(4);
  event(4, 'ax_frame_mismatch');
  assert.deepEqual((await shown).details, { untrustedReason: 'ax_window_not_found' });
  assert.deepEqual((await refusal(4)).details, { untrustedReason: 'ax_frame_mismatch' });
  assert.equal((await unreported).details, undefined);
  assert.equal((await refusal(4, 2)).details, undefined);
});

test('Hop 2: a congested consumer drops deltas until a discontinuous keyframe; siblings are unaffected', async (t) => {
  const { clock, advance } = manualClock();
  const { procs } = setupFakeHelper(t, { v2: true, idrClock: clock });
  const fast: Uint8Array[] = [];
  const slow: Uint8Array[] = [];
  let slowBuffered = 0;
  const a = startV2Stream(procs, { consumerId: 'fast' }, collect(fast));
  const proc = await waitForProc(procs, 0);
  await ackAdd(proc, 0, 0);
  await a;
  await startV2Stream(
    procs,
    { consumerId: 'slow' },
    collect(slow, () => slowBuffered),
  );
  // Let the join IDRs (and their 100 ms trailing merge) settle first.
  advance(1_000);
  await flushIo();
  const idrsBefore = proc.jsonCommands().filter((c) => c.cmd === 'idr').length;

  const key = (ptsUs: number) =>
    proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x65]), { key: true, gen: 1, ptsUs });
  const delta = (ptsUs: number) =>
    proc.emitFramedVideoV2(0, new Uint8Array([0, 0, 0, 1, 0x41]), { gen: 1, ptsUs });
  key(1);
  delta(2);
  slowBuffered = 300 * 1024;
  delta(3);
  slowBuffered = 0;
  delta(4);
  delta(5);
  key(6);
  delta(7);
  // The congestion IDR waits out the 100 ms explicit window opened by the join IDR.
  advance(100);
  await flushIo();

  assert.deepEqual(
    fast.map((f) => decodeNodeFrameV2(f)!.capturePtsUs),
    [1, 2, 3, 4, 5, 6, 7],
  );
  const slowDecoded = slow.map((f) => decodeNodeFrameV2(f)!);
  assert.deepEqual(
    slowDecoded.map((f) => [f.capturePtsUs, f.keyFrame, f.discontinuity, f.seq]),
    [
      [1, true, false, 0],
      [2, false, false, 1],
      [6, true, true, 2],
      [7, false, false, 3],
    ],
  );
  const idrs = proc.jsonCommands().filter((c) => c.cmd === 'idr');
  assert.equal(idrs.length - idrsBefore, 1, 'one coalesced congestion IDR');
  assert.deepEqual(idrs.at(-1), { cmd: 'idr', index: 0, generation: 1 });
});

test('screen.requestIdr coalesces explicit requests to one per 100 ms with a trailing merge', async (t) => {
  const { clock, advance } = manualClock();
  const { procs } = setupFakeHelper(t, { v2: true, idrClock: clock });
  const started = startV2Stream(procs);
  const proc = await waitForProc(procs, 0);
  await ackAdd(proc, 0, 0);
  await started;
  advance(1_000);
  await flushIo();
  const idrCount = () => proc.jsonCommands().filter((c) => c.cmd === 'idr').length;
  const base = idrCount();
  const params = { slotId: 'mm-1', platform: 'ios' };
  assert.deepEqual(requestCaptureIdr(params), { ok: true, supported: true });
  requestCaptureIdr(params);
  requestCaptureIdr(params);
  await flushIo();
  assert.equal(idrCount() - base, 1);
  advance(99);
  await flushIo();
  assert.equal(idrCount() - base, 1);
  advance(1);
  await flushIo();
  assert.equal(idrCount() - base, 2, 'later requests merge into one trailing IDR');
  assert.deepEqual(requestCaptureIdr({ slotId: 'nope', platform: 'ios' }), {
    ok: true,
    supported: false,
    reason: 'no-active-capture',
  });
});

test('parseHelperFrames splits 18 B v2 and 6 B v1 records across chunk boundaries', () => {
  const header = Buffer.alloc(18);
  header.writeUInt32BE(3, 0);
  header[4] = 0b111;
  header[5] = 9;
  header.writeUInt16BE(0xfffe, 6);
  header.writeUInt16BE(7, 8);
  header.writeBigUInt64BE(123_456_789n, 10);
  const record = Buffer.concat([header, Buffer.from([1, 2, 3])]);
  const partial = parseHelperFrames(Buffer.concat([record, record.subarray(0, 10)]), 2);
  assert.equal(partial.frames.length, 1);
  assert.equal(partial.rest.length, 10);
  assert.deepEqual(partial.frames[0], {
    windowIndex: 9,
    keyFrame: true,
    discontinuity: true,
    geometryTrusted: true,
    captureGen: 0xfffe,
    geomGen: 7,
    ptsUs: 123_456_789,
    payload: new Uint8Array([1, 2, 3]),
  });
  const rest = parseHelperFrames(Buffer.concat([partial.rest, record.subarray(10)]), 2);
  assert.equal(rest.frames.length, 1);
  assert.equal(rest.rest.length, 0);

  const v1 = parseHelperFrames(Buffer.from([0, 0, 0, 2, 1, 4, 0xaa, 0xbb]), 1);
  assert.deepEqual(v1.frames[0], {
    windowIndex: 4,
    keyFrame: true,
    discontinuity: false,
    geometryTrusted: false,
    captureGen: 0,
    geomGen: 0,
    ptsUs: 0,
    payload: new Uint8Array([0xaa, 0xbb]),
  });
});

/** Helpers that exit busy before `hello`, except the ones from `freeFrom` on, which negotiate v2. */
function useBusyHost(
  t: TestContext,
  busyRetryDelaysMs: number[],
  freeFrom = Infinity,
  exitFirst = false,
) {
  const spawned: FakeCaptureHelper[] = [];
  setScreenCaptureHooksForTests({
    captureHelperPath: () => '/fake/capture-helper',
    findBootedSimulatorUdid: async () => null,
    resolveSimulatorViewer: async () => LEGACY_VIEWER,
    helloTimeoutMs: 200,
    busyRetryDelaysMs,
    spawn: (_command, args) => {
      const proc = new FakeCaptureHelper(52_000 + spawned.length);
      proc.spawnArgs = [...args];
      const free = spawned.push(proc) > freeFrom;
      setImmediate(() => {
        if (free) return proc.emitStderrJson({ type: 'hello', protocolVersion: 2 });
        const busy = { type: 'error', code: 'capture_busy', message: 'host capture busy' };
        if (!exitFirst) {
          proc.emitStderrJson(busy);
          setImmediate(() => proc.finish(1));
          return;
        }
        // The process is gone before its last stderr line is read.
        proc.exitCode = 1;
        proc.emit('exit', 1, null);
        setImmediate(() => proc.stderr.end(`${JSON.stringify(busy)}\n`));
      });
      return proc;
    },
  });
  t.after(() => {
    stopAllCaptures();
    setScreenCaptureHooksForTests();
  });
  return spawned;
}

test('capture_busy before hello fails the start once its retries are spent, never on v1', async (t) => {
  const spawned = useBusyHost(t, [1, 1]);
  await assert.rejects(startV2Stream([]), /host capture busy/);
  assert.equal(spawned.length, 3);
  for (const proc of spawned) assert.ok(proc.spawnArgs.includes('2'));
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});

test('a start that met a briefly busy host streams once the host is free', async (t) => {
  const spawned = useBusyHost(t, [1, 1], 1);
  const started = startV2Stream([]);
  const proc = await waitForProc(spawned, 1);
  await ackAdd(proc, 0, 0);
  assert.equal((await started).ok, true);
  assert.equal(spawned.length, 2);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, proc.pid);
});

test('capture_busy read after the helper exited is still a busy host, not an old helper', async (t) => {
  const spawned = useBusyHost(t, [1], Infinity, true);
  await assert.rejects(startV2Stream([]), /host capture busy/);
  assert.equal(spawned.length, 2);
  for (const proc of spawned) assert.ok(proc.spawnArgs.includes('2'));
});

test('stopping captures while a busy host is retried starts no further helper', async (t) => {
  const spawned = useBusyHost(t, [40]);
  let settled = false;
  const started = assert.rejects(startV2Stream([])).finally(() => (settled = true));
  await waitForProc(spawned, 0);
  while (!spawned[0]!.stderr.readableEnded) await sleep(1);
  assert.equal(settled, false, 'the start still waits for its retry');
  stopAllCaptures();
  await started;
  await sleep(80);
  assert.equal(spawned.length, 1);
});
