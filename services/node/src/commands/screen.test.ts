import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { decodeNodeFrame } from '@farmslot/capabilities/screen-frame';

import {
  getMacOsCaptureOwnerStatus,
  HEADLESS_BROWSER_CAPTURE_ERROR,
  resolveAdbBinary,
  setScreenCaptureHooksForTests,
  startCapture,
  startMacOsProbe,
  startMacOsRecording,
  stopAllCaptures,
  stopCapture,
  stopMacOsProbe,
  waitForRetiringCaptures,
} from './screen.js';
import type { CaptureChildProcess } from './screen-types.js';

class FakeCaptureHelper extends EventEmitter implements CaptureChildProcess {
  pid: number | undefined;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly commands: string[] = [];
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
  }

  emitStderrJson(payload: Record<string, unknown>): void {
    this.stderr.write(`${JSON.stringify(payload)}\n`);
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

function setupFakeHelper(
  t: test.TestContext,
  options?: {
    ensureLiveBrowserPid?: (config: Parameters<typeof startCapture>[0]) => Promise<number>;
    execCommand?: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;
    findBootedSimulatorUdid?: (name: string) => Promise<string | null>;
    openSimulatorApp?: (udid: string) => Promise<void>;
    isHeadlessBrowserProcess?: (pid: number) => Promise<boolean>;
    simulatorGuiWaitMs?: number;
    killGraceMs?: number;
    postKillGraceMs?: number;
    waitTimeoutMs?: number;
    configureProc?: (proc: FakeCaptureHelper, spawnIndex: number) => void;
  },
) {
  const procs: FakeCaptureHelper[] = [];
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
    isHeadlessBrowserProcess: options?.isHeadlessBrowserProcess ?? (async () => false),
    simulatorGuiWaitMs: options?.simulatorGuiWaitMs ?? 10,
    killGraceMs: options?.killGraceMs ?? 50,
    postKillGraceMs: options?.postKillGraceMs ?? 50,
    waitTimeoutMs: options?.waitTimeoutMs ?? 500,
    ...(options?.ensureLiveBrowserPid
      ? { ensureLiveBrowserPid: options.ensureLiveBrowserPid }
      : {}),
    spawn: () => {
      const proc = new FakeCaptureHelper(++nextPid);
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

  return { procs };
}

test('add_failed terminates idle capture-helper instead of leaking it', async (t) => {
  const { procs } = setupFakeHelper(t);

  const startPromise = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    () => {},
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
    () => {},
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await first;

  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    () => {},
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
    () => {},
  );
  const q2 = startCapture(
    { slotId: 'mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    () => {},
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
    () => {},
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await first;

  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    () => {},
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
  'removed event clears recording tick timer, destroys writer, and stops idle helper',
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
      maxFps: 50, // 20ms tick interval
    });

    const proc = await waitForProc(procs, 0);
    await waitForCommands(proc, 1);
    proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
    await recPromise;

    // Deliver one frame so updateRecordingFrame starts the repeating tickTimer.
    proc.emitFramedVideo(0, new Uint8Array([0, 0, 0, 1, 0x65, 0xaa]), true);
    await sleep(30);

    proc.emitStderrJson({ type: 'removed', index: 0 });
    assert.deepEqual(proc.signals, ['SIGTERM']);
    assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

    // Wait past several tick intervals and verify the file stops growing (timer was cleared).
    await sleep(25);
    const sizeAfterRemove = readFileSync(outPath).length;
    assert.ok(sizeAfterRemove > 0, 'initial frame should have been written before removal');
    await sleep(70);
    assert.equal(readFileSync(outPath).length, sizeAfterRemove);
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
    startCapture({ slotId: 'web-1', platform: 'web', browserPid: 999_999 }, () => {}),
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
    () => {},
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  assert.deepEqual(events, ['resolve-pid', 'spawn']);
  assert.equal(procs.length, 1);
  assert.deepEqual(proc.commands, ['+pid 55123']);

  proc.emitStderrJson({ type: 'added', index: 0, width: 1280, height: 800 });
  await startPromise;
  assert.equal(getMacOsCaptureOwnerStatus().sessions[0]?.targetKey, '+pid 55123');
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
    () => {},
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
    () => {},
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
    () => {},
  );
  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await capture;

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
    () => {},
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
    () => {},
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

test('concurrent starts with different FPS/size waiting on retiring helper register atomically without killing replacement', async (t) => {
  const { procs } = setupFakeHelper(t, {
    killGraceMs: 2_000,
    configureProc: (proc, idx) => {
      if (idx === 0) proc.autoExitOnSigterm = false;
    },
  });

  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    () => {},
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'not ready' });
  await assert.rejects(first, /not ready/);

  // Two callers with incompatible configs wait on the same retiring helper.
  const start15 = startCapture(
    {
      slotId: 'mm-15',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-15',
      maxFps: 15,
      maxSize: 720,
    },
    () => {},
  );
  const start30 = startCapture(
    {
      slotId: 'mm-30',
      platform: 'ios',
      windowAppName: 'Simulator',
      iosWindowName: 'mm-30',
      maxFps: 30,
      maxSize: 1080,
    },
    () => {},
  );

  await sleep(20);
  assert.equal(procs.length, 1);

  proc1.finish(0, 'SIGTERM');

  // The second waiter must reject as incompatible WITHOUT killing the newly spawned 15fps helper.
  await assert.rejects(start30, /shared capture already running at 15fps\/720px/);
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  assert.equal(procs.length, 2);
  assert.deepEqual(proc2.signals, []);
  assert.deepEqual(proc2.commands, ['+match Simulator\tmm-15']);

  proc2.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await start15;
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, proc2.pid);
  assert.equal(getMacOsCaptureOwnerStatus().sessionCount, 1);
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
    () => {},
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(first, /no window/);

  const waiting = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    () => {},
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
      () => {},
    ),
    /did not confirm exit after SIGKILL/,
  );
  assert.equal(procs.length, 1);

  // Once proc1 actually exits, spawning resumes.
  proc1.finish(null, 'SIGKILL');

  // Case 2: signaling fails on a live process -> waiting starts fail explicitly without spawning.
  const second = startCapture(
    { slotId: 'mm-4', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-4' },
    () => {},
  );
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(second, /no window/);

  await assert.rejects(
    startCapture(
      { slotId: 'mm-5', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-5' },
      () => {},
    ),
    /failed to signal retiring capture-helper/,
  );
  assert.equal(procs.length, 2);

  proc2.finish(null, 'SIGKILL');

  // Case 3: child 'error' on a live process (pid defined) does NOT mark exit confirmed.
  const third = startCapture(
    { slotId: 'mm-6', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-6' },
    () => {},
  );
  const proc3 = await waitForProc(procs, 2);
  await waitForCommands(proc3, 1);
  proc3.emit('error', new Error('kill EPERM'));
  await assert.rejects(third, /kill EPERM/);

  await assert.rejects(
    startCapture(
      { slotId: 'mm-7', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-7' },
      () => {},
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
    () => {},
  );
  stopCapture('web-stop');
  resolvePid(77_888);
  await assert.rejects(webStart, /capture cancelled for web-stop:web/);
  assert.equal(procs.length, 0);

  // Cancel probe awaiting a retiring helper via stopMacOsProbe.
  const first = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    () => {},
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
    () => {},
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
    () => {},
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
    ['mm-2:ios'],
  );

  // Case 3: primary add is stopped while a dedupe-add waiter remains active -> session stays alive for waiter.
  const stoppedPrimary = startCapture(
    { slotId: 'mm-3', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-3' },
    () => {},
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
    (s) => s.targetKey === '+match Simulator\tmm-3',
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
    () => {},
  );
  const dedupeA = startMacOsProbe({
    probeId: 'probe-a',
    appName: 'Simulator',
    windowName: 'mm-a',
  });
  const queuedB = startCapture(
    { slotId: 'mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    () => {},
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
    () => {},
  );
  const addB = startCapture(
    { slotId: 'mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    () => {},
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
    () => {},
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
    () => {},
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
    () => {},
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
    () => {},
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
  assert.equal(probeResult.targetKey, '+match Simulator\tmm-1');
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
    () => {},
  );
  const proc1 = await waitForProc(procs, 0);
  await waitForCommands(proc1, 1);
  proc1.emit('error', new Error('spawn ENOENT'));
  await assert.rejects(first, /spawn ENOENT/);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Replacement helper spawns and becomes active.
  const second = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    () => {},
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
    () => {},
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
    () => {},
  );
  const proc2 = await waitForProc(procs, 1);
  await waitForCommands(proc2, 1);
  proc2.emitStderrJson({ type: 'add_failed', error: 'no window' });
  await assert.rejects(second, /no window/);
  assert.deepEqual(proc2.signals, ['SIGTERM']);

  await sleep(80);
  assert.deepEqual(proc2.signals, ['SIGTERM']);
});

test('compatibility mismatch refuses while active or pending, and stopAllCaptures escalates SIGKILL', async (t) => {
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
      maxSize: 720,
    },
    () => {},
  );

  const proc = await waitForProc(procs, 0);
  await waitForCommands(proc, 1);

  // Different fps/size while pendingAdd is in flight must reject without killing the active helper.
  await assert.rejects(
    startCapture(
      {
        slotId: 'mm-2',
        platform: 'ios',
        windowAppName: 'Simulator',
        iosWindowName: 'mm-2',
        maxFps: 30,
        maxSize: 1080,
      },
      () => {},
    ),
    /shared capture already running at 15fps\/720px/,
  );

  assert.deepEqual(proc.signals, []);

  // stopAllCaptures rejects pending add, clears owner, sends SIGTERM, and escalates to SIGKILL.
  stopAllCaptures();
  await assert.rejects(pending, /capture owner disposed/);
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
    killGraceMs: 120,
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
      () => {},
    ),
    /no window matching mm-1 in Simulator/,
  );

  const child = spawnedChildren[0];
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

test('spawnAndroid uses login env for adb resolution, rejects on ENOENT without restart loop, and honors opt-in frameKey', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-spawn-android-login-'));
  const emptyBin = path.join(root, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  const loginSdkAdb = path.join(root, 'login-sdk', 'platform-tools', 'adb');
  mkdirSync(path.dirname(loginSdkAdb), { recursive: true });
  writeFileSync(loginSdkAdb, '#!/bin/sh\nexit 0\n');
  chmodSync(loginSdkAdb, 0o755);

  const spawned: Array<{ command: string; args: readonly string[]; proc: FakeCaptureHelper }> = [];

  setScreenCaptureHooksForTests({
    resolveLoginEnvironment: async () => ({
      PATH: emptyBin,
      HOME: path.join(root, 'empty-home'),
      ANDROID_HOME: path.join(root, 'login-sdk'),
    }),
    spawn: (command, args) => {
      const proc = new FakeCaptureHelper(undefined);
      spawned.push({ command, args, proc });
      return proc;
    },
  });

  t.after(() => {
    stopAllCaptures();
    setScreenCaptureHooksForTests();
    rmSync(root, { recursive: true, force: true });
  });

  const config = {
    slotId: 'macpro-mm-pixel6',
    resourceId: 'android-device',
    frameKey: 'macpro-mm-pixel6:android-device',
    platform: 'android',
    androidSerial: '49011FDKD0012X',
    maxSize: 720,
  };

  // 1) ENOENT before spawn must reject startCapture cleanly and never trigger a restart loop.
  const failingStart = startCapture(config, () => {});
  const firstProc = await (async () => {
    for (let i = 0; i < 100; i += 1) {
      if (spawned[0]) return spawned[0]!;
      await sleep(5);
    }
    throw new Error('timed out waiting for adb spawn');
  })();
  assert.equal(firstProc.command, loginSdkAdb);
  assert.deepEqual(firstProc.args, [
    '-s',
    '49011FDKD0012X',
    'exec-out',
    'screenrecord',
    '--output-format=h264',
    '--size',
    '720x720',
    '--bit-rate',
    '500000',
    '-',
  ]);

  const enoent = Object.assign(new Error('spawn adb ENOENT'), { code: 'ENOENT' });
  firstProc.proc.emit('error', enoent);
  await assert.rejects(failingStart, /ENOENT/);

  firstProc.proc.finish(1);
  assert.equal(spawned.length, 1, 'spawn error must not trigger a restart loop');

  // Entry was already cleaned up so stopCapture should not attempt to kill it.
  stopCapture(config);
  assert.deepEqual(firstProc.proc.signals, []);

  // 2) Successful spawn resolves startCapture and encodes opted-in frameKey.
  const receivedFrames: Buffer[] = [];
  const okStart = startCapture(config, (frame) => receivedFrames.push(frame));
  const secondProc = await (async () => {
    for (let i = 0; i < 100; i += 1) {
      if (spawned[1]) return spawned[1]!;
      await sleep(5);
    }
    throw new Error('timed out waiting for second adb spawn');
  })();
  secondProc.proc.pid = 51_000;
  secondProc.proc.emit('spawn');
  await okStart;

  // Emit Annex B SPS + IDR + next frame boundary so the H.264 splitter flushes a frame.
  secondProc.proc.stdout.write(
    Buffer.from([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
      0x00, 0x00, 0x00, 0x01, 0x41, 0x9a,
    ]),
  );
  assert.ok(receivedFrames.length >= 1, 'expected at least one decoded H.264 frame');
  const decoded = decodeNodeFrame(receivedFrames[0]!);
  assert.ok(decoded);
  assert.equal(decoded.slotId, 'macpro-mm-pixel6:android-device');
});

test('concurrent macOS streams honor opt-in frameKey and fall back to bare slotId when omitted by older gateways', async (t) => {
  const { procs } = setupFakeHelper(t, {
    ensureLiveBrowserPid: async () => 77_001,
  });

  const browserFrames: Buffer[] = [];
  const simFrames: Buffer[] = [];
  const olderGatewayFrames: Buffer[] = [];

  const browserStart = startCapture(
    {
      slotId: 'macpro-audiolab-1',
      resourceId: 'browser',
      frameKey: 'macpro-audiolab-1:browser',
      platform: 'web',
      browserPid: 77_001,
    },
    (frame) => browserFrames.push(frame),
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
    (frame) => simFrames.push(frame),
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
    (frame) => olderGatewayFrames.push(frame),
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
  assert.equal(decodeNodeFrame(browserFrames[0]!)?.slotId, 'macpro-audiolab-1:browser');
  assert.equal(decodeNodeFrame(simFrames[0]!)?.slotId, 'macpro-audiolab-1:ios-sim');
  assert.equal(decodeNodeFrame(olderGatewayFrames[0]!)?.slotId, 'macpro-legacy-1');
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
    () => {},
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
    () => {},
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
    () => {},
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
      () => {},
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
    () => {},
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
    () => {},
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
    () => {},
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
    () => {},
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
      () => {},
    ),
    startCapture(
      { slotId: 'mini-mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
      () => {},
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
    () => {},
  );
  const startB = startCapture(
    { slotId: 'mini-mm-b', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-b' },
    () => {},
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
