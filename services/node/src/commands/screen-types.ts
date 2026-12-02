import type { SpawnOptions } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import type { Readable, Writable } from 'node:stream';

import type { H264FrameSplitter } from '@farmslot/capabilities/screen-h264';
import type { BrowserContextParams } from '@farmslot/protocol';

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
}

export interface AndroidCapture {
  proc: CaptureChildProcess;
  slotId: string;
  frameKey: string;
  width: number;
  height: number;
  h264: H264FrameSplitter;
  onFrame: (frame: Buffer) => void;
  restartCount: number;
  config: ScreenCaptureConfig;
}

export interface TargetSelector {
  rawCommand: string;
  windowName?: string;
  appName?: string;
  pid?: number;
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
  onFrame: (frame: Buffer) => void;
  stats: SinkStats;
}

export interface ProbeSink {
  key: string;
  sinkType: 'probe';
  slotId: string;
  probeId: string;
  stats: SinkStats;
  lastFrameAtMs: number;
}

export interface RecordingSink {
  key: string;
  sinkType: 'record';
  slotId: string;
  recordingId: string;
  fifoPath: string;
  minFrameIntervalMs: number;
  lastWriteAtMs: number;
  latestChunk: Buffer | null;
  tickTimer: ReturnType<typeof setInterval> | null;
  writer: WriteStream;
  queue: Buffer[];
  queueBytes: number;
  backpressured: boolean;
  maxQueueBytes: number;
  stats: SinkStats;
  droppedDueToBackpressure: boolean;
}

export type CaptureSink = StreamSink | ProbeSink | RecordingSink;

export interface MacWindowSession {
  targetKey: string;
  sessionId: string;
  selector: TargetSelector;
  maxFps: number;
  maxSize: number;
  windowIndex: number;
  width: number;
  height: number;
  sinks: Map<string, CaptureSink>;
  lastPayload: Uint8Array | null;
  lastKeyFrame: boolean;
}

export interface PendingAddWaiter {
  resolve: (session: MacWindowSession) => void;
  reject: (err: Error) => void;
}

export interface PendingAdd {
  targetKey: string;
  selector: TargetSelector;
  firstSink: CaptureSink;
  key: string;
  slotId: string;
  resolve: (session: MacWindowSession) => void;
  reject: (err: Error) => void;
  waiters: PendingAddWaiter[];
}

export interface MachineCapture {
  proc: CaptureChildProcess;
  maxFps: number;
  maxSize: number;
  sessions: Map<string, MacWindowSession>;
  sinkToTarget: Map<string, string>;
  windowIndexToTarget: Map<number, string>;
  buffer: Buffer;
  pendingAdd: PendingAdd | null;
  addQueue: Array<PendingAdd & { config: ScreenCaptureConfig }>;
  nextSessionOrdinal: number;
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
