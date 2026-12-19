// One scrcpy-server v3.1 video session (ADR-081 §3.3): verify + push the pinned JAR, open an
// owned forward tunnel, launch the server (read-only, or with the control socket once control
// is authorized), connect with retry until the dummy byte arrives, parse the preamble and
// stream assembled frames.
// Teardown closes the socket, SIGTERM->SIGKILLs the adb shell child, removes the forward
// and its state record. The supervisor in screen-android.ts owns restarts.

import { type ChildProcess, spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';

import {
  SCRCPY_SERVER_VERSION,
  scrcpyServerJarPath,
  verifyScrcpyServerJar,
} from '@farmslot/capabilities/scrcpy-server';
import type { ScreenStreamTierProfile } from '@farmslot/protocol';

import { ScrcpyControlChannel } from './scrcpy-control-channel.js';
import {
  type AdbRunner,
  createScrcpyForward,
  removeScrcpyForward,
  runAdb,
  type ScrcpyForwardRecord,
} from './scrcpy-forwards.js';
import {
  type AssembledFrame,
  createScrcpyFrameAssembler,
  createScrcpyStreamParser,
  type ScrcpyFrameAssembler,
  type ScrcpyPreamble,
} from './scrcpy-stream-parser.js';

export const SCRCPY_DEVICE_JAR_PATH = `/data/local/tmp/farmslot-scrcpy-server-v${SCRCPY_SERVER_VERSION}.jar`;
const CONNECT_DEADLINE_MS = 10_000;
const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;
const CONNECT_RETRY_DELAY_MS = 100;
const PREAMBLE_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;
const CONTROL_DRAIN_MS = 2_000;
const OUTPUT_TAIL_BYTES = 2_048;

export interface ScrcpySessionOptions {
  runner: AdbRunner;
  serial: string;
  profile: ScreenStreamTierProfile;
  captureGen: number;
  /** geomGen of the first frame; the assembler bumps it on every SPS dimension change. */
  geomGen: number;
  /** Opens the control socket; only for an authorized control session. */
  interactive: boolean;
  onFrame(frame: AssembledFrame): void;
  /** Unexpected end (socket closed, server exited, protocol error); never fires after stop(). */
  onEnded(error: Error): void;
  log(action: string, detail?: string): void;
}

export interface ScrcpySession {
  readonly scid: string;
  readonly localPort: number;
  readonly preamble: ScrcpyPreamble;
  readonly assembler: ScrcpyFrameAssembler;
  /** Date.now() when the preamble was parsed. */
  readonly startedAt: number;
  /** Date.now() of the last packet (config or video) read from the socket; 0 before the first. */
  readonly lastPacketAt: number;
  /** Null for a passive session. */
  readonly control: ScrcpyControlChannel | null;
  stop(): Promise<void>;
}

/** Exactly ADR-081 §3.3: never wakes the device or syncs its clipboard. Passive by default. */
export function scrcpyServerArgs(
  scid: string,
  profile: ScreenStreamTierProfile,
  interactive = false,
): string[] {
  return [
    `CLASSPATH=${SCRCPY_DEVICE_JAR_PATH}`,
    'app_process',
    '/',
    'com.genymobile.scrcpy.Server',
    SCRCPY_SERVER_VERSION,
    `scid=${scid}`,
    'log_level=warn',
    'tunnel_forward=true',
    'video=true',
    'audio=false',
    `control=${interactive}`,
    'cleanup=true',
    'power_on=false',
    'clipboard_autosync=false',
    'power_off_on_close=false',
    'video_codec=h264',
    `max_size=${profile.maxSize}`,
    `max_fps=${profile.maxFps}`,
    `video_bit_rate=${profile.bitrateBps}`,
    'send_frame_meta=true',
    'send_codec_meta=true',
    'send_device_meta=true',
    'raw_stream=false',
    'video_codec_options=i-frame-interval=2',
  ];
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (childExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function killChild(child: ChildProcess): Promise<void> {
  if (childExited(child)) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, KILL_GRACE_MS)) return;
  child.kill('SIGKILL');
  await waitForExit(child, KILL_GRACE_MS);
}

/** One attempt: resolves the socket plus its first chunk, or null when adb closed it first. */
function connectOnce(port: number): Promise<{ socket: Socket; first: Buffer } | null> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (result: { socket: Socket; first: Buffer } | null) => {
      clearTimeout(timer);
      socket.removeAllListeners('data').removeAllListeners('close');
      socket.removeAllListeners('error');
      if (!result) socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), CONNECT_ATTEMPT_TIMEOUT_MS);
    socket.once('data', (first: Buffer) => {
      socket.pause();
      finish({ socket, first });
    });
    // Before the server listens, adb accepts and immediately closes: retry.
    socket.once('close', () => finish(null));
    socket.once('error', () => finish(null));
  });
}

/** Retries until the server's dummy byte arrives (it needs time to start listening). */
async function connectWithRetry(
  port: number,
  serverExit: () => Error | null,
): Promise<{ socket: Socket; first: Buffer }> {
  const deadline = Date.now() + CONNECT_DEADLINE_MS;
  while (Date.now() < deadline) {
    const exited = serverExit();
    if (exited) throw exited;
    const result = await connectOnce(port);
    if (result) return result;
    await delay(CONNECT_RETRY_DELAY_MS);
  }
  throw new Error(
    `scrcpy server on tcp:${port} sent no dummy byte within ${CONNECT_DEADLINE_MS} ms`,
  );
}

function launchServer(opts: ScrcpySessionOptions, scid: string) {
  const child = spawn(
    opts.runner.adb,
    ['-s', opts.serial, 'shell', ...scrcpyServerArgs(scid, opts.profile, opts.interactive)],
    { env: opts.runner.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let tail = '';
  const onOutput = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    tail = (tail + text).slice(-OUTPUT_TAIL_BYTES);
    for (const line of text.split('\n')) if (line.trim()) opts.log('scrcpy-server', line.trim());
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  let exitError: Error | null = null;
  child.once('error', (error) => {
    exitError = error;
  });
  child.once('exit', (code, signal) => {
    exitError ??= new Error(
      `scrcpy server exited (code=${code ?? 'null'} signal=${signal ?? 'null'}): ${tail.trim()}`,
    );
  });
  return { child, exitError: () => exitError };
}

function waitForPreamble(parserReady: Promise<ScrcpyPreamble>): Promise<ScrcpyPreamble> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`scrcpy preamble not received within ${PREAMBLE_TIMEOUT_MS} ms`)),
      PREAMBLE_TIMEOUT_MS,
    );
  });
  return Promise.race([parserReady, timeout]).finally(() => clearTimeout(timer));
}

interface SessionResources {
  forward?: ScrcpyForwardRecord;
  child?: ChildProcess;
  socket?: Socket;
  control?: ScrcpyControlChannel;
}

async function teardown(opts: ScrcpySessionOptions, res: SessionResources): Promise<void> {
  if (res.control) {
    await res.control.close();
    // The server reads every queued event, then exits on the closed control socket. Killing it
    // earlier could lose the release of a held finger.
    if (res.child && !(await waitForExit(res.child, CONTROL_DRAIN_MS))) {
      opts.log('scrcpy-control-drain-timeout');
    }
  }
  res.socket?.destroy();
  if (res.child) await killChild(res.child);
  if (!res.forward) return;
  try {
    await removeScrcpyForward(opts.runner, res.forward);
  } catch (error) {
    // The record stays in scrcpy-forwards.json, so the next sweep retries the removal.
    opts.log('forward-remove-failed', error instanceof Error ? error.message : String(error));
  }
}

interface StreamState {
  lastPacketAt: number;
  assembler?: ScrcpyFrameAssembler;
  /** Reports an unexpected end once the session has started (startup failures throw). */
  ended(error: Error): void;
}

/** Streams the socket through parser + assembler; wires unexpected-end reporting. */
function streamSocket(
  opts: ScrcpySessionOptions,
  socket: Socket,
  first: Buffer,
  state: StreamState,
): Promise<ScrcpyPreamble> {
  return new Promise<ScrcpyPreamble>((resolve, reject) => {
    const parser = createScrcpyStreamParser({
      onPreamble(preamble) {
        state.assembler = createScrcpyFrameAssembler(preamble, opts.geomGen);
        resolve(preamble);
      },
      onPacket(packet) {
        state.lastPacketAt = Date.now();
        const frame = state.assembler?.push(packet);
        if (frame) opts.onFrame(frame);
      },
    });
    const fail = (error: Error) => {
      reject(error);
      state.ended(error);
    };
    const feed = (chunk: Buffer) => {
      try {
        parser.push(chunk);
      } catch (error) {
        socket.destroy();
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    socket.on('data', feed);
    socket.once('error', (error) => fail(error));
    socket.once('close', () => fail(new Error('scrcpy video socket closed')));
    feed(first);
    socket.resume();
  });
}

export async function startScrcpySession(opts: ScrcpySessionOptions): Promise<ScrcpySession> {
  const res: SessionResources = {};
  let stopping: Promise<void> | null = null;
  let started = false;
  let endedReported = false;
  const state: StreamState = {
    lastPacketAt: 0,
    ended(error) {
      if (!started || stopping || endedReported) return;
      endedReported = true;
      opts.onEnded(error);
    },
  };
  const stop = () => (stopping ??= teardown(opts, res));
  try {
    const jar = scrcpyServerJarPath();
    await verifyScrcpyServerJar(jar);
    await runAdb(opts.runner, ['-s', opts.serial, 'push', jar, SCRCPY_DEVICE_JAR_PATH]);
    const forward = await createScrcpyForward(opts.runner, opts.serial, opts.captureGen);
    res.forward = forward;
    const server = launchServer(opts, forward.scid);
    res.child = server.child;
    const { socket, first } = await connectWithRetry(forward.localPort, server.exitError);
    res.socket = socket;
    if (opts.interactive) {
      res.control = await ScrcpyControlChannel.connect(
        forward.localPort,
        () => state.assembler ?? { width: 0, height: 0 },
        (error) => state.ended(error),
      );
    }
    const preamble = await waitForPreamble(streamSocket(opts, socket, first, state));
    const assembler = state.assembler;
    if (!assembler) throw new Error('scrcpy preamble parsed without a frame assembler');
    started = true;
    if (socket.destroyed || res.control?.closed)
      state.ended(new Error('scrcpy socket closed during startup'));
    const serverEnded = () => state.ended(server.exitError() ?? new Error('scrcpy exited'));
    if (childExited(server.child)) serverEnded();
    else server.child.once('exit', serverEnded);
    opts.log('scrcpy-started', `scid=${forward.scid} port=${forward.localPort}`);
    return {
      scid: forward.scid,
      localPort: forward.localPort,
      preamble,
      assembler,
      startedAt: Date.now(),
      control: res.control ?? null,
      get lastPacketAt() {
        return state.lastPacketAt;
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
