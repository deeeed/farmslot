// Value grammars and quoting for device tools (ADR-081 §4.2). `adb shell` joins its arguments
// into one remote shell string, so every value both matches a strict grammar and is quoted.

import {
  DeviceControlRefusal,
  type DeviceOrientation,
  type DevicePermissionService,
} from '@farmslot/protocol';

const invalid = (message: string) => new DeviceControlRefusal('INPUT_INVALID', message);

/** POSIX single quotes: the remote shell sees the token verbatim. */
export const shellQuote = (token: string): string => `'${token.replaceAll("'", `'\\''`)}'`;

const ANDROID_PACKAGE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const IOS_BUNDLE_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+)+$/;

export function requireAppId(platform: 'ios' | 'android', appId: string): string {
  const grammar = platform === 'ios' ? IOS_BUNDLE_ID : ANDROID_PACKAGE;
  if (grammar.test(appId)) return appId;
  throw invalid(`this is not an ${platform} app id.`);
}

/** Never echoes the link: its path and query can carry secrets. */
export function requireDeepLink(platform: 'ios' | 'android', url: string): string {
  // iOS passes the link as one argv entry, so `&` and `;` are data there.
  const grammar =
    platform === 'ios'
      ? /^[a-z][a-z0-9+.-]*:[A-Za-z0-9\-._~:/?#[\]@!()*+,=%&;]+$/i
      : /^[a-z][a-z0-9+.-]*:[A-Za-z0-9\-._~:/?#[\]@!()*+,=%]+$/i;
  if (url.length <= 2_048 && grammar.test(url)) return url;
  throw invalid(
    platform === 'ios'
      ? 'the link must be an absolute URI of plain URI characters.'
      : 'the link must be an absolute URI without quotes, spaces or shell characters such as & and ;.',
  );
}

export function requireCoordinates(lat: number, lon: number): { lat: string; lon: string } {
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
    throw invalid('latitude must be within ±90 and longitude within ±180.');
  }
  // Fixed notation: neither tool reads an exponent.
  return { lat: lat.toFixed(6), lon: lon.toFixed(6) };
}

/**
 * `user_rotation` for the same physical turn as on iOS, where `landscape-left` puts the top of
 * the device on the right.
 */
export const ANDROID_USER_ROTATION: Record<DeviceOrientation, string> = {
  portrait: '0',
  'landscape-right': '1',
  'portrait-upside-down': '2',
  'landscape-left': '3',
};

export const ANDROID_PERMISSIONS: Record<DevicePermissionService, readonly string[]> = {
  camera: ['CAMERA'],
  microphone: ['RECORD_AUDIO'],
  photos: ['READ_MEDIA_IMAGES'],
  location: ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION'],
  contacts: ['READ_CONTACTS'],
  calendar: ['READ_CALENDAR'],
  notifications: ['POST_NOTIFICATIONS'],
};

/** Absent: `simctl privacy` has no such service. */
export const SIMCTL_PRIVACY: Partial<Record<DevicePermissionService, string>> = {
  microphone: 'microphone',
  photos: 'photos',
  location: 'location',
  contacts: 'contacts',
  calendar: 'calendar',
};
