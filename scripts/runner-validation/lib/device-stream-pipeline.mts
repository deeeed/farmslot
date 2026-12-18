// device-stream-pipeline.mts — ADR-081 bench plumbing. Wires the REAL node capture owner
// (`services/node` screen module → capture-helper v2 / scrcpy-server) through the REAL gateway
// per-viewer delivery (`screen-subscribers` + `screen-gop-cache`) to in-process viewer sockets that
// record every 0xDE frame. Only the WebSocket hops are replaced by in-memory sockets whose
// `bufferedAmount` the bench controls (slow-viewer isolation).

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

import {
  decodeNodeFrameV2,
  decodeStreamFrameV2,
  type ScreenStreamTier,
  type StreamFrameV2,
} from '../../../packages/protocol/src/index.js';
import { GopCache } from '../../../services/gateway/src/runtime/screen-gop-cache.js';
import {
  admitScreenSubscriber,
  createScreenSubscriber,
  KeyframeRequestCoalescer,
  type ScreenFrame,
  type ScreenSubscriber,
} from '../../../services/gateway/src/runtime/screen-subscribers.js';
import * as screen from '../../../services/node/src/commands/screen.js';

export interface ReceivedFrame extends StreamFrameV2 {
  atMs: number;
}

export interface BenchViewer {
  name: string;
  frames: ReceivedFrame[];
  sub: ScreenSubscriber;
  bufferedAmount: number;
  joinedAtMs: number;
}

export interface SourceSpec {
  slotId: string;
  platform: 'ios' | 'android';
  tier: ScreenStreamTier;
  targetPid?: number;
  androidSerial?: string;
}

export const nowMs = (): number => performance.now();
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Gateway-side fan-out for one real node capture source. */
export class BenchSource {
  readonly viewers: BenchViewer[] = [];
  readonly captureGens = new Set<number>();
  nodeFrames = 0;
  /** False once the node answered a keyframe request with `supported:false` (passive Android). */
  idrSupported: boolean | null = null;
  private readonly gop = new GopCache();
  private readonly keyframes = new KeyframeRequestCoalescer(() => {
    this.idrSupported = screen.requestCaptureIdr({
      slotId: this.spec.slotId,
      platform: this.spec.platform,
    }).supported;
  });

  constructor(readonly spec: SourceSpec) {}

  ingest(bytes: Uint8Array): void {
    const frame: ScreenFrame | null = decodeNodeFrameV2(bytes);
    if (!frame) throw new Error('bench received a non-0xAE node frame');
    this.nodeFrames++;
    this.captureGens.add(frame.captureGen);
    this.gop.push(frame);
    for (const viewer of this.viewers) viewer.sub.handler(frame);
  }

  addViewer(name: string, tier: ScreenStreamTier): BenchViewer {
    const frames: ReceivedFrame[] = [];
    const state = { bufferedAmount: 0 };
    const socket = {
      readyState: 1,
      get bufferedAmount() {
        return state.bufferedAmount;
      },
      send(data: Uint8Array) {
        frames.push({ ...decodeStreamFrameV2(data), atMs: nowMs() });
      },
    };
    const sub = createScreenSubscriber(
      {
        ws: socket,
        resourceIndex: this.viewers.length % 8,
        protocolVersion: 2,
        requestedTier: tier,
      },
      { streamTier: () => this.spec.tier, requestKeyframe: () => this.keyframes.request() },
    );
    const viewer: BenchViewer = {
      name,
      frames,
      sub,
      joinedAtMs: nowMs(),
      get bufferedAmount() {
        return state.bufferedAmount;
      },
      set bufferedAmount(value: number) {
        state.bufferedAmount = value;
      },
    };
    this.viewers.push(viewer);
    admitScreenSubscriber(sub);
    if (this.idrSupported === false) for (const frame of this.gop.replay()) sub.handler(frame);
    this.keyframes.request();
    return viewer;
  }

  stop(): void {
    this.keyframes.dispose();
    screen.stopCapture(this.spec.slotId);
  }
}

/** Starts the real node capture for `spec` and returns the gateway-side fan-out. */
export async function startBenchSource(spec: SourceSpec): Promise<BenchSource> {
  const source = new BenchSource(spec);
  await screen.startCapture(
    {
      slotId: spec.slotId,
      platform: spec.platform,
      protocolVersion: 2,
      tier: spec.tier,
      consumerId: 'bench',
      frameKey: `${spec.slotId}:bench`,
      ...(spec.targetPid ? { targetPid: spec.targetPid } : {}),
      ...(spec.androidSerial ? { androidSerial: spec.androidSerial } : {}),
    },
    { bufferedAmount: () => 0, send: (bytes: Uint8Array) => source.ingest(bytes) },
  );
  return source;
}

export async function firstKeyframeMs(
  viewer: BenchViewer,
  timeoutMs: number,
): Promise<number | null> {
  const deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    const key = viewer.frames.find((f) => f.keyFrame);
    if (key) return key.atMs - viewer.joinedAtMs;
    await sleep(2);
  }
  return null;
}

export function fpsBetween(viewer: BenchViewer, fromMs: number, toMs: number): number {
  const count = viewer.frames.filter((f) => f.atMs >= fromMs && f.atMs < toMs).length;
  return count / ((toMs - fromMs) / 1000);
}

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? Number.NaN;
}

/** Writes the viewer's Annex B stream (from its first keyframe) and asks ffmpeg to decode it. */
export function decodeCheck(
  frames: ReceivedFrame[],
  path: string,
): { decodedFrames: number; errors: string } {
  const start = frames.findIndex((f) => f.keyFrame);
  const chain = start < 0 ? [] : frames.slice(start);
  writeFileSync(path, Buffer.concat(chain.map((f) => Buffer.from(f.payload))));
  return decodeFile(path);
}

export function decodeFile(path: string): { decodedFrames: number; errors: string } {
  let errors = '';
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (err) {
    errors = String((err as { stderr?: Buffer }).stderr ?? err).trim();
  }
  const probe = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      path,
    ],
    { encoding: 'utf8' },
  ).trim();
  return { decodedFrames: Number.parseInt(probe, 10) || 0, errors: errors || 'none' };
}

export { screen };
