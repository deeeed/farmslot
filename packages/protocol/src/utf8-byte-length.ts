const encoder = new TextEncoder();

/**
 * Exact UTF-8 byte length of a JS string.
 *
 * Uses the platform encoder instead of a per-character loop: on a Pixel 6a (Hermes), byte
 * counting inside one Back from a long streaming conversation went from 111 ms to 6-10 ms.
 * The encoded copy is short-lived.
 */
export function utf8ByteLength(value: string): number {
  return encoder.encode(value).byteLength;
}
