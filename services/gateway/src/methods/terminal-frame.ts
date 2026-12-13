import type { WebSocket } from 'ws';

import { Events } from '@farmslot/protocol';

import { type EventEmitter, SerializedPayload } from '../server/event-frame.js';

/** Characters of its own output a terminal viewer may leave unsent before it is dropped to a resync. */
export const TERMINAL_BUFFER_LIMIT = 1024 * 1024;
export const TERMINAL_RESYNC_CLOSE = { code: 1013, reason: 'Terminal resync required' } as const;

let lastChunk: string | undefined;
let lastChunkJson = '';
/** A PTY chunk reaches every viewer of its terminal in one synchronous pass: escape it once. */
function chunkJson(data: string): string {
  if (data !== lastChunk) {
    lastChunk = data;
    lastChunkJson = JSON.stringify(data);
  }
  return lastChunkJson;
}

/** A viewer's `terminal.data` payload, `{...identity, data, timestamp}`, built on the shared chunk. */
export function terminalDataPayload(
  identity: object,
): (data: string, timestamp: number) => SerializedPayload {
  const json = JSON.stringify(identity);
  const head = json === '{}' ? '{' : `${json.slice(0, -1)},`;
  return (data, timestamp) =>
    new SerializedPayload(`${head}"data":${chunkJson(data)},"timestamp":${timestamp}}`);
}

/**
 * Terminal output is never dropped. A viewer that has more than the limit of it still unsent is
 * closed instead; the client reconnects, subscribes again and gets a full redraw. Other replies
 * queued on the socket do not count: a client that rereads its lists after a reconnect would
 * otherwise be closed again and again.
 */
export function withTerminalBackpressure(ws: WebSocket, emit: EventEmitter): EventEmitter {
  let unsent = 0;
  return (event, payload) => {
    if (event !== Events.TERMINAL_DATA) {
      emit(event, payload);
      return;
    }
    if (unsent > TERMINAL_BUFFER_LIMIT) {
      if (ws.readyState === ws.OPEN)
        ws.close(TERMINAL_RESYNC_CLOSE.code, TERMINAL_RESYNC_CLOSE.reason);
      return;
    }
    const frame =
      payload instanceof SerializedPayload
        ? payload
        : new SerializedPayload(JSON.stringify(payload));
    unsent += frame.json.length;
    emit(event, frame, () => {
      unsent -= frame.json.length;
    });
  };
}
