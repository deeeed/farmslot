import type { ComponentType, Ref } from 'react';
import type { NativeSyntheticEvent, ViewProps } from 'react-native';

// Farmslot's own entry point; upstream keeps this contract in its app code.
const CONTRACT_VERSION = 1;
const MODULE_NAME = 'T3TerminalSurface';

export interface TerminalSurfaceHandle {
  writeOutput(data: string, reset: boolean): Promise<void>;
  /** The text on screen, one line per row. */
  readText(): Promise<string>;
}

export interface TerminalSurfaceProps extends ViewProps {
  ref?: Ref<TerminalSurfaceHandle>;
  terminalKey: string;
  /** Off by default: a tap then opens no keyboard and nothing typed or pasted is sent. */
  directInput: boolean;
  readOnly: boolean;
  fontSize: number;
  /** `ui-monospace` on iOS and `monospace` on Android select the system font. */
  fontFamily: string;
  backgroundColor: string;
  foregroundColor: string;
  /** Ghostty config lines: `cursor-color = #rrggbb`, `palette = 0=#rrggbb`. */
  themeConfig: string;
  onInput: (event: NativeSyntheticEvent<{ data: string }>) => void;
  /** On Android, a clipboard text without line breaks or other controls arrives as input. */
  onPaste: (event: NativeSyntheticEvent<{ text: string; bracketed: boolean }>) => void;
  /** A swipe the local history cannot serve. Negative rows are older output. */
  onRemoteScroll: (event: NativeSyntheticEvent<{ rows: number }>) => void;
  /** The terminal could not be created; nothing will be drawn. */
  onSurfaceFailure: () => void;
  onResize: (event: NativeSyntheticEvent<{ cols: number; rows: number }>) => void;
}

interface TerminalNativeModule {
  readonly contractVersion?: number;
  readonly supported?: boolean;
}

// Loaded only where native modules exist: expo-modules-core cannot be imported in Node or tests.
const core = () => require('expo-modules-core') as typeof import('expo-modules-core');

let available: boolean | undefined;

/** False in a build without the module, with another contract, or on an ABI without the library. */
export function terminalSurfaceAvailable(): boolean {
  if (available !== undefined) return available;
  const found =
    globalThis.navigator?.product === 'ReactNative'
      ? core().requireOptionalNativeModule<TerminalNativeModule>(MODULE_NAME)
      : null;
  available = found?.contractVersion === CONTRACT_VERSION && found.supported === true;
  return available;
}

let view: ComponentType<TerminalSurfaceProps> | undefined;

/** Call only when `terminalSurfaceAvailable()`. */
export function terminalSurfaceView(): ComponentType<TerminalSurfaceProps> {
  view ??= core().requireNativeViewManager<TerminalSurfaceProps>(MODULE_NAME);
  return view;
}
