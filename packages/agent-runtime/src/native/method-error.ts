import type { NATIVE_SESSION_COMMAND_SUPERSEDED } from '@farmslot/protocol';

import {
  type NATIVE_HOST_REPLY_UNKNOWN,
  type NATIVE_HOST_UNAVAILABLE,
  type NATIVE_HOST_VERSION_SKEW,
  type NATIVE_SOURCE_UNAVAILABLE,
} from './host-unavailable.js';

export class NativeSessionMethodError extends Error {
  constructor(
    readonly code:
      | 'INVALID_PARAMS'
      | 'NATIVE_SESSION_ERROR'
      | 'NATIVE_SESSION_BUSY'
      | typeof NATIVE_SESSION_COMMAND_SUPERSEDED
      | 'NOT_FOUND'
      | 'ALREADY_CONSUMED'
      | typeof NATIVE_HOST_UNAVAILABLE
      | typeof NATIVE_HOST_VERSION_SKEW
      | typeof NATIVE_SOURCE_UNAVAILABLE
      | typeof NATIVE_HOST_REPLY_UNKNOWN,
    message: string,
  ) {
    super(message);
    this.name = 'NativeSessionMethodError';
  }
}

/** A required nonempty string parameter. */
export function nativeParamString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value.trim())
    throw new NativeSessionMethodError('INVALID_PARAMS', `${key} must be a nonempty string`);
  return value;
}
