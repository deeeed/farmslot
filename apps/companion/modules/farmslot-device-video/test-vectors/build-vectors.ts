import { encodeStreamFrameV2, type StreamFrameV2 } from '@farmslot/protocol';

/** One gateway message, and what the Swift and Kotlin parsers must make of it. Bytes are hex. */
export interface FrameVector {
  name: string;
  message: string;
  expect:
    | { kind: 'ignored' }
    | { kind: 'truncated' }
    | ({ kind: 'frame' } & Omit<StreamFrameV2, 'payload'> & {
          payload: string;
          sps: string | null;
          pps: string | null;
          units: string[];
          /** The units behind four-byte lengths, as VideoToolbox takes them. */
          lengthPrefixed: string;
          /** Null for an unreadable SPS or none. */
          codedSize: [number, number] | null;
          sizeAccepted: boolean;
        });
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const join = (...parts: Uint8Array[]) => Uint8Array.from(Buffer.concat(parts));
const LONG = Uint8Array.of(0, 0, 0, 1);
const SHORT = Uint8Array.of(0, 0, 1);

/** Unsigned Exp-Golomb, as a string of bits. */
function ue(value: number): string {
  const binary = (value + 1).toString(2);
  return '0'.repeat(binary.length - 1) + binary;
}

function se(value: number): string {
  return ue(value > 0 ? value * 2 - 1 : -value * 2);
}

const u = (value: number, bits: number) => value.toString(2).padStart(bits, '0');

/** Packs bits behind a NAL header, with the stop bit and emulation prevention. */
function nal(header: number, bits: string): Uint8Array {
  const padded = `${bits}1`.padEnd(Math.ceil((bits.length + 1) / 8) * 8, '0');
  const out = [header];
  let zeros = 0;
  for (let at = 0; at < padded.length; at += 8) {
    const byte = parseInt(padded.slice(at, at + 8), 2);
    if (zeros >= 2 && byte <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}

interface SpsShape {
  columns: number;
  rows: number;
  profile?: number;
  pictureOrder?: string;
  interlaced?: boolean;
  scalingLists?: boolean;
}

function sps({ columns, rows, profile = 66, pictureOrder, interlaced, scalingLists }: SpsShape) {
  const lists = `1${`1${se(-8)}`}${`1${se(1)}${se(0).repeat(15)}`}${'0'.repeat(6)}`;
  return nal(
    0x67,
    [
      u(profile, 8),
      u(0, 8),
      u(31, 8),
      ue(0),
      profile === 100 ? ue(1) + ue(0) + ue(0) + '0' + (scalingLists ? lists : '0') : '',
      ue(0),
      pictureOrder ?? ue(2),
      ue(1),
      '0',
      ue(columns - 1),
      ue(rows - 1),
      interlaced ? '00' : '1',
      '1',
      '0',
      '0',
    ].join(''),
  );
}

const PPS = Uint8Array.of(0x68, 0xce, 0x38, 0x80);
const SEI = Uint8Array.of(0x06, 0x05, 0x01, 0x80);
const IDR = Uint8Array.of(0x65, 0x88, 0x84, 0x00, 0x03, 0x01, 0x7f);
const DELTA = Uint8Array.of(0x41, 0x9a, 0x02, 0x04);

const BASE: Omit<StreamFrameV2, 'payload'> = {
  keyFrame: true,
  discontinuity: false,
  geometryTrusted: true,
  catchUp: false,
  focusTier: false,
  resourceIndex: 0,
  captureGen: 1,
  geomGen: 2,
  seq: 3,
  width: 320,
  height: 640,
  capturePtsUs: 1_000_000,
};

interface Unit {
  code: Uint8Array;
  nal: Uint8Array;
}

/** What the parsers must report is built from the units, never read back from the bytes. */
function vector(
  name: string,
  units: Unit[],
  options: {
    header?: Partial<StreamFrameV2>;
    size?: [number, number] | null;
    padding?: number;
    trailing?: Uint8Array;
  } = {},
): FrameVector {
  const header = { ...BASE, ...options.header };
  const payload = join(
    ...units.flatMap(({ code, nal: unit }) => [code, unit]),
    new Uint8Array(options.padding ?? 0),
  );
  const last = (kind: number) => units.filter(({ nal: unit }) => (unit[0]! & 31) === kind).at(-1);
  const rest = units
    .map(({ nal: unit }) => unit)
    .filter((unit) => unit.length > 0 && ![7, 8].includes(unit[0]! & 31));
  const size = options.size ?? null;
  const prefixed = rest.map((unit) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(unit.length);
    return join(length, unit);
  });
  return {
    name,
    message: hex(
      join(encodeStreamFrameV2({ ...header, payload }), options.trailing ?? new Uint8Array(0)),
    ),
    expect: {
      kind: 'frame',
      ...header,
      payload: hex(payload),
      sps: units.length && last(7) ? hex(last(7)!.nal) : null,
      pps: units.length && last(8) ? hex(last(8)!.nal) : null,
      units: rest.map(hex),
      lengthPrefixed: hex(join(...prefixed)),
      codedSize: size,
      sizeAccepted: size !== null && size.every((side) => side >= 2 && side <= 8192),
    },
  };
}

const long = (unit: Uint8Array): Unit => ({ code: LONG, nal: unit });
const short = (unit: Uint8Array): Unit => ({ code: SHORT, nal: unit });

const PHONE = sps({ columns: 20, rows: 40 });
const KEYFRAME = [long(PHONE), long(PPS), long(IDR)];

function headerVectors(): FrameVector[] {
  const flags: [string, Partial<StreamFrameV2>][] = [
    ['no flags', { keyFrame: false, geometryTrusted: false }],
    ['keyframe flag', { geometryTrusted: false }],
    ['discontinuity flag', { keyFrame: false, geometryTrusted: false, discontinuity: true }],
    ['trusted geometry flag', { keyFrame: false }],
    ['catch-up flag', { keyFrame: false, geometryTrusted: false, catchUp: true }],
    ['focus tier flag', { keyFrame: false, geometryTrusted: false, focusTier: true }],
    ['every flag', { discontinuity: true, catchUp: true, focusTier: true, resourceIndex: 7 }],
  ];
  for (let index = 1; index < 7; index++)
    flags.push([`resource index ${index}`, { resourceIndex: index }]);
  return [
    ...flags.map(([name, header]) => vector(name, [long(DELTA)], { header })),
    vector('largest header values', [long(DELTA)], {
      header: {
        captureGen: 0xffff,
        geomGen: 0xffff,
        seq: 0xffff,
        width: 0xffff,
        height: 0xffff,
        capturePtsUs: Number.MAX_SAFE_INTEGER,
      },
    }),
  ];
}

function messageVectors(): FrameVector[] {
  const whole = vector('whole', KEYFRAME, { size: [320, 640] });
  const cut = (name: string, bytes: number): FrameVector => ({
    name,
    message: whole.message.slice(0, bytes * 2),
    expect: { kind: 'truncated' },
  });
  return [
    { name: 'empty message', message: '', expect: { kind: 'ignored' } },
    {
      name: 'v1 envelope',
      message: `df${whole.message.slice(2)}`,
      expect: { kind: 'ignored' },
    },
    cut('magic only', 1),
    cut('header one byte short', 23),
    cut('header without its payload', 24),
    cut('payload one byte short', whole.message.length / 2 - 1),
    vector('trailing bytes after the payload', KEYFRAME, {
      size: [320, 640],
      trailing: join(LONG, DELTA),
    }),
    vector('empty payload', []),
  ];
}

function annexBVectors(): FrameVector[] {
  const size: [number, number] = [320, 640];
  return [
    vector('four-byte start codes', KEYFRAME, { size }),
    vector('three-byte start codes', [short(PHONE), short(PPS), short(IDR)], { size }),
    vector('mixed start codes and SEI', [long(PHONE), short(PPS), short(SEI), long(IDR)], { size }),
    vector('several slices keep their order', [...KEYFRAME, short(DELTA), short(IDR)], { size }),
    vector('trailing zero bytes', KEYFRAME, { size, padding: 5 }),
    vector('missing PPS', [long(PHONE), long(IDR)], { size }),
    vector('missing SPS', [long(PPS), long(IDR)]),
    vector(
      'the last parameter sets win',
      [long(sps({ columns: 40, rows: 20 })), long(PHONE), long(PPS), long(PPS), long(IDR)],
      { size },
    ),
    vector('zero-length NAL', [long(PHONE), long(PPS), long(new Uint8Array(0)), long(IDR)], {
      size,
    }),
    vector('start code at the very end', [...KEYFRAME, long(new Uint8Array(0))], { size }),
    vector('unreadable SPS', [long(Uint8Array.of(0x67, 0x42)), long(PPS), long(IDR)]),
  ];
}

function sizeVectors(): FrameVector[] {
  const sized = (name: string, shape: SpsShape, size: [number, number]) =>
    vector(name, [long(sps(shape)), long(PPS), long(IDR)], { size });
  const cycle = `${ue(1)}0${se(-3)}${se(4)}${ue(2)}${se(5)}${se(-5)}`;
  return [
    sized('largest accepted size', { columns: 512, rows: 512 }, [8192, 8192]),
    sized('oversize width', { columns: 513, rows: 10 }, [8208, 160]),
    sized('oversize height', { columns: 10, rows: 4096 }, [160, 65536]),
    sized('high profile', { columns: 32, rows: 68, profile: 100 }, [512, 1088]),
    sized(
      'high profile with scaling lists',
      { columns: 32, rows: 68, profile: 100, scalingLists: true },
      [512, 1088],
    ),
    sized(
      'picture order type 0',
      { columns: 20, rows: 40, pictureOrder: ue(0) + ue(4) },
      [320, 640],
    ),
    sized('picture order type 1', { columns: 20, rows: 40, pictureOrder: cycle }, [320, 640]),
    sized('field coding', { columns: 20, rows: 20, interlaced: true }, [320, 640]),
  ];
}

export function buildVectors(): FrameVector[] {
  return [...headerVectors(), ...messageVectors(), ...annexBVectors(), ...sizeVectors()];
}
