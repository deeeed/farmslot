import {
  type DeviceControlRefusalCode,
  deviceControlRefusalDetails,
  untrustedGeometryText,
} from '@farmslot/protocol';

const GEOMETRY_UNTRUSTED: DeviceControlRefusalCode = 'GEOMETRY_UNTRUSTED';

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** The gateway's own words, except that an untrusted picture says what to do about its reason. */
export function controlRefusalText(error: unknown): string {
  const text = errorText(error);
  if (errorCode(error) !== GEOMETRY_UNTRUSTED) return text;
  const detail = text.replace(`${GEOMETRY_UNTRUSTED}: `, '');
  return `${untrustedGeometryText(deviceControlRefusalDetails(error)?.untrustedReason)} (${detail})`;
}
