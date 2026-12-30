// Operator text for every typed device-control refusal (ADR-081 §4.4).
import {
  type DeviceControlRefusalCode,
  deviceControlRefusalDetails,
  untrustedGeometryText,
} from '@farmslot/protocol';

const REFUSAL_TEXT: Readonly<Record<DeviceControlRefusalCode, string>> = {
  NON_DEDICATED_CONTROL_REFUSED:
    'This device is not marked as dedicated to testing, so it cannot be controlled from here.',
  CONTROL_WINDOW_REQUIRED:
    'No slot has this shared device open. Start a run that uses it, then take control.',
  CONTROL_AUTHORITY_REFUSED: 'Your account may not control this device.',
  STALE_CONTROL_EPOCH: 'The device changed hands. Take control again.',
  STALE_DEVICE_GENERATION: 'The screen just changed. Try that gesture again.',
  DEVICE_FENCED_FOR_HUMAN: 'Someone already controls this device.',
  DEVICE_QUARANTINED: 'This device is quarantined. Clean it before anyone uses it.',
  TAKEOVER_QUIESCE_FAILED:
    'The run did not stop in time, so you were not given control. The run still owns the device.',
  GEOMETRY_UNTRUSTED: untrustedGeometryText(undefined),
  CONTROL_NOT_HELD: 'You no longer control this device.',
  INPUT_UNAVAILABLE: 'This device does not accept input right now.',
  INPUT_INVALID: 'The device refused that input.',
  TOOL_UNSUPPORTED: 'This device does not support that tool.',
  SEALED_ARTIFACT_REQUIRED:
    'A shared or unmanaged device only installs a build pinned by its SHA-256. Add the hash and try again.',
  AMBIGUOUS_SIMULATOR_WINDOW:
    'Two Simulator windows look the same, so the right one cannot be chosen. Close one of them.',
  DEVICE_IN_USE:
    'A run started using this device. Take control again to choose whether to pause it.',
};

export interface DeviceRefusal {
  /** Null when the failure is not one of the typed refusals. */
  code: DeviceControlRefusalCode | null;
  message: string;
}

const isCode = (value: unknown): value is DeviceControlRefusalCode =>
  typeof value === 'string' && Object.hasOwn(REFUSAL_TEXT, value);

/** Reads the error code, or the `CODE: detail` form `DeviceControlRefusal` gives its message. */
export function deviceRefusal(error: unknown): DeviceRefusal {
  const message = error instanceof Error ? error.message : String(error);
  const separator = message.indexOf(': ');
  const prefix = separator > 0 ? message.slice(0, separator) : '';
  const own = error instanceof Error && 'code' in error ? error.code : undefined;
  const code = isCode(own) ? own : isCode(prefix) ? prefix : null;
  if (!code) return { code: null, message };
  const detail = prefix === code ? message.slice(separator + 2).trim() : '';
  if (code === 'GEOMETRY_UNTRUSTED') {
    const reason = deviceControlRefusalDetails(error)?.untrustedReason;
    return { code, message: untrustedGeometryText(reason, detail) };
  }
  return { code, message: detail ? `${REFUSAL_TEXT[code]} (${detail})` : REFUSAL_TEXT[code] };
}

/**
 * The session is gone. Every other ending arrives as an event: dropping the session on, say, a
 * packet that raced an install would leave the gateway holding a device nobody here can release.
 */
export function refusalEndsControl(code: DeviceControlRefusalCode | null): boolean {
  return code === 'CONTROL_NOT_HELD';
}
