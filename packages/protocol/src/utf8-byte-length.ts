const encoder = new TextEncoder();

/**
 * Exact UTF-8 byte length of a JS string.
 *
 * Uses the platform encoder instead of a per-character loop, which is much slower on Hermes
 * for long strings. The encoded copy is short-lived.
 */
export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}
