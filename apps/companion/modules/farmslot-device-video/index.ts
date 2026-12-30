import type { ComponentType } from 'react';
import type { ViewProps } from 'react-native';

import type { EventSubscription } from 'expo-modules-core';

const CONTRACT_VERSION = 1;

/** Generations and cropped size of the picture on screen. */
export interface NativePaintedFrame {
  captureGen: number;
  geomGen: number;
  geometryTrusted: boolean;
  width: number;
  height: number;
}

export interface PlayerStats {
  received: number;
  decoded: number;
  painted: number;
  dropped: number;
  /** New sources, and breaks in the gateway's numbering. */
  discontinuities: number;
  seqGaps: number;
  fps: number;
  decodeP95Ms: number;
  receiveToPresentP95Ms: number;
  /** Arrival minus capture time, above the lowest seen in this attempt. */
  networkDelayP95Ms: number;
}

export type ThermalState = 'nominal' | 'serious' | 'critical';

/** `decodeError` codes that end the attempt. Any other code is one failed decode. */
export const NativePlayerFailure = {
  truncatedMessage: 1,
  nothingPainted: 2,
  unconfirmedPicture: 3,
} as const;

export type NativePlayerEvents = {
  painted: (frame: NativePaintedFrame) => void;
  /** The picture is changing generation. Ignore touches until the next `painted`. */
  inputSuspended: () => void;
  /** Once a second. */
  progress: (stats: PlayerStats) => void;
  needKeyframe: () => void;
  decodeError: (error: { message: string; code: number }) => void;
  thermal: (state: ThermalState) => void;
};

/** One playback attempt: the part of its Expo `SharedObject` that Companion uses. */
export interface DeviceVideoPlayer {
  addListener<Name extends keyof NativePlayerEvents>(
    name: Name,
    listener: NativePlayerEvents[Name],
  ): EventSubscription;
  /** Accept this resource's frames, starting with any that arrived early. */
  arm(resourceIndex: number): void;
  /** Ends the attempt. */
  release(): void;
}

export interface DeviceVideoViewProps extends ViewProps {
  player: DeviceVideoPlayer | null;
}

interface DeviceVideoNativeModule {
  readonly contractVersion: number;
  readonly supported: boolean;
  readonly DeviceVideoPlayer: new (sourceId: number) => DeviceVideoPlayer;
}

// Loaded only where native modules exist: expo-modules-core cannot be imported in Node or tests.
const core = () => require('expo-modules-core') as typeof import('expo-modules-core');

let native: DeviceVideoNativeModule | null | undefined;

function nativeModule(): DeviceVideoNativeModule | null {
  if (native !== undefined) return native;
  const found =
    globalThis.navigator?.product === 'ReactNative'
      ? core().requireOptionalNativeModule<DeviceVideoNativeModule>('FarmslotDeviceVideo')
      : null;
  native = found?.contractVersion === CONTRACT_VERSION ? found : null;
  return native;
}

/** Null in an older build, or when the contract version differs. */
export function deviceVideo(): { contractVersion: 1; supported: boolean } | null {
  const module = nativeModule();
  return module && { contractVersion: CONTRACT_VERSION, supported: module.supported };
}

/** `sourceId` names a socket from `openVideoSocket`. Call only when `deviceVideo()` is supported. */
export function createDeviceVideoPlayer(sourceId: number): DeviceVideoPlayer {
  const module = nativeModule();
  if (!module) throw new Error('This build has no native video player');
  return new module.DeviceVideoPlayer(sourceId);
}

let view: ComponentType<DeviceVideoViewProps> | undefined;

/** The native view; looked up on first use because an older build does not have it. */
export function deviceVideoView(): ComponentType<DeviceVideoViewProps> {
  view ??= core().requireNativeViewManager<DeviceVideoViewProps>('FarmslotDeviceVideo');
  return view;
}
