import type { SpawnOptions } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import type { Readable, Writable } from 'node:stream';

import type { BrowserContextParams, ScreenStreamTier } from '@farmslot/protocol';

import type { UntrustedReasons } from './untrusted-reason.js';

export interface CaptureChildProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'spawn', listener: () => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type CaptureProcessSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => CaptureChildProcess;

/** The macOS app that shows iOS simulator windows for the node's selected Xcode. */
export interface SimulatorViewer {
  kind: 'device-hub' | 'simulator';
  /** Window owner name as macOS reports it: capture-helper compares it exactly. */
  appName: 'Device Hub' | 'Simulator';
  appPath: string;
}

export interface ScreenCaptureConfig extends BrowserContextParams {
  slotId: string;
  platform: string;
  resourceId?: string;
  frameKey?: string;
  maxFps?: number;
  maxSize?: number;
  windowAppName?: string;
  iosWindowName?: string;
  androidSerial?: string;
  targetPid?: number;
  /** 2 → the node emits 0xAE frames for this consumer; absent → legacy 0xAF. */
  protocolVersion?: number;
  tier?: ScreenStreamTier;
  /** Stable per gateway subscriber; defaults to the frame routing key. */
  consumerId?: string;
}

/** Where a stream consumer's encoded frames go (the gateway WebSocket in production). */
export interface StreamTransport {
  send(frame: Uint8Array): void;
  bufferedAmount(): number;
}

/** Canonical capture target. `targetId` keys the per-target consumer table. */
export interface TargetSelector {
  targetId: string;
  pid?: number;
  windowName?: string;
  appName?: string;
  /** Booted simulator UDID: enables the helper's content crop. */
  udid?: string;
}

/** One access unit from a capture source plus its v2 metadata. */
export interface SourceFrame {
  payload: Uint8Array;
  keyFrame: boolean;
  discontinuity: boolean;
  ptsUs: number;
}

/** What sinks need from the source they are attached to. */
export interface FrameSource {
  readonly width: number;
  readonly height: number;
  readonly captureGen: number;
  readonly geomGen: number;
  readonly geometryTrusted: boolean;
  /** Why the helper could not crop to the device screen in this geometry; an older one does not say. */
  whyUntrusted?(geomGen: number): Promise<string | undefined>;
  /** Tier the arbiter selected (may still be switching). */
  readonly effectiveTier: ScreenStreamTier;
  /** Tier the encoder confirmed it runs at; 0xAE frames carry it in-band (focusTier flag). */
  readonly appliedTier: ScreenStreamTier;
  requestIdr(kind: IdrRequestKind): void;
}

export type IdrRequestKind = 'explicit' | 'congestion';

/** Time source for IDR coalescing; tests drive it manually. */
export interface IdrClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

export interface IdrThrottle {
  clock: IdrClock;
  lastSentAtMs: number;
  lastCongestionAtMs: number;
  /** Cancels the scheduled trailing request. */
  trailing: (() => void) | null;
  trailingDueAtMs: number;
  /** The scheduled trailing request carries a congestion request. */
  trailingCongestion: boolean;
}

export interface SinkStats {
  frames: number;
  bytes: number;
  droppedFrames: number;
}

export interface StreamSink {
  key: string;
  sinkType: 'stream';
  slotId: string;
  frameKey: string;
  /** Wire envelope for this consumer: 2 → 0xAE, 1 → 0xAF. */
  wireVersion: 1 | 2;
  requestedTier: ScreenStreamTier;
  transport: StreamTransport;
  /** Target-identifying subscribe inputs; an upsert with the same value skips re-resolution. */
  targetSignature: string;
  seq: number;
  /** Drop deltas until the next keyframe (late join or Hop 2 congestion). */
  awaitingKeyframe: boolean;
  /** Set the discontinuity flag on the keyframe that ends a congestion drop. */
  pendingDiscontinuity: boolean;
  stats: SinkStats;
}

export interface ProbeSink {
  key: string;
  sinkType: 'probe';
  slotId: string;
  probeId: string;
  requestedTier: ScreenStreamTier;
  stats: SinkStats;
  lastFrameAtMs: number;
}

export interface RecordingSink {
  key: string;
  sinkType: 'record';
  slotId: string;
  recordingId: string;
  fifoPath: string;
  requestedTier: ScreenStreamTier;
  writer: WriteStream;
  queue: Buffer[];
  queueBytes: number;
  backpressured: boolean;
  maxQueueBytes: number;
  stats: SinkStats;
  /** Recording starts at a keyframe so the file decodes from its first byte. */
  awaitingKeyframe: boolean;
  failure: string | null;
}

export type CaptureSink = StreamSink | ProbeSink | RecordingSink;

export interface MacWindowSession extends FrameSource {
  targetKey: string;
  sessionId: string;
  selector: TargetSelector;
  windowIndex: number;
  /** Helper slot generation (v2 `add` generation); the 0xAE captureGen. */
  generation: number;
  width: number;
  height: number;
  geomGen: number;
  geometryTrusted: boolean;
  untrusted: UntrustedReasons;
  effectiveTier: ScreenStreamTier;
  /** Confirmed by the helper's `added`/`reconfigured` event. */
  appliedTier: ScreenStreamTier;
  sinks: Map<string, CaptureSink>;
  idr: IdrThrottle;
  disposed: boolean;
}

export interface PendingAddWaiter {
  resolve: (session: MacWindowSession) => void;
  reject: (err: Error) => void;
}

export interface PendingAdd {
  targetKey: string;
  selector: TargetSelector;
  tier: ScreenStreamTier;
  generation: number;
  firstSink: CaptureSink;
  key: string;
  slotId: string;
  resolve: (session: MacWindowSession) => void;
  reject: (err: Error) => void;
  waiters: PendingAddWaiter[];
}

/** `negotiating` until the helper's `hello` arrives or the v1 fallback spawns. */
export type HelperProtocolState = 'negotiating' | 1 | 2;

export interface MachineCapture {
  proc: CaptureChildProcess;
  protocol: HelperProtocolState;
  helloTimer: ReturnType<typeof setTimeout> | null;
  /** A pre-`hello` failure that is not "old helper" (e.g. capture_busy): no v1 fallback. */
  negotiationError: Error | null;
  /** Relaunches spent on a host whose capture slot was busy before `hello`. */
  busyRetries: number;
  sessions: Map<string, MacWindowSession>;
  sinkToTarget: Map<string, string>;
  windowIndexToTarget: Map<number, string>;
  buffer: Buffer;
  pendingAdd: PendingAdd | null;
  addQueue: PendingAdd[];
  nextSessionOrdinal: number;
  nextGeneration: number;
  disposed: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  rejectExit: (err: Error) => void;
  retireError: Error | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

export interface StartRecordingParams {
  recordingId: string;
  outputPath: string;
  windowName?: string;
  appName?: string;
  targetPid?: number;
  maxFps?: number;
  maxSize?: number;
}

export interface StartProbeParams {
  probeId: string;
  windowName?: string;
  appName?: string;
  targetPid?: number;
  maxFps?: number;
  maxSize?: number;
}
