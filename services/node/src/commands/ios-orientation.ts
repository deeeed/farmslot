// Video fraction → native-portrait UIKit point for the simulator HID backend (ADR-081 §4.3).
// Measured on iOS 27 with a full-screen probe app: HID touch coordinates stay in the device's
// native portrait space whatever the orientation, so a landscape video is turned back here.

import { type DeviceOrientation, fractionToIndex } from '@farmslot/protocol';

import type { PointSize } from './idb-hid-codec.js';

export const isLandscape = (orientation: DeviceOrientation): boolean =>
  orientation === 'landscape-left' || orientation === 'landscape-right';

/** Returns the centre of the addressed point, so no orientation can produce an edge value. */
export function toNativePoint(
  u: number,
  v: number,
  native: PointSize,
  orientation: DeviceOrientation,
): { x: number; y: number } {
  const landscape = isLandscape(orientation);
  const x = fractionToIndex(u, landscape ? native.height : native.width) + 0.5;
  const y = fractionToIndex(v, landscape ? native.width : native.height) + 0.5;
  switch (orientation) {
    case 'portrait':
      return { x, y };
    case 'portrait-upside-down':
      return { x: native.width - x, y: native.height - y };
    case 'landscape-left':
      return { x: y, y: native.height - x };
    case 'landscape-right':
      return { x: native.width - y, y: x };
  }
}

const SIMCTL_ORIENTATION: Record<string, DeviceOrientation> = {
  Portrait: 'portrait',
  'Portrait Upside Down': 'portrait-upside-down',
  'Landscape Left': 'landscape-left',
  'Landscape Right': 'landscape-right',
};

/**
 * `UI Orientation` of the built-in screen in `simctl io <udid> enumerate` (a `Key: value`
 * listing per screen; external displays report `Ambiguous`). Null when it is not one of the four.
 */
export function parseUiOrientation(listing: string): DeviceOrientation | null {
  let integrated = false;
  for (const line of listing.split('\n')) {
    const separator = line.indexOf(':');
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === 'Screen Type') integrated = value === 'Integrated';
    if (key === 'UI Orientation' && integrated) return SIMCTL_ORIENTATION[value] ?? null;
  }
  return null;
}
