import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import {
  getMacOsCaptureOwnerStatus,
  setScreenCaptureHooksForTests,
  startCapture,
  startMacOsProbe,
  startMacOsRecording,
  stopAllCaptures,
  stopCapture,
  stopMacOsProbe,
} from './screen.js';

class FakeCaptureHelper extends EventEmitter {
  readonly pid: number;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly commands: string[] = [];
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  ignoreSigterm = false;
  autoExitOnSigterm = true;

  private stdinBuf = '';

  constructor(pid: number) {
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
    if (signal === 'SIGKILL') {
      this.finish(null, 'SIGKILL');
      return true;
    }
    if (signal === 'SIGTERM' && !this.ignoreSigterm && this.autoExitOnSigterm) {
      this.finish(null, 'SIGTERM');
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

function setupFakeHelper(
  t: test.TestContext,
  options?: {
    ensureLiveBrowserPid?: (config: Parameters<typeof startCapture>[0]) => Promise<number>;
    killGraceMs?: number;
    waitTimeoutMs?: number;
    configureProc?: (proc: FakeCaptureHelper, spawnIndex: number) => void;
  },
) {
  const procs: FakeCaptureHelper[] = [];
  let nextPid = 41_000;

  setScreenCaptureHooksForTests({
    captureHelperPath: () => '/fake/capture-helper',
    killGraceMs: options?.killGraceMs ?? 50,
    waitTimeoutMs: options?.waitTimeoutMs ?? 500,
    ...(options?.ensureLiveBrowserPid
      ? { ensureLiveBrowserPid: options.ensureLiveBrowserPid }
      : {}),
    spawn: (() => {
      const proc = new FakeCaptureHelper(++nextPid);
      const index = procs.length;
      procs.push(proc);
      options?.configureProc?.(proc, index);
      return proc as unknown as ChildProcess;
    }) as typeof import('node:child_process').spawn,
  });

  t.after(() => {
    stopAllCaptures();
    setScreenCaptureHooksForTests();
  });

  return { procs };
}

test('add_failed terminates idle capture-helper instead of leaking it', async (t) => {
  const { procs } = setupFakeHelper(t);

  const startPromise = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    () => {},
  );

  assert.equal(procs.length, 1);
  const proc = procs[0]!;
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
  const proc = procs[0]!;
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await first;

  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    () => {},
  );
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
  assert.equal(procs.length, 2);
  const proc2 = procs[1]!;

  proc2.emitStderrJson({ type: 'add_failed', error: 'missing mm-a' });
  await assert.rejects(q1, /missing mm-a/);
  assert.deepEqual(proc2.signals, []);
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
  const proc = procs[0]!;
  proc.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await first;

  const second = startCapture(
    { slotId: 'mm-2', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-2' },
    () => {},
  );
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

    const proc = procs[0]!;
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
  await sleep(10);
  assert.deepEqual(events, ['resolve-pid', 'spawn']);
  assert.equal(procs.length, 1);
  const proc = procs[0]!;
  assert.deepEqual(proc.commands, ['+pid 55123']);

  proc.emitStderrJson({ type: 'added', index: 0, width: 1280, height: 800 });
  await startPromise;
  assert.equal(getMacOsCaptureOwnerStatus().sessions[0]?.targetKey, '+pid 55123');
});

test('dedupe-add for queued target fails fast on add_failed and spawn error cleans up owner', async (t) => {
  const { procs } = setupFakeHelper(t, { waitTimeoutMs: 60_000 });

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

  const proc1 = procs[0]!;
  const started = Date.now();
  proc1.emitStderrJson({ type: 'add_failed', error: 'missing mm-a' });
  await assert.rejects(addA, /missing mm-a/);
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
  const proc2 = procs[1]!;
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

  assert.equal(procs.length, 1);
  const proc1 = procs[0]!;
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
  const proc2 = procs[1]!;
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

  const proc = procs[0]!;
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

test('delayed exit of old capture-helper cannot clobber newly spawned machineCapture', async (t) => {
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
  const proc1 = procs[0]!;
  proc1.emitStderrJson({ type: 'add_failed', error: 'not ready yet' });
  await assert.rejects(first, /not ready yet/);
  assert.deepEqual(proc1.signals, ['SIGTERM']);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);

  // Spawn a replacement capture-helper before proc1 finishes exiting.
  const second = startCapture(
    { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
    () => {},
  );
  assert.equal(procs.length, 2);
  const proc2 = procs[1]!;
  proc2.emitStderrJson({ type: 'added', index: 0, width: 390, height: 844 });
  await second;

  // Now proc1 finally exits — it must NOT clear machineCapture pointing at proc2.
  proc1.finish(0, 'SIGTERM');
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
  const proc1 = procs[0]!;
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
  const proc2 = procs[1]!;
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

  const proc = procs[0]!;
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
  const pidFile = path.join(dir, 'helper.pid');
  const helperBin = path.join(dir, 'capture-helper');
  writeFileSync(
    helperBin,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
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
    killGraceMs: 120,
  });

  t.after(() => {
    stopAllCaptures();
    setScreenCaptureHooksForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  await assert.rejects(
    startCapture(
      { slotId: 'mm-1', platform: 'ios', windowAppName: 'Simulator', iosWindowName: 'mm-1' },
      () => {},
    ),
    /no window matching mm-1 in Simulator/,
  );

  const helperPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(helperPid) && helperPid > 0);

  // Wait for SIGKILL grace period + OS reap.
  let alive = true;
  for (let i = 0; i < 30; i += 1) {
    try {
      process.kill(helperPid, 0);
    } catch {
      alive = false;
      break;
    }
    await sleep(30);
  }
  assert.equal(alive, false, `helper pid ${helperPid} should have been killed by SIGKILL`);
  assert.equal(getMacOsCaptureOwnerStatus().helperPid, null);
});
