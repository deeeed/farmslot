// H.264 SPS coded-dimension parser (ITU-T H.264 §7.3.2.1.1). scrcpy writes its 12-byte
// codec header once per connection; after a rotation only a new SPS carries the new
// dimensions, so the Android source parses every config packet (ADR-081 §3.3 step 4).

const NAL_TYPE_SPS = 7;
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

class BitReader {
  private bit = 0;
  constructor(private readonly bytes: Uint8Array) {}

  u(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = this.bytes[this.bit >> 3];
      if (byte === undefined) throw new Error('SPS truncated');
      value = value * 2 + ((byte >> (7 - (this.bit & 7))) & 1);
      this.bit++;
    }
    return value;
  }

  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) {
      zeros++;
      if (zeros > 31) throw new Error('SPS exp-Golomb code too long');
    }
    return 2 ** zeros - 1 + this.u(zeros);
  }

  se(): number {
    const code = this.ue();
    return code % 2 === 1 ? (code + 1) / 2 : -(code / 2);
  }
}

/** Drops emulation-prevention bytes (00 00 03 -> 00 00) from a NAL unit body. */
function unescapeRbsp(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let length = 0;
  let zeros = 0;
  for (const byte of nal) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out[length++] = byte;
  }
  return out.subarray(0, length);
}

/** Byte offsets of each NAL unit (first byte after a 3- or 4-byte start code). */
export function annexBNalOffsets(data: Uint8Array): number[] {
  const offsets: number[] = [];
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      offsets.push(i + 3);
      i += 2;
    }
  }
  return offsets;
}

function skipScalingList(reader: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + reader.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

/** Reads the high-profile chroma block; returns chroma_format_idc and separate_colour_plane. */
function readChromaInfo(
  reader: BitReader,
  profileIdc: number,
): { chroma: number; separate: boolean } {
  if (!HIGH_PROFILES.has(profileIdc)) return { chroma: 1, separate: false };
  const chroma = reader.ue();
  const separate = chroma === 3 && reader.u(1) === 1;
  reader.ue(); // bit_depth_luma_minus8
  reader.ue(); // bit_depth_chroma_minus8
  reader.u(1); // qpprime_y_zero_transform_bypass_flag
  if (reader.u(1) === 1) {
    const lists = chroma === 3 ? 12 : 8;
    for (let i = 0; i < lists; i++) if (reader.u(1) === 1) skipScalingList(reader, i < 6 ? 16 : 64);
  }
  return { chroma, separate };
}

function skipPicOrderCount(reader: BitReader): void {
  const type = reader.ue();
  if (type === 0) {
    reader.ue(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (type === 1) {
    reader.u(1); // delta_pic_order_always_zero_flag
    reader.se(); // offset_for_non_ref_pic
    reader.se(); // offset_for_top_to_bottom_field
    const cycle = reader.ue();
    for (let i = 0; i < cycle; i++) reader.se();
  }
}

/** Coded (cropped) display dimensions from one SPS NAL unit body (header byte included). */
export function parseSpsDimensions(nal: Uint8Array): { width: number; height: number } {
  const reader = new BitReader(unescapeRbsp(nal.subarray(1)));
  const profileIdc = reader.u(8);
  reader.u(16); // constraint flags + level_idc
  reader.ue(); // seq_parameter_set_id
  const { chroma, separate } = readChromaInfo(reader, profileIdc);
  reader.ue(); // log2_max_frame_num_minus4
  skipPicOrderCount(reader);
  reader.ue(); // max_num_ref_frames
  reader.u(1); // gaps_in_frame_num_value_allowed_flag
  const widthMbs = reader.ue() + 1;
  const heightMapUnits = reader.ue() + 1;
  const frameMbsOnly = reader.u(1);
  if (frameMbsOnly === 0) reader.u(1); // mb_adaptive_frame_field_flag
  reader.u(1); // direct_8x8_inference_flag
  const cropped = reader.u(1) === 1;
  const [left = 0, right = 0, top = 0, bottom = 0] = cropped
    ? [reader.ue(), reader.ue(), reader.ue(), reader.ue()]
    : [];
  const chromaArrayType = separate ? 0 : chroma;
  const cropUnitX = chromaArrayType === 1 || chromaArrayType === 2 ? 2 : 1;
  const cropUnitY = (chromaArrayType === 1 ? 2 : 1) * (2 - frameMbsOnly);
  const width = widthMbs * 16 - cropUnitX * (left + right);
  const height = (2 - frameMbsOnly) * heightMapUnits * 16 - cropUnitY * (top + bottom);
  if (width < 2 || height < 2 || width > 8192 || height > 8192) {
    throw new Error(`SPS dimensions out of range: ${width}x${height}`);
  }
  return { width, height };
}

/** Dimensions from the first SPS in an Annex B config packet, or null when none is present. */
export function findSpsDimensions(config: Uint8Array): { width: number; height: number } | null {
  for (const offset of annexBNalOffsets(config)) {
    if (((config[offset] ?? 0) & 0x1f) !== NAL_TYPE_SPS) continue;
    const next = annexBNalOffsets(config.subarray(offset)).at(0);
    const end = next === undefined ? config.length : offset + next - 3;
    return parseSpsDimensions(config.subarray(offset, end));
  }
  return null;
}
