import { BlockedRunError } from '../run-engine/errors.js';

export const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function requireProof(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new BlockedRunError(`QA evidence incomplete: ${message}`, 'qa-runtime-evidence');
}
