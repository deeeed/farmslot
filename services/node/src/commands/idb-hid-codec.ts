// Hand-written protobuf + gRPC framing for the few `idb.proto` messages the simulator input
// backend needs (ADR-081 §4.3): HIDEvent out, TargetDescriptionResponse in. Pure: no I/O.

import type { DeviceNamedKey, DeviceOrientation } from '@farmslot/protocol';

// ─── protobuf wire format ───

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

const message = (field: number, body: Buffer): Buffer =>
  Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);

/** proto3 leaves a zero scalar out. */
const uint = (field: number, value: number): Buffer =>
  value === 0 ? Buffer.alloc(0) : Buffer.concat([varint(field << 3), varint(value)]);

function double(field: number, value: number): Buffer {
  const buf = Buffer.alloc(9);
  buf.writeUInt8((field << 3) | 1, 0);
  buf.writeDoubleLE(value, 1);
  return buf;
}

type WireValue = number | Buffer;

/** Last value of every field of one message. Unknown fields are kept, never interpreted. */
function readFields(buf: Buffer): Map<number, WireValue> {
  const fields = new Map<number, WireValue>();
  let offset = 0;
  const readVarint = (): number => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = buf.readUInt8(offset++);
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
  };
  const take = (length: number): Buffer => {
    if (offset + length > buf.length) throw new Error('truncated protobuf message');
    offset += length;
    return buf.subarray(offset - length, offset);
  };
  while (offset < buf.length) {
    const tag = readVarint();
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) fields.set(field, readVarint());
    else if (wireType === 1) fields.set(field, take(8));
    else if (wireType === 2) fields.set(field, take(readVarint()));
    else if (wireType === 5) fields.set(field, take(4));
    else throw new Error(`unsupported protobuf wire type ${wireType}`);
  }
  return fields;
}

// ─── gRPC length-prefixed messages ───

export function grpcFrame(body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

/** The single message of a unary (or client-streaming) response. */
export function grpcUnframe(data: Buffer): Buffer {
  if (data.length < 5 || data[0] !== 0 || data.length !== 5 + data.readUInt32BE(1)) {
    throw new Error('malformed gRPC response frame');
  }
  return data.subarray(5);
}

// ─── HIDEvent ───

export type HidDirection = 'down' | 'up';

const point = (x: number, y: number): Buffer => Buffer.concat([double(1, x), double(2, y)]);

/** HIDEvent.press { action, direction }: the action is one oneof member of HIDPressAction. */
const press = (action: Buffer, direction: HidDirection): Buffer =>
  message(1, Buffer.concat([message(1, action), uint(2, direction === 'up' ? 1 : 0)]));

/** Repeated `down` events on one stream drag the same finger. Native portrait points. */
export const hidTouch = (x: number, y: number, direction: HidDirection): Buffer =>
  press(message(1, message(1, point(x, y))), direction);

const hidButton = (button: number, direction: HidDirection): Buffer =>
  press(message(2, uint(1, button)), direction);

const hidKey = (usage: number, direction: HidDirection): Buffer =>
  press(message(3, uint(1, usage)), direction);

const HID_ORIENTATION: Record<DeviceOrientation, number> = {
  portrait: 0,
  'portrait-upside-down': 1,
  'landscape-left': 2,
  'landscape-right': 3,
};

export const hidOrientation = (orientation: DeviceOrientation): Buffer =>
  message(5, uint(1, HID_ORIENTATION[orientation]));

export const hidShake = (): Buffer => message(6, Buffer.alloc(0));

// ─── keys and text (USB HID usage ids, US layout) ───

const LEFT_SHIFT = 225;
const HID_BUTTON_HOME = 1;
const HID_BUTTON_LOCK = 2;
const NAMED_KEY_USAGE: Partial<Record<DeviceNamedKey, number>> = {
  enter: 40,
  escape: 41,
  backspace: 42,
  tab: 43,
  right: 79,
  left: 80,
  down: 81,
  up: 82,
};

const tap = (encode: (direction: HidDirection) => Buffer): Buffer[] => [
  encode('down'),
  encode('up'),
];

/** Null when iOS has no such key (`back`). */
export function hidNamedKey(key: DeviceNamedKey): Buffer[] | null {
  const usage = NAMED_KEY_USAGE[key];
  if (usage !== undefined) return tap((direction) => hidKey(usage, direction));
  const home = () => tap((direction) => hidButton(HID_BUTTON_HOME, direction));
  if (key === 'home') return home();
  if (key === 'app-switch') return [...home(), ...home()];
  if (key === 'lock') return tap((direction) => hidButton(HID_BUTTON_LOCK, direction));
  return null;
}

/** Each row lists characters of consecutive usage ids. */
const KEY_ROWS: ReadonlyArray<{ firstUsage: number; plain: string; shifted: string }> = [
  { firstUsage: 4, plain: 'abcdefghijklmnopqrstuvwxyz', shifted: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' },
  { firstUsage: 30, plain: '1234567890', shifted: '!@#$%^&*()' },
  { firstUsage: 44, plain: ' -=[]\\', shifted: '\0_+{}|' },
  { firstUsage: 51, plain: ";'`,./", shifted: ':"~<>?' },
  { firstUsage: 40, plain: '\n', shifted: '' },
  { firstUsage: 43, plain: '\t', shifted: '' },
];

const TEXT_KEYS = new Map<string, { usage: number; shift: boolean }>(
  KEY_ROWS.flatMap(({ firstUsage, plain, shifted }) => [
    ...Array.from(plain, (c, i) => [c, { usage: firstUsage + i, shift: false }] as const),
    ...Array.from(shifted, (c, i) => [c, { usage: firstUsage + i, shift: true }] as const),
  ]),
);

/** Key events that type `text`; null when a character is not on a US keyboard. */
export function hidText(text: string): Buffer[] | null {
  const events: Buffer[] = [];
  for (const character of text) {
    const key = TEXT_KEYS.get(character);
    if (!key || character === '\0') return null;
    const strokes = tap((direction) => hidKey(key.usage, direction));
    if (key.shift) {
      events.push(hidKey(LEFT_SHIFT, 'down'), ...strokes, hidKey(LEFT_SHIFT, 'up'));
    } else events.push(...strokes);
  }
  return events;
}

// ─── TargetDescriptionResponse ───

export interface PointSize {
  width: number;
  height: number;
}

/** Screen size in UIKit points. It never changes with rotation: always native portrait. */
export function decodeScreenPoints(response: Buffer): PointSize {
  const nested = (fields: Map<number, WireValue>, field: number): Map<number, WireValue> => {
    const value = fields.get(field);
    if (!Buffer.isBuffer(value)) throw new Error(`idb describe response has no field ${field}`);
    return readFields(value);
  };
  const screen = nested(nested(readFields(response), 1), 3);
  const width = screen.get(4);
  const height = screen.get(5);
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    throw new Error('idb describe response has no screen size in points');
  }
  return { width, height };
}
