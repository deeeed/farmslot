import {
  createDeviceVideoPlayer,
  deviceVideo,
  type DeviceVideoPlayer,
} from '@farmslot/mobile-device-video';
import { openVideoSocket, type VideoSocket } from '@farmslot/mobile-websocket';

/**
 * ADR-085: decode device video natively instead of in a WebView. Off until the release gates in
 * the ADR pass. An over-the-air update can turn it off again.
 */
export const NATIVE_DEVICE_VIDEO: boolean = false;

export type PlayerKind = 'native' | 'webview';

/** The native half of an attempt, or why this phone or build cannot run one. */
export type NativeVideo =
  | {
      openSocket(url: string): VideoSocket | null;
      createPlayer(sourceId: number): DeviceVideoPlayer;
    }
  | { unavailable: string };

/** Undefined while the feature is off: the WebView is then the chosen player, not a fallback. */
export function nativeVideo(): NativeVideo | undefined {
  if (!NATIVE_DEVICE_VIDEO) return undefined;
  const available = deviceVideo();
  if (!available) return { unavailable: 'this build has no native player' };
  if (!available.supported) return { unavailable: 'this system version has no native player' };
  return { openSocket: openVideoSocket, createPlayer: createDeviceVideoPlayer };
}
