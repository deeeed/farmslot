// Pure-JS media block classification and header-only frame counting for animated images
// (GIF, APNG, animated WebP) and video content blocks.

const IMAGE_BLOCK_TYPES = new Set(['image', 'image_url', 'input_image']);
const VIDEO_BLOCK_TYPES = new Set(['video', 'video_url', 'input_video']);
const DATA_URL_RE = /^data:([^;,\s]+)((?:;[^,]*)?),(.*)$/is;

// Small prefix decode avoids decoding multi-megabyte static JPEG/PNG/WebP payloads.
const HEADER_PREFIX_BYTES = 8 * 1024;
const BASE64_PREFIX_CHARS = Math.ceil(HEADER_PREFIX_BYTES / 3) * 4;

function extractUrlString(block) {
  for (const field of ['image_url', 'video_url', 'url']) {
    const value = block?.[field];
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && typeof value.url === 'string') return value.url;
  }
  return undefined;
}

function parseDataUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return undefined;
  const match = DATA_URL_RE.exec(url);
  if (!match) return undefined;
  return {
    mimeType: match[1].toLowerCase(),
    isBase64: /(?:^|;)base64(?:$|;)/i.test(match[2]),
    payload: match[3],
  };
}

function blockMimeType(block) {
  const direct = block?.mimeType ?? block?.media_type ?? block?.source?.media_type;
  if (typeof direct === 'string' && direct.trim()) return direct.trim().toLowerCase();
  const parsed = parseDataUrl(extractUrlString(block));
  return parsed?.mimeType;
}

/** True when `block` carries video media (video block type or `video/*` MIME / data URL). */
export function isVideoBlock(block) {
  if (!block || typeof block !== 'object') return false;
  if (VIDEO_BLOCK_TYPES.has(block.type)) return true;
  const mime = blockMimeType(block);
  return typeof mime === 'string' && mime.startsWith('video/');
}

/** True when `block` carries image media (excluding `video/*` MIME blocks). */
export function isImageBlock(block) {
  if (!block || typeof block !== 'object' || isVideoBlock(block)) return false;
  return IMAGE_BLOCK_TYPES.has(block.type);
}

/** True when `block` carries either image or video media. */
export function isMediaBlock(block) {
  return isImageBlock(block) || isVideoBlock(block);
}

/** Encoded payload byte length of an image or video content block. */
export function mediaBlockBytes(block) {
  const raw = block?.data ?? block?.source?.data;
  // Base64 payloads are ASCII, so string length matches encoded UTF-8 byte count in O(1).
  if (typeof raw === 'string') return raw.length;
  if (raw instanceof Uint8Array) return raw.byteLength;
  const url = extractUrlString(block);
  if (typeof url === 'string') return Buffer.byteLength(url, 'utf8');
  return 0;
}

/** Explicit frame count declared on a video block, or `undefined` when unknown. */
export function countVideoFrames(block) {
  const raw = block?.frames ?? block?.frameCount;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

function rawMediaSource(block) {
  const raw = block?.data ?? block?.source?.data;
  if (raw instanceof Uint8Array) return { kind: 'bytes', bytes: raw };
  if (typeof raw === 'string' && raw.length > 0) return { kind: 'base64', base64: raw };
  const parsed = parseDataUrl(extractUrlString(block));
  if (parsed?.isBase64 && parsed.payload.length > 0) {
    return { kind: 'base64', base64: parsed.payload };
  }
  return undefined;
}

function decodePrefix(source, maxBase64Chars = BASE64_PREFIX_CHARS) {
  if (source.kind === 'bytes') return source.bytes;
  const slice =
    source.base64.length <= maxBase64Chars
      ? source.base64
      : source.base64.slice(0, maxBase64Chars - (maxBase64Chars % 4));
  return Buffer.from(slice, 'base64');
}

function decodeFull(source) {
  return source.kind === 'bytes' ? source.bytes : Buffer.from(source.base64, 'base64');
}

function isGifHeader(buf) {
  if (buf.length < 13) return false;
  return (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  );
}

function skipGifSubBlocks(buf, pos) {
  while (pos < buf.length) {
    const size = buf[pos++];
    if (size === 0) break;
    pos += size;
  }
  return pos;
}

function countGifFrames(buf) {
  if (!isGifHeader(buf)) return 1;
  let pos = 13;
  const packed = buf[10];
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  let frames = 0;
  while (pos < buf.length) {
    const marker = buf[pos++];
    if (marker === 0x3b) break;
    if (marker === 0x2c) {
      if (pos + 9 > buf.length) break;
      frames += 1;
      const localPacked = buf[pos + 8];
      pos += 9;
      if (localPacked & 0x80) pos += 3 * (1 << ((localPacked & 0x07) + 1));
      if (pos >= buf.length) break;
      pos += 1; // LZW minimum code size.
      pos = skipGifSubBlocks(buf, pos);
    } else if (marker === 0x21) {
      if (pos >= buf.length) break;
      pos += 1; // Extension label.
      pos = skipGifSubBlocks(buf, pos);
    } else {
      break;
    }
  }
  return Math.max(1, frames);
}

function isPngHeader(buf) {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function readUInt32BE(buf, offset) {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function readUInt32LE(buf, offset) {
  return (
    (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0
  );
}

function ascii4(buf, offset) {
  return String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
}

function scanPngAcTL(buf) {
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const length = readUInt32BE(buf, pos);
    const type = ascii4(buf, pos + 4);
    const next = pos + 12 + length;
    if (type === 'acTL') {
      if (length >= 4 && pos + 12 <= buf.length) {
        return { found: true, frames: Math.max(1, readUInt32BE(buf, pos + 8)) };
      }
      return { found: true, frames: 1 };
    }
    if (type === 'IDAT' || type === 'IEND') return { found: true, frames: 1 };
    if (next <= pos || next > buf.length) return { found: false, frames: 1 };
    pos = next;
  }
  return { found: false, frames: 1 };
}

function isWebpHeader(buf) {
  return buf.length >= 16 && ascii4(buf, 0) === 'RIFF' && ascii4(buf, 8) === 'WEBP';
}

function isAnimatedWebpPrefix(buf) {
  if (!isWebpHeader(buf) || buf.length < 21) return false;
  return ascii4(buf, 12) === 'VP8X' && (buf[20] & 0x02) !== 0;
}

function countAnimatedWebpFrames(buf) {
  let pos = 12;
  let frames = 0;
  while (pos + 8 <= buf.length) {
    const type = ascii4(buf, pos);
    const size = readUInt32LE(buf, pos + 4);
    if (type === 'ANMF') frames += 1;
    const padded = size + (size & 1);
    const next = pos + 8 + padded;
    if (next <= pos || next > buf.length) break;
    pos = next;
  }
  return Math.max(1, frames);
}

const FRAME_COUNT_CACHE = new WeakMap();

/**
 * Count frames carried by an image content block (`1` for static JPEG/PNG/WebP or unknown data,
 * exact frame count for animated GIF, APNG, and animated WebP). Results are cached per block
 * object so unchanged historical animations are never re-decoded across turns.
 */
export function countImageFrames(block) {
  const source = rawMediaSource(block);
  if (!source) return 1;
  const cacheKey = source.kind === 'bytes' ? source.bytes : source.base64;
  if (block && typeof block === 'object') {
    const cached = FRAME_COUNT_CACHE.get(block);
    if (cached && cached.key === cacheKey) return cached.frames;
  }
  const frames = computeImageFrames(source);
  if (block && typeof block === 'object') {
    FRAME_COUNT_CACHE.set(block, { key: cacheKey, frames });
  }
  return frames;
}

function computeImageFrames(source) {
  const prefix = decodePrefix(source);
  if (prefix.length < 8) return 1;
  // Static JPEG fast path: never multi-frame.
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return 1;
  if (isPngHeader(prefix)) {
    const quick = scanPngAcTL(prefix);
    if (quick.found || source.kind === 'bytes' || source.base64.length <= BASE64_PREFIX_CHARS) {
      return quick.frames;
    }
    return scanPngAcTL(decodeFull(source)).frames;
  }
  if (isWebpHeader(prefix)) {
    if (!isAnimatedWebpPrefix(prefix)) return 1;
    return countAnimatedWebpFrames(decodeFull(source));
  }
  if (isGifHeader(prefix)) {
    return countGifFrames(decodeFull(source));
  }
  return 1;
}
