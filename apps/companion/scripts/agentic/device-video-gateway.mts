#!/usr/bin/env tsx
/**
 * Puts one scripted device in front of a sandbox gateway, for live proofs of the video player.
 * Every other request passes through unchanged.
 *
 *   tsx device-video-gateway.mts --port 8995 --gateway ws://127.0.0.1:8994 --clip a.h264:498x1080 --clip b.h264:1080x498
 *
 * A clip is an Annex B file and its picture size, with one slice a frame, as `adb screenrecord --output-format=h264` and
 * capture-helper write. Commands go over HTTP to the same port:
 *
 *   GET  /state         what the viewers asked for and which inputs arrived
 *   POST /clip?index=1  the next clip, as a new geometry generation (a rotation)
 *   POST /corrupt       breaks the parameter sets of the next three keyframes
 *   POST /truncate      cuts the next message short
 *   POST /pause         a still screen until the next POST /resume
 *   POST /close         ends every video connection
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

import { WebSocket, WebSocketServer } from 'ws';

import {
  type DeviceControlTakeOverResult,
  type DeviceInventoryFleetResult,
  encodeStreamFrameV2,
  Methods,
  type RequestFrame,
  type StreamSubscribeResult,
} from '@farmslot/protocol';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8995' },
    gateway: { type: 'string' },
    clip: { type: 'string', multiple: true },
    fps: { type: 'string', default: '60' },
  },
});
if (!values.gateway || !values.clip?.length)
  throw new Error('--gateway and at least one --clip are required');

interface AccessUnit {
  bytes: Buffer;
  key: boolean;
}

/** Splits at each slice, keeping parameter sets and SEI with the slice behind them. */
function accessUnits(file: string): AccessUnit[] {
  const data = readFileSync(file);
  const units: AccessUnit[] = [];
  let begin = 0;
  let slice = 0;
  for (let at = data.indexOf('000001', 0, 'hex'); at >= 0; ) {
    const start = at > 0 && data[at - 1] === 0 ? at - 1 : at;
    if (slice) {
      units.push({ bytes: data.subarray(begin, start), key: slice === 5 });
      begin = start;
      slice = 0;
    }
    const kind = data[at + 3]! & 31;
    if (kind === 1 || kind === 5) slice = kind;
    at = data.indexOf('000001', at + 3, 'hex');
  }
  if (slice) units.push({ bytes: data.subarray(begin), key: slice === 5 });
  if (!units[0]?.key) throw new Error(`${file} does not begin with a keyframe`);
  return units;
}

const DEVICE = { slotId: 'video-proof', resourceId: 'scripted' };
const RESOURCE_INDEX = 3;
const clips = values.clip.map((clip) => {
  const [, file, width, height] = /^(.+):(\d+)x(\d+)$/.exec(clip) ?? [];
  if (!file) throw new Error(`--clip ${clip} needs its size, as in clip.h264:498x1080`);
  return { units: accessUnits(file), width: Number(width), height: Number(height) };
});
const state = {
  subscribes: 0,
  tiers: [] as string[],
  keyframeRequests: 0,
  framesSent: 0,
  inputs: [] as unknown[],
  geomGen: 1,
  clip: 0,
};
let corrupt = 0;
let truncate = false;
let paused = false;

const inventory: DeviceInventoryFleetResult = {
  devices: [
    {
      id: 'proof:android:scripted',
      machine: 'proof',
      platform: 'android',
      canonicalId: 'scripted',
      name: 'Scripted video',
      state: 'device',
      running: true,
      slots: [DEVICE],
    },
  ],
  machines: [
    {
      machine: 'proof',
      online: true,
      collectedAt: new Date().toISOString(),
      sources: [{ tool: 'adb', ok: true }],
    },
  ],
  generatedAt: new Date().toISOString(),
};

/** One viewer: starts on a keyframe, and returns to one when asked. */
class Viewer {
  private at = 0;
  private seq = 0;
  private seen = -1;
  constructor(private readonly socket: WebSocket) {}

  restart(): void {
    this.at = 0;
  }

  message(): Buffer {
    const { units, width, height } = clips[state.clip]!;
    if (this.seen !== state.geomGen || this.at >= units.length) this.at = 0;
    this.seen = state.geomGen;
    const unit = units[this.at++]!;
    let payload = Uint8Array.from(unit.bytes);
    if (unit.key && corrupt > 0) {
      corrupt--;
      this.at = 0;
      // An SPS too short to read, with a slice behind it.
      payload = Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 1);
    }
    const bytes = Buffer.from(
      encodeStreamFrameV2({
        keyFrame: unit.key,
        discontinuity: false,
        geometryTrusted: true,
        captureGen: 1,
        geomGen: state.geomGen,
        seq: this.seq++,
        width,
        height,
        capturePtsUs: Math.round(performance.now() * 1000),
        resourceIndex: RESOURCE_INDEX,
        payload,
      }),
    );
    if (!truncate) return bytes;
    truncate = false;
    return bytes.subarray(0, -1);
  }

  send(): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    state.framesSent++;
    this.socket.send(this.message(), { compress: false });
  }
}

const viewers = new Map<WebSocket, Viewer>();
setInterval(
  () => {
    if (!paused) for (const viewer of viewers.values()) viewer.send();
  },
  1000 / Number(values.fps),
);

/** The reply to a request about the scripted device; undefined passes it to the gateway. */
function answer({ method, params }: RequestFrame, phone: WebSocket): object | undefined {
  if (method === Methods.DEVICE_INVENTORY_FLEET) return inventory;
  if (method === Methods.STREAM_SUBSCRIBE) {
    const { tier = 'grid' } = params as { tier?: 'grid' | 'focus' };
    state.subscribes++;
    state.tiers.push(tier);
    const result: Partial<StreamSubscribeResult> = {
      resourceIndex: RESOURCE_INDEX,
      protocolVersion: 2,
      effectiveTier: tier,
    };
    return { ok: true, ...result };
  }
  if (method === Methods.STREAM_REQUEST_IDR) {
    state.keyframeRequests++;
    viewers.get(phone)?.restart();
    return { ok: true };
  }
  if (method === Methods.DEVICE_CONTROL_TAKE_OVER) {
    const result: DeviceControlTakeOverResult = {
      session: {
        controlId: 'proof-control',
        target: {
          ...DEVICE,
          machine: 'proof',
          platform: 'android',
          physicalId: 'device:proof:android:scripted',
          deviceIdentity: { class: 'android-physical', serial: 'scripted' },
          slotEpoch: 1,
          shared: false,
          handoffEpoch: 0,
          authority: { principalId: 'proof', principalGeneration: '1' },
        },
        inputCapability: 'ready',
        takenAt: new Date().toISOString(),
      },
    };
    return result;
  }
  if (method === Methods.DEVICE_INPUT) {
    state.inputs.push({ ...(params as object), geomGenNow: state.geomGen });
    return { ok: true };
  }
  return method === Methods.DEVICE_CONTROL_RELEASE ? { ok: true } : undefined;
}

const http = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const commands: Record<string, () => void> = {
    '/clip': () => {
      state.clip = Number(url.searchParams.get('index') ?? 0) % clips.length;
      state.geomGen++;
    },
    '/corrupt': () => {
      corrupt = 3;
      for (const viewer of viewers.values()) viewer.restart();
    },
    '/truncate': () => (truncate = true),
    '/pause': () => (paused = true),
    '/resume': () => (paused = false),
    '/close': () => viewers.forEach((_, socket) => socket.close(1000)),
  };
  if (request.method === 'POST') commands[url.pathname]?.();
  response.end(JSON.stringify({ ...state, viewers: viewers.size }));
});

new WebSocketServer({ server: http }).on('connection', (phone) => {
  const gateway = new WebSocket(values.gateway!);
  const early: string[] = [];
  gateway.on('open', () => early.splice(0).forEach((text) => gateway.send(text)));
  gateway.on('message', (data, binary) => {
    if (phone.readyState === WebSocket.OPEN) phone.send(data, { binary });
  });
  gateway.on('close', () => phone.close());
  gateway.on('error', () => phone.close());
  phone.on('close', () => {
    viewers.delete(phone);
    gateway.close();
  });
  phone.on('message', (data) => {
    const text = String(data);
    const request = JSON.parse(text) as RequestFrame;
    const payload = answer(request, phone);
    if (!payload) {
      if (gateway.readyState === WebSocket.OPEN) gateway.send(text);
      else early.push(text);
      return;
    }
    phone.send(JSON.stringify({ type: 'res', id: request.id, ok: true, payload }));
    if (request.method !== Methods.STREAM_SUBSCRIBE || viewers.has(phone)) return;
    // Right behind the response: the player must keep it until JavaScript has read that.
    const viewer = new Viewer(phone);
    viewers.set(phone, viewer);
    viewer.send();
  });
});
http.listen(Number(values.port), '127.0.0.1', () => console.log(`listening on ${values.port}`));
