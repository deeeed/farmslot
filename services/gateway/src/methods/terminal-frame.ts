import { Events } from '@farmslot/protocol';

import { type EventEmitter, SerializedPayload } from '../server/event-frame.js';

/** Characters of its own output a terminal viewer may leave unsent before it skips to a repaint. */
export const TERMINAL_BUFFER_LIMIT = 1024 * 1024;
/** A viewer that fell behind gets output again once this little is left unsent. */
const RESUME_BELOW = TERMINAL_BUFFER_LIMIT / 4;
/** CAN: ends an escape sequence that the skipped output cut short, and prints nothing. */
export const TERMINAL_RESYNC_MARK = '\x18';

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
 * A viewer never receives a stream with a silent gap. One that has more than the limit of its
 * output still unsent gets no more until it has caught up; then `repaint` has tmux draw the current
 * screen for it. A polled terminal has no PTY to repaint (`repaint` returns false), but each of its
 * chunks is a whole screen, so the last one is sent. Other replies queued on the socket do not
 * count: a client that rereads its lists after a reconnect would otherwise keep falling behind.
 */
export function withTerminalBackpressure(emit: EventEmitter, repaint: () => boolean): EventEmitter {
  let unsent = 0;
  let skipped: SerializedPayload | undefined;
  const send = (frame: SerializedPayload) => {
    unsent += frame.json.length;
    emit(Events.TERMINAL_DATA, frame, () => {
      unsent -= frame.json.length;
      if (skipped && unsent <= RESUME_BELOW) resume(skipped);
    });
  };
  const resume = (last: SerializedPayload) => {
    skipped = undefined;
    const payload: object = JSON.parse(last.json);
    send(new SerializedPayload(JSON.stringify({ ...payload, data: TERMINAL_RESYNC_MARK })));
    if (!repaint()) send(last);
  };
  return (event, payload) => {
    if (event !== Events.TERMINAL_DATA) {
      emit(event, payload);
      return;
    }
    const frame =
      payload instanceof SerializedPayload
        ? payload
        : new SerializedPayload(JSON.stringify(payload));
    if (skipped || unsent > TERMINAL_BUFFER_LIMIT) skipped = frame;
    else send(frame);
  };
}
