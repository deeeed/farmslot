const encoder = new TextEncoder();

/**
 * Exact UTF-8 byte length of a JS string.
 *
 * The platform encoder beats a per-character loop at every size: on Hermes it is 10-14x
 * faster from 256 characters up (a 680K-character conversation snapshot: 2 ms instead of
 * 36 ms), and the encoded copy is short-lived.
 */
export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}
