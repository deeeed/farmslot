// Client → server messages of the scrcpy v3.1 control socket (ADR-081 §4.2). Pure encoders;
// the byte layouts are those of `ControlMessageReader.java` in the pinned server.

const TYPE_INJECT_KEYCODE = 0;
const TYPE_INJECT_TEXT = 1;
const TYPE_INJECT_TOUCH_EVENT = 2;
const TYPE_INJECT_SCROLL_EVENT = 3;
const TYPE_ROTATE_DEVICE = 11;
const TYPE_RESET_VIDEO = 17;

/** `INJECT_TEXT_MAX_LENGTH`: the server reads at most this many UTF-8 bytes per message. */
export const SCRCPY_TEXT_MAX_BYTES = 300;

/** Android `MotionEvent` / `KeyEvent` actions. */
export const ANDROID_ACTION = { down: 0, up: 1, move: 2 } as const;
export type AndroidTouchAction = keyof typeof ANDROID_ACTION;

export interface ScrcpyPosition {
  x: number;
  y: number;
  /** Must equal the current video size or the server drops the event (`PositionMapper`). */
  videoWidth: number;
  videoHeight: number;
}

function writePosition(buf: Buffer, offset: number, at: ScrcpyPosition): void {
  buf.writeInt32BE(at.x, offset);
  buf.writeInt32BE(at.y, offset + 4);
  buf.writeUInt16BE(at.videoWidth, offset + 8);
  buf.writeUInt16BE(at.videoHeight, offset + 10);
}

/** Fixed-point i16 where 1.0 is clamped to 0x7fff, as the scrcpy client encodes it. */
function i16FixedPoint(value: number): number {
  const clamped = Math.min(1, Math.max(-1, value));
  return Math.min(0x7fff, Math.trunc(clamped * 0x8000));
}

export function encodeTouch(
  action: AndroidTouchAction,
  pointerId: number,
  at: ScrcpyPosition,
): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt8(TYPE_INJECT_TOUCH_EVENT, 0);
  buf.writeUInt8(ANDROID_ACTION[action], 1);
  buf.writeBigInt64BE(BigInt(pointerId), 2);
  writePosition(buf, 10, at);
  // Pressure is u16 fixed point; a lifted finger has none. Buttons stay 0: this is a finger.
  buf.writeUInt16BE(action === 'up' ? 0 : 0xffff, 22);
  return buf;
}

/** `horizontal`/`vertical` are wheel notches in [-1, 1]; positive scrolls right / up. */
export function encodeScroll(at: ScrcpyPosition, horizontal: number, vertical: number): Buffer {
  const buf = Buffer.alloc(21);
  buf.writeUInt8(TYPE_INJECT_SCROLL_EVENT, 0);
  writePosition(buf, 1, at);
  buf.writeInt16BE(i16FixedPoint(horizontal), 13);
  buf.writeInt16BE(i16FixedPoint(vertical), 15);
  return buf;
}

/** One full key press: down then up. */
export function encodeKeyPress(keycode: number): Buffer {
  const message = (action: number) => {
    const buf = Buffer.alloc(14);
    buf.writeUInt8(TYPE_INJECT_KEYCODE, 0);
    buf.writeUInt8(action, 1);
    buf.writeInt32BE(keycode, 2);
    return buf;
  };
  return Buffer.concat([message(ANDROID_ACTION.down), message(ANDROID_ACTION.up)]);
}

/** Splits on character boundaries so no message exceeds the server's text limit. */
export function encodeText(text: string): Buffer[] {
  const messages: Buffer[] = [];
  let chunk: Buffer[] = [];
  let bytes = 0;
  const flush = () => {
    if (bytes === 0) return;
    const header = Buffer.alloc(5);
    header.writeUInt8(TYPE_INJECT_TEXT, 0);
    header.writeUInt32BE(bytes, 1);
    messages.push(Buffer.concat([header, ...chunk]));
    chunk = [];
    bytes = 0;
  };
  for (const character of text) {
    const encoded = Buffer.from(character, 'utf8');
    if (bytes + encoded.length > SCRCPY_TEXT_MAX_BYTES) flush();
    chunk.push(encoded);
    bytes += encoded.length;
  }
  flush();
  return messages;
}

export const encodeRotateDevice = (): Buffer => Buffer.from([TYPE_ROTATE_DEVICE]);
export const encodeResetVideo = (): Buffer => Buffer.from([TYPE_RESET_VIDEO]);
