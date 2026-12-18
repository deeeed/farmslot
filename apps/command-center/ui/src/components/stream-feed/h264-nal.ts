// Pure H.264 Annex B helpers for the WebCodecs decoder: access-unit parsing, SPS geometry,
// and the avcC decoder configuration record. No DOM or WebCodecs dependency.

const NAL_TYPE_SPS = 7;
const NAL_TYPE_PPS = 8;
/** WebCodecs accepts H.264 dimensions in this range (ADR-081 §3.5). */
export const MIN_CODED_DIMENSION = 2;
export const MAX_CODED_DIMENSION = 8192;

export interface H264AccessUnit {
  /** Last SPS/PPS carried by the access unit (null when absent). */
  sps: Uint8Array | null;
  pps: Uint8Array | null;
  /** Every other NALU, in order. */
  frameNals: Uint8Array[];
}

/** Parse all NALUs of one access unit before acting on any of them. */
export function parseAccessUnit(data: Uint8Array): H264AccessUnit {
  const unit: H264AccessUnit = { sps: null, pps: null, frameNals: [] };
  for (const nal of splitNALUnits(data)) {
    if (nal.length === 0) continue;
    const type = nal[0]! & 0x1f;
    if (type === NAL_TYPE_SPS) unit.sps = nal;
    else if (type === NAL_TYPE_PPS) unit.pps = nal;
    else unit.frameNals.push(nal);
  }
  return unit;
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function hex(n: number): string {
  return n.toString(16).padStart(2, '0');
}

/** `avc1.PPCCLL` from the SPS profile, constraint flags and level. */
export function codecStringFromSps(sps: Uint8Array): string {
  return `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`;
}

/** AVCDecoderConfigurationRecord (avcC) — WebCodecs wants this, not Annex B, as `description`. */
export function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const desc = new Uint8Array(5 + 1 + 2 + sps.length + 1 + 2 + pps.length);
  let offset = 0;
  desc[offset++] = 1; // configurationVersion
  desc[offset++] = sps[1]!; // AVCProfileIndication
  desc[offset++] = sps[2]!; // profile_compatibility
  desc[offset++] = sps[3]!; // AVCLevelIndication
  desc[offset++] = 0xff; // lengthSizeMinusOne = 3 (4-byte NAL length) | reserved 6 bits
  desc[offset++] = 0xe1; // numOfSequenceParameterSets = 1 | reserved 3 bits
  desc[offset++] = (sps.length >> 8) & 0xff;
  desc[offset++] = sps.length & 0xff;
  desc.set(sps, offset);
  offset += sps.length;
  desc[offset++] = 1; // numOfPictureParameterSets = 1
  desc[offset++] = (pps.length >> 8) & 0xff;
  desc[offset++] = pps.length & 0xff;
  desc.set(pps, offset);
  return desc;
}

// Convert an array of raw NAL units to 4-byte length-prefixed format (avcC)
export function nalsToLengthPrefixed(nals: Uint8Array[]): Uint8Array {
  let totalLen = 0;
  for (const nal of nals) totalLen += 4 + nal.length;
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const nal of nals) {
    out[offset++] = (nal.length >> 24) & 0xff;
    out[offset++] = (nal.length >> 16) & 0xff;
    out[offset++] = (nal.length >> 8) & 0xff;
    out[offset++] = nal.length & 0xff;
    out.set(nal, offset);
    offset += nal.length;
  }
  return out;
}

// Split Annex B byte stream into individual NAL units (without start codes)
export function splitNALUnits(data: Uint8Array): Uint8Array[] {
  const units: Uint8Array[] = [];
  let start = -1;

  for (let i = 0; i < data.length - 2; i++) {
    const is3byte = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1;
    const is4byte =
      i < data.length - 3 &&
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1;

    if (is4byte || is3byte) {
      if (start >= 0) {
        units.push(data.subarray(start, i));
      }
      const offset = is4byte ? 4 : 3;
      start = i + offset;
      i += offset - 1; // -1 because loop increments
    }
  }

  if (start >= 0 && start < data.length) {
    units.push(data.subarray(start));
  }

  return units;
}

/** Strip emulation-prevention bytes (00 00 03 -> 00 00) so the RBSP can be bit-parsed. */
function toRbsp(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let n = 0;
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out[n++] = nal[i]!;
  }
  return out.subarray(0, n);
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128]);

/** Cropped display size from an SPS, or null when the SPS is truncated or out of range. */
export function parseSPSDimensions(sps: Uint8Array): { width: number; height: number } | null {
  const reader = new BitReader(toRbsp(sps));
  reader.readBits(8); // nal header
  const profileIdc = reader.readBits(8);
  reader.readBits(8); // constraint flags
  reader.readBits(8); // level idc
  reader.readUEG(); // seq_parameter_set_id

  if (HIGH_PROFILES.has(profileIdc)) {
    const chromaFormatIdc = reader.readUEG();
    if (chromaFormatIdc === 3) reader.readBits(1); // separate_colour_plane_flag
    reader.readUEG(); // bit_depth_luma_minus8
    reader.readUEG(); // bit_depth_chroma_minus8
    reader.readBits(1); // qpprime_y_zero_transform_bypass_flag
    if (reader.readBits(1)) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (reader.readBits(1)) skipScalingList(reader, i < 6 ? 16 : 64);
      }
    }
  }

  reader.readUEG(); // log2_max_frame_num_minus4
  const picOrderCntType = reader.readUEG();
  if (picOrderCntType === 0) {
    reader.readUEG(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (picOrderCntType === 1) {
    reader.readBits(1); // delta_pic_order_always_zero_flag
    reader.readSEG(); // offset_for_non_ref_pic
    reader.readSEG(); // offset_for_top_to_bottom_field
    const numRefFrames = reader.readUEG();
    for (let i = 0; i < numRefFrames; i++) reader.readSEG();
  }

  reader.readUEG(); // max_num_ref_frames
  reader.readBits(1); // gaps_in_frame_num_allowed

  const picWidthMbs = reader.readUEG() + 1;
  const picHeightMapUnits = reader.readUEG() + 1;
  const frameMbsOnly = reader.readBits(1);
  let width = picWidthMbs * 16;
  let height = (2 - frameMbsOnly) * picHeightMapUnits * 16;

  if (!frameMbsOnly) reader.readBits(1); // mb_adaptive_frame_field
  reader.readBits(1); // direct_8x8_inference

  if (reader.readBits(1)) {
    const cropLeft = reader.readUEG();
    const cropRight = reader.readUEG();
    const cropTop = reader.readUEG();
    const cropBottom = reader.readUEG();
    width -= (cropLeft + cropRight) * 2;
    height -= (cropTop + cropBottom) * 2 * (2 - frameMbsOnly);
  }
  if (reader.overrun) return null;
  return { width, height };
}

export function isValidCodedSize(size: { width: number; height: number } | null): boolean {
  return (
    !!size &&
    size.width >= MIN_CODED_DIMENSION &&
    size.width <= MAX_CODED_DIMENSION &&
    size.height >= MIN_CODED_DIMENSION &&
    size.height <= MAX_CODED_DIMENSION
  );
}

function skipScalingList(reader: BitReader, size: number): void {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const delta = reader.readSEG();
      nextScale = (lastScale + delta + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

class BitReader {
  private _data: Uint8Array;
  private _byteOffset = 0;
  private _bitOffset = 0;
  /** Set once a read ran past the end: the parsed values are not trustworthy. */
  overrun = false;

  constructor(data: Uint8Array) {
    this._data = data;
  }

  readBits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (this._byteOffset >= this._data.length) {
        this.overrun = true;
        return value;
      }
      value = (value << 1) | ((this._data[this._byteOffset]! >> (7 - this._bitOffset)) & 1);
      this._bitOffset++;
      if (this._bitOffset === 8) {
        this._bitOffset = 0;
        this._byteOffset++;
      }
    }
    return value;
  }

  readUEG(): number {
    let zeros = 0;
    while (this.readBits(1) === 0 && zeros < 31 && !this.overrun) zeros++;
    return zeros > 0 ? (1 << zeros) - 1 + this.readBits(zeros) : 0;
  }

  readSEG(): number {
    const val = this.readUEG();
    return val & 1 ? (val + 1) >> 1 : -(val >> 1);
  }
}
