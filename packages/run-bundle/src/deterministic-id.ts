import { sha256Text } from './hashing.js';

/** A UUID (version 8) made from the SHA-256 of `seed`: the same seed always gives the same id. */
export function uuidFromText(seed: string): string {
  const hex = sha256Text(seed);
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}
