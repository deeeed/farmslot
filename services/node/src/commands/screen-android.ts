// ADR-081 §3.3 Android passive stream source: supervises scrcpy-server v3.1 sessions
// (scrcpy-session.ts) for one device serial. No 180 s cap: the supervisor restarts with
// backoff (250 ms -> 5 s) while not stopped, reconnects when no packet arrives for > 4 s
// (doubling per consecutive stall up to 60 s, since static screens emit nothing),
// and bumps captureGen (+ geomGen, discontinuity) on every (re)start. Phase 1 is passive:
// the control socket is never opened, so explicit IDR requests are unsupported.

import type { ScreenStreamTierProfile } from '@farmslot/protocol';

import { resolveAdbBinary } from './adb-path.js';
import { resolveLoginEnvironment } from './exec.js';
import {
  type AdbRunner,
  runAdb,
  setScrcpyForwardsStateFileForTests,
  sweepRecordedScrcpyForwards,
} from './scrcpy-forwards.js';
import { type ScrcpySession, startScrcpySession } from './scrcpy-session.js';
import type { AssembledFrame } from './scrcpy-stream-parser.js';

export interface AndroidVideoFrame {
  /** Annex B, 4-byte start codes; keyframes = cached config (SPS+PPS) + IDR. */
  payload: Uint8Array;
  keyFrame: boolean;
  /** Device PTS in µs. */
  ptsUs: number;
  /** Current coded dims parsed from the latest config SPS. */
  width: number;
  height: number;
  /** Bumps on every (re)start of the scrcpy server (u16 wrap). */
  captureGen: number;
  /** Bumps on every dimension change (rotation) and on restart. */
  geomGen: number;
  /** True on the first frame after a (re)start. */
  discontinuity: boolean;
}

export interface AndroidSourceOptions {
  serial: string;
  profile: ScreenStreamTierProfile;
  onFrame(frame: AndroidVideoFrame): void;
  /** Supervisor gave up (adb missing, device gone for good). */
  onFatal?(error: Error): void;
  log?(action: string, detail?: string): void;
}

export interface AndroidSource {
  readonly serial: string;
  readonly captureGen: number;
  readonly width: number;
  readonly height: number;
  readonly profile: ScreenStreamTierProfile;
  /** Restarts scrcpy with the new params (new captureGen). */
  reconfigure(profile: ScreenStreamTierProfile): Promise<void>;
  /** Phase 1 passive: never opens the control socket, so no encoder reset is possible. */
  requestIdr(): { supported: false; reason: 'passive-control-disabled' };
  /** Full owned teardown (idempotent). */
  stop(): Promise<void>;
}

export interface AndroidSourceHooks {
  resolveRunner?: () => Promise<AdbRunner>;
  /** Overrides `<nodeStateDir>/scrcpy-forwards.json`. */
  stateFile?: string;
  stallMs?: number;
  /** Grace for the first packet after the preamble (encoder setup). */
  firstPacketMs?: number;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  /** A device absent from adb this long makes the supervisor give up. */
  deviceGoneFatalMs?: number;
  startAttempts?: number;
}

let hooks: AndroidSourceHooks = {};

export function setAndroidSourceHooksForTests(next?: AndroidSourceHooks): void {
  hooks = next ?? {};
  setScrcpyForwardsStateFileForTests(next?.stateFile);
}

const STALL_CHECK_INTERVAL_MS = 1_000;
/** A session that streams this long without stalling resets the stall backoff. */
const STALL_RESET_MS = 30_000;
const stallMs = () => hooks.stallMs ?? 4_000;
const firstPacketMs = () => hooks.firstPacketMs ?? 15_000;
const backoffInitialMs = () => hooks.backoffInitialMs ?? 250;
const backoffMaxMs = () => hooks.backoffMaxMs ?? 5_000;
const deviceGoneFatalMs = () => hooks.deviceGoneFatalMs ?? 60_000;

/** Generations survive source restarts so a new source for a serial never reuses one. */
const generations = new Map<string, { captureGen: number; geomGen: number }>();
/** scids of live sessions in this process; the sweep never removes these. */
const activeScids = new Set<string>();

async function resolveRunner(): Promise<AdbRunner> {
  if (hooks.resolveRunner) return hooks.resolveRunner();
  const loginEnv = await resolveLoginEnvironment();
  const env = { ...process.env, ...loginEnv };
  return { adb: resolveAdbBinary({ env, homeDir: loginEnv.HOME || undefined }), env };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function hasErrorCode(error: unknown, code: string): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ((current as NodeJS.ErrnoException).code === code) return true;
  }
  return false;
}

class SupervisedAndroidSource implements AndroidSource {
  readonly serial: string;
  profile: ScreenStreamTierProfile;
  captureGen = 0;
  width = 0;
  height = 0;
  private geomGen = 0;
  private session: ScrcpySession | null = null;
  private sessionProfile: ScreenStreamTierProfile | null = null;
  private restarting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private failures = 0;
  /** Consecutive stall restarts; each doubles the next stall threshold (static screens). */
  private stalls = 0;
  private pendingDiscontinuity = false;
  private deviceGoneSince: number | undefined;
  private stallTimer: NodeJS.Timeout | undefined;
  private wakeBackoff: (() => void) | undefined;

  constructor(
    private readonly opts: AndroidSourceOptions,
    private readonly runner: AdbRunner,
  ) {
    this.serial = opts.serial;
    this.profile = opts.profile;
  }

  private log(action: string, detail?: string): void {
    this.opts.log?.(action, `serial=${this.serial}${detail ? ` ${detail}` : ''}`);
  }

  async start(): Promise<void> {
    const attempts = hooks.startAttempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.startSession();
        break;
      } catch (error) {
        if (attempt >= attempts || hasErrorCode(error, 'ENOENT')) {
          await this.stop();
          throw error;
        }
        this.log('start-retry', `attempt=${attempt} ${toError(error).message}`);
        await this.backoff();
      }
    }
    this.stallTimer = setInterval(() => this.checkStall(), STALL_CHECK_INTERVAL_MS);
    this.stallTimer.unref();
  }

  private async startSession(): Promise<void> {
    const prev = generations.get(this.serial) ?? { captureGen: 0, geomGen: 0 };
    const captureGen = (prev.captureGen + 1) & 0xffff;
    const geomGen = (Math.max(prev.geomGen, this.geomGen) + 1) & 0xffff;
    generations.set(this.serial, { captureGen, geomGen });
    this.pendingDiscontinuity = true;
    const profile = this.profile;
    const session = await startScrcpySession({
      runner: this.runner,
      serial: this.serial,
      profile,
      captureGen,
      geomGen,
      onFrame: (frame) => this.emit(frame, captureGen),
      onEnded: (error) => {
        if (this.session === session) void this.restart(`ended: ${error.message}`, false);
      },
      log: (action, detail) => this.log(action, detail),
    });
    if (this.stopping) {
      await session.stop();
      return;
    }
    this.captureGen = captureGen;
    this.geomGen = geomGen;
    this.width = session.preamble.width;
    this.height = session.preamble.height;
    this.session = session;
    this.sessionProfile = profile;
    activeScids.add(session.scid);
    this.log(
      'android-source-started',
      `captureGen=${captureGen} geomGen=${geomGen} ${this.width}x${this.height} fps=${profile.maxFps}`,
    );
  }

  private emit(frame: AssembledFrame, captureGen: number): void {
    // Frames can arrive before startSession() publishes captureGen; later ones from a
    // replaced session are stale.
    const current = generations.get(this.serial);
    if (this.stopping || current?.captureGen !== captureGen) return;
    if (this.session && this.captureGen !== captureGen) return;
    this.failures = 0;
    this.width = frame.width;
    this.height = frame.height;
    this.geomGen = frame.geomGen;
    current.geomGen = frame.geomGen;
    const discontinuity = this.pendingDiscontinuity;
    this.pendingDiscontinuity = false;
    this.opts.onFrame({ ...frame, captureGen, discontinuity });
  }

  private checkStall(): void {
    const session = this.session;
    if (!session || this.restarting || this.stopping) return;
    const now = Date.now();
    // The first packet waits for encoder setup (seconds on a loaded software-encoder emulator).
    const first = session.lastPacketAt === 0;
    const idle = now - (first ? session.startedAt : session.lastPacketAt);
    // Some encoders emit nothing while the screen is static: double the threshold after each
    // consecutive stall restart (4 s -> 60 s) so an idle device is not restarted every 4 s.
    const threshold = first ? firstPacketMs() : Math.min(stallMs() * 2 ** this.stalls, 60_000);
    if (idle <= threshold) {
      if (!first && idle < stallMs() && now - session.startedAt > STALL_RESET_MS) this.stalls = 0;
      return;
    }
    this.stalls++;
    void this.restart(`stall idleMs=${idle} firstPacket=${first} stalls=${this.stalls}`, false);
  }

  private backoff(): Promise<void> {
    const ms = Math.min(backoffInitialMs() * 2 ** this.failures, backoffMaxMs());
    this.failures++;
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wakeBackoff = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async teardownSession(): Promise<void> {
    const session = this.session;
    this.session = null;
    if (!session) return;
    activeScids.delete(session.scid);
    await session.stop();
  }

  private restart(reason: string, immediate: boolean): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.restarting ??= this.runRestart(reason, immediate).finally(() => {
      this.restarting = null;
    });
    return this.restarting;
  }

  private async runRestart(reason: string, immediate: boolean): Promise<void> {
    this.log('android-source-restart', reason);
    await this.teardownSession();
    let skipBackoff = immediate;
    while (!this.stopping) {
      if (!skipBackoff) await this.backoff();
      skipBackoff = false;
      if (this.stopping) return;
      try {
        await this.startSession();
        this.deviceGoneSince = undefined;
        if (this.sessionProfile === this.profile || this.stopping) return;
        // reconfigure() changed the profile while this attempt was starting.
        await this.teardownSession();
        skipBackoff = true;
      } catch (error) {
        if (await this.giveUp(toError(error))) return;
      }
    }
  }

  /** Fatal when adb is missing or the device has been absent past the grace window. */
  private async giveUp(error: Error): Promise<boolean> {
    this.log('android-source-restart-failed', error.message);
    let fatal = hasErrorCode(error, 'ENOENT');
    if (!fatal) {
      try {
        await runAdb(this.runner, ['-s', this.serial, 'get-state'], 5_000);
        this.deviceGoneSince = undefined;
      } catch (stateError) {
        this.log('android-device-absent', toError(stateError).message);
        this.deviceGoneSince ??= Date.now();
        fatal = Date.now() - this.deviceGoneSince > deviceGoneFatalMs();
      }
    }
    if (!fatal) return false;
    this.opts.onFatal?.(error);
    void this.stop();
    return true;
  }

  async reconfigure(profile: ScreenStreamTierProfile): Promise<void> {
    if (this.stopping) throw new Error(`Android source ${this.serial} is stopped`);
    this.profile = profile;
    // Decision: scrcpy-server v3.1 cannot change max_fps/max_size/bit rate in place, so a tier
    // change restarts the server immediately (no backoff, ~150-250 ms). The node consumer table
    // and the gateway subscription stay attached; the new session bumps captureGen and flags
    // its first frame as a discontinuous keyframe, so viewers resync without resubscribing.
    // An in-flight restart picks the new profile up before it returns.
    await this.restart('reconfigure', true);
  }

  requestIdr(): { supported: false; reason: 'passive-control-disabled' } {
    return { supported: false, reason: 'passive-control-disabled' };
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      clearInterval(this.stallTimer);
      this.wakeBackoff?.();
      await this.restarting;
      await this.teardownSession();
      this.log('android-source-stopped');
    })();
    return this.stopping;
  }
}

/** Resolves once the first session's preamble is parsed; rejects after the start attempts fail. */
export async function startAndroidSource(opts: AndroidSourceOptions): Promise<AndroidSource> {
  const source = new SupervisedAndroidSource(opts, await resolveRunner());
  await source.start();
  return source;
}

/** Node startup: removes only forwards recorded in scrcpy-forwards.json whose owner is gone. */
export async function sweepOwnedScrcpyForwards(): Promise<{ removed: number }> {
  const { removed } = await sweepRecordedScrcpyForwards(await resolveRunner(), activeScids);
  return { removed };
}
