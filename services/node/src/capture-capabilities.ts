// What this node can capture, declared to the gateway at registration: capture-helper's own
// doctor decides, and only on macOS.
import {
  ACCESSIBILITY_NOT_TRUSTED,
  type ExecResult,
  type RecipeRuntimeCapabilityDeclaration,
} from '@farmslot/protocol';

import { captureHelperPath } from './commands/capture-helper-path.js';
import { exec } from './commands/exec.js';
import { helperSpawnEnv } from './commands/screen-helper-process.js';

/** Runs `discover` at most once at a time: callers that overlap share the running one. */
export function shareDiscovery<T>(discover: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () =>
    (running ??= discover().finally(() => {
      running = undefined;
    }));
}

interface CaptureHelperDoctorDocument {
  ok?: boolean;
  checks?: Array<{ ok?: boolean; required?: boolean; code?: string; message?: string }>;
  summary?: { requiredFailureCodes?: string[] };
}

/** The doctor's verdict. `busy`: the only required failure is another holder of ScreenCaptureKit. */
export type CaptureDoctorOutcome =
  /** `uncropped`: simulators stream, but input cannot be mapped to them. */
  | { status: 'supported'; uncropped?: string }
  | { status: 'busy'; reason: string }
  | { status: 'unsupported'; reason: string };

export interface CaptureDiscovery {
  capabilities: RecipeRuntimeCapabilityDeclaration[];
  /** Declared unsupported only because the host's capture slot was held: worth re-probing. */
  busy: boolean;
}

const CAPTURE_BUSY = 'capture_busy';
const MAX_REASON_LENGTH = 300;
/** Read from the node service's own doctor, so it names the service's grant and no terminal's. */
const ACCESSIBILITY_FIX = `${ACCESSIBILITY_NOT_TRUSTED}: simulators stream uncropped and refuse input. In System Settings → Privacy & Security → Accessibility, enable ${process.execPath}, the node binary this service runs, then restart the service`;
/** Between the 4 startup doctor attempts: a retiring deploy doctor or node broker exits in seconds. */
export const STARTUP_BUSY_RETRY_DELAYS_MS: readonly number[] = [1_000, 1_500, 2_000];
/** After registration while still busy (e.g. a recording spans the reconnect): ~30 min, then stop. */
export const RECOVERY_PROBE_DELAYS_MS: readonly number[] = [
  5_000,
  10_000,
  20_000,
  30_000,
  ...Array<number>(28).fill(60_000),
];

/**
 * Reads `capture-helper doctor --json`. The doctor prints its structured report on stdout and
 * exits non-zero whenever a required check fails, so the report is read regardless of exit code.
 */
export function parseDoctorResult(result: ExecResult): CaptureDoctorOutcome {
  const doctor = parseDoctorDocument(result.stdout);
  if (!doctor) {
    if (result.exitCode === 0)
      return { status: 'unsupported', reason: 'capture-helper doctor printed no JSON report' };
    const detail =
      firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.exitCode}`;
    return { status: 'unsupported', reason: `capture-helper doctor failed: ${detail}` };
  }
  if (doctor.ok !== false && result.exitCode === 0) {
    const denied = doctor.checks?.some(
      (check) => check.ok === false && check.code === ACCESSIBILITY_NOT_TRUSTED,
    );
    return denied ? { status: 'supported', uncropped: ACCESSIBILITY_FIX } : { status: 'supported' };
  }
  const failed = (doctor.checks ?? []).filter((check) => check.required && check.ok === false);
  const codes = failed.length
    ? failed.map((check) => check.code)
    : (doctor.summary?.requiredFailureCodes ?? []);
  const reason = clip(
    failed
      .map((check) => check.message ?? check.code)
      .filter(Boolean)
      .join('; ') ||
      codes.filter(Boolean).join('; ') ||
      `capture-helper doctor reported required failures (exit ${result.exitCode})`,
  );
  const busy = codes.length > 0 && codes.every((code) => code === CAPTURE_BUSY);
  return { status: busy ? 'busy' : 'unsupported', reason };
}

function parseDoctorDocument(stdout: string): CaptureHelperDoctorDocument | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as CaptureHelperDoctorDocument)
      : undefined;
  } catch {
    // Not a report (an older helper, or a crash before printing): the caller falls back to the
    // first line of the output as the reason.
    return undefined;
  }
}

function firstLine(text: string): string {
  return clip(
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? '',
  );
}

function clip(text: string): string {
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;
}

async function runDoctor(): Promise<CaptureDoctorOutcome> {
  if (process.platform !== 'darwin') {
    return { status: 'unsupported', reason: 'capture-helper capture is macOS-only' };
  }
  try {
    const helper = shellQuote(captureHelperPath());
    // The broker this starts holds the host's capture lock while idle: on another socket it would
    // refuse the node's own streams for the first seconds after a (re)connect.
    const socket = shellQuote(helperSpawnEnv(2).CAPTURE_HELPER_SOCKET ?? '');
    return parseDoctorResult(
      await exec({
        cmd: `CAPTURE_HELPER_SOCKET=${socket} ${helper} doctor --json`,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      }),
    );
  } catch (error) {
    // Capability discovery is recoverable: report unsupported status so the gateway can show
    // the install/permission problem instead of hiding the node.
    return {
      status: 'unsupported',
      reason: `capture-helper doctor failed: ${errorMessage(error)}`,
    };
  }
}

/** One doctor at a time: the startup retries and the background re-probe never overlap. */
const probeDoctor = shareDiscovery(runDoctor);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs the doctor, retrying only while capture-helper reports `capture_busy` alone. Any other
 * outcome returns at once.
 */
export async function discoverCapture(
  probe: () => Promise<CaptureDoctorOutcome> = probeDoctor,
  retryDelaysMs: readonly number[] = STARTUP_BUSY_RETRY_DELAYS_MS,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<CaptureDiscovery> {
  let outcome = await probe();
  for (const delay of retryDelaysMs) {
    if (outcome.status !== 'busy') break;
    await wait(delay);
    outcome = await probe();
  }
  return {
    capabilities: outcomeCapabilities(outcome),
    busy: outcome.status === 'busy',
  };
}

/**
 * After a registration that declared capture unsupported because the host was busy, re-probes on
 * `delaysMs` until the doctor reports capture supported, then calls `redeclare`. Only a confirmed
 * `supported` counts: a timeout or crash says nothing about the capture slot. `redeclare` returns
 * false to defer (the node is busy with other work), and the watch keeps going. Gives up after the
 * last delay. Returns a stop function; after it runs, `redeclare` is never called.
 */
export function watchCaptureBusyRecovery(
  redeclare: () => boolean,
  probe: () => Promise<CaptureDoctorOutcome> = probeDoctor,
  delaysMs: readonly number[] = RECOVERY_PROBE_DELAYS_MS,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  const schedule = () => {
    const delay = delaysMs[attempt++];
    if (delay === undefined) {
      console.warn(
        '[capture] capture stays unsupported until the next reconnect: re-probe gave up',
      );
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void probe().then((outcome) => {
        if (stopped) return;
        if (outcome.status !== 'supported' || !redeclare()) schedule();
      });
    }, delay);
    timer.unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
}

/** Owns the node's single busy-recovery watch: tracking a registration replaces the previous one. */
export class CaptureBusyRecovery {
  #stop: (() => void) | undefined;
  #disposed = false;

  constructor(
    private readonly probe: () => Promise<CaptureDoctorOutcome> = probeDoctor,
    private readonly delaysMs: readonly number[] = RECOVERY_PROBE_DELAYS_MS,
  ) {}

  /** Follows a registration's discovery: watches only when it was declared busy. */
  track(discovery: CaptureDiscovery, redeclare: () => boolean): void {
    this.disarm();
    if (!discovery.busy || this.#disposed) return;
    this.#stop = watchCaptureBusyRecovery(
      () => {
        const done = redeclare();
        if (done) this.#stop = undefined;
        return done;
      },
      this.probe,
      this.delaysMs,
    );
  }

  disarm(): void {
    this.#stop?.();
    this.#stop = undefined;
  }

  /** Shutdown: disarms, and a handshake still finishing can never arm a new watch. */
  dispose(): void {
    this.#disposed = true;
    this.disarm();
  }
}

function outcomeCapabilities(outcome: CaptureDoctorOutcome): RecipeRuntimeCapabilityDeclaration[] {
  if (outcome.status !== 'supported') return captureCapabilities('unsupported', outcome.reason);
  const { uncropped } = outcome;
  if (!uncropped) return captureCapabilities('supported');
  console.warn(`[capture] ${uncropped}`);
  return captureCapabilities('supported').map((entry) =>
    entry.capability === 'capture.stream'
      ? { ...entry, status: 'partial', reason: uncropped }
      : entry,
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function captureCapabilities(
  status: RecipeRuntimeCapabilityDeclaration['status'],
  reason?: string,
): RecipeRuntimeCapabilityDeclaration[] {
  const unsupported = status === 'unsupported';
  return [
    {
      capability: 'capture.screenshot',
      status,
      provider: 'capture-helper',
      ...(unsupported ? { reason } : { platforms: ['macos'], artifactTypes: ['image/png'] }),
    },
    {
      capability: 'capture.stream',
      status,
      provider: 'capture-helper',
      ...(unsupported ? { reason } : { platforms: ['macos'], modes: ['framed-h264'] }),
    },
    {
      capability: 'record.video',
      status,
      provider: 'capture-helper',
      ...(unsupported
        ? { reason }
        : { platforms: ['macos'], modes: ['full_run'], artifactTypes: ['video/mp4'] }),
    },
  ];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The node's capture capabilities. Never rejects. Connection attempts that overlap share one
 * discovery, so a reconnect never starts a second doctor while one is running.
 */
export const discoverCaptureCapabilities = shareDiscovery(() => discoverCapture());
