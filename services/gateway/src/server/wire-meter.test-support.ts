import type { IncomingMessage } from 'node:http';

import { WebSocket } from 'ws';

import type { ResponseFrame } from '@farmslot/protocol';

/** One data frame as it crossed the wire: `payload` is still compressed when `compressed` is true. */
export interface WireFrame {
  bytes: number;
  compressed: boolean;
  payload: Buffer;
}

/** Splits the raw server-to-client stream into data frames; control frames are left out. */
function frameReader(onFrame: (frame: WireFrame) => void): (chunk: Buffer) => void {
  let held: Buffer = Buffer.alloc(0);
  return (chunk) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk;
    while (held.length >= 2) {
      const short = held[1]! & 0x7f;
      const header = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (held.length < header) return;
      const length =
        short === 126
          ? held.readUInt16BE(2)
          : short === 127
            ? Number(held.readBigUInt64BE(2))
            : short;
      if (held.length < header + length) return;
      if ((held[0]! & 0x0f) <= 2)
        onFrame({
          bytes: header + length,
          compressed: (held[0]! & 0x40) !== 0,
          payload: Buffer.from(held.subarray(header, header + length)),
        });
      held = held.subarray(header + length);
    }
  };
}

/**
 * A client the gateway treats as remote, as one behind Tailscale Serve is, so the socket negotiates
 * the real permessage-deflate and gathers its updates. With `remote` false it is a client on this
 * machine, which gets neither. `frames` holds what the gateway sent, `json` what it decodes to.
 */
export async function openMeteredSocket(url: string, remote = true) {
  const frames: WireFrame[] = [];
  let json = 0;
  const events = new Set<(event: string, payload: unknown) => void>();
  const pending = new Map<
    string,
    { resolve(frame: ResponseFrame): void; reject(e: Error): void }
  >();
  const ws = new WebSocket(url, {
    headers: remote ? { 'x-forwarded-for': '203.0.113.9' } : {},
    maxPayload: 100 * 1024 * 1024,
  });
  let negotiated = '';
  ws.on('upgrade', (response: IncomingMessage) => {
    negotiated = response.headers['sec-websocket-extensions'] ?? '';
    response.socket.on(
      'data',
      frameReader((frame) => frames.push(frame)),
    );
  });
  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    if (isBinary) return; // Video; `frames` has it.
    json += raw.length;
    const frame = JSON.parse(raw.toString()) as
      | ResponseFrame
      | { type: 'event'; event: string; payload: unknown };
    if (frame.type === 'event') for (const listener of events) listener(frame.event, frame.payload);
    else {
      pending.get(frame.id)?.resolve(frame);
      pending.delete(frame.id);
    }
  });
  const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
  ws.on('close', () => {
    for (const { reject } of pending.values()) reject(new Error('Connection closed'));
    pending.clear();
  });
  await new Promise<void>((resolve, reject) => ws.once('open', resolve).once('error', reject));
  let sequence = 0;
  const call = (method: string, params: unknown = {}, extra: object = {}) =>
    new Promise<ResponseFrame>((resolve, reject) => {
      const id = String(++sequence);
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ type: 'req', id, method, params, ...extra }));
    });
  return {
    ws,
    /** The gateway's `Sec-WebSocket-Extensions` answer. */
    negotiated,
    frames,
    events,
    call,
    /** The payload of a successful call. */
    ok: async <T>(method: string, params?: unknown): Promise<T> => {
      const frame = await call(method, params);
      if (!frame.ok) throw new Error(`${method}: ${JSON.stringify(frame.error)}`);
      return frame.payload as T;
    },
    /** What arrived since the last call. */
    take: () => {
      const taken = frames.splice(0);
      const used = {
        wire: taken.reduce((total, { bytes }) => total + bytes, 0),
        json,
        frames: taken.length,
        uncompressed: taken.filter(({ compressed }) => !compressed).length,
      };
      json = 0;
      return used;
    },
    drop: async () => {
      ws.terminate();
      await closed;
    },
  };
}

export type MeteredSocket = Awaited<ReturnType<typeof openMeteredSocket>>;
