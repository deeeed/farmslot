import { type TerminalSurfaceHandle, terminalSurfaceView } from '@t3tools/mobile-terminal-native';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { useTextChunkBatcher } from '../hooks/useTextChunkBatcher';
import { remoteScrollEvent, terminalPasteInput, terminalResetOutput } from '../lib/native-terminal';
import { colors, fonts } from '../lib/theme';

import type {
  TerminalSize,
  XtermTerminalViewHandle,
  XtermTerminalViewProps,
} from './XtermTerminalView';

// The web terminal's colors.
const THEME = [
  `cursor-color = ${colors.accent}`,
  ...[
    '#0a0a0f',
    colors.statusFail,
    colors.statusOk,
    colors.statusWarn,
    colors.accent,
    '#8b5cf6',
    '#06b6d4',
    colors.textPrimary,
  ].map((color, index) => `palette = ${index}=${color}`),
].join('\n');

type NativeTerminalViewProps = XtermTerminalViewProps & {
  /** The native surface rejected a call; the parent shows the web terminal instead. */
  onFailure: (error: unknown) => void;
};

/** `XtermTerminalView`, drawn by libghostty-vt instead of a WebView. */
export const NativeTerminalView = forwardRef<XtermTerminalViewHandle, NativeTerminalViewProps>(
  function NativeTerminalView(
    {
      directInput = false,
      initialText,
      onFailure,
      onInput,
      onRemoteScroll,
      onResize,
      readOnlyReason = null,
    },
    ref,
  ) {
    const Surface = terminalSurfaceView();
    const surfaceRef = useRef<TerminalSurfaceHandle>(null);
    // Output that arrived before the surface was ready; null once it is.
    const pendingRef = useRef<string[] | null>([]);
    const mountedRef = useRef(true);
    const sizeRef = useRef<TerminalSize | null>(null);
    const [status, setStatus] = useState('');

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const send = useCallback(
      (data: string) => {
        if (pendingRef.current) {
          pendingRef.current.push(data);
          return;
        }
        surfaceRef.current?.writeOutput(data, false).catch((error: unknown) => {
          // A call still in flight at unmount is rejected because its view is gone.
          if (mountedRef.current) onFailure(error);
        });
      },
      [onFailure],
    );
    const writeBatcher = useTextChunkBatcher(send, 12, true);

    useImperativeHandle(
      ref,
      () => ({
        reset: (text: string) => {
          writeBatcher.clear();
          send(terminalResetOutput(text));
        },
        ...(__DEV__
          ? {
              inspect: async () => {
                writeBatcher.flush();
                return (await surfaceRef.current?.readText()) ?? '';
              },
            }
          : {}),
        write: (text: string) => writeBatcher.push(text),
        setStatus,
      }),
      [send, writeBatcher],
    );

    const handleResize = ({ cols, rows }: TerminalSize) => {
      const pending = pendingRef.current;
      if (pending) {
        // The first size comes from the mounted surface, so it accepts calls from here on.
        pendingRef.current = null;
        send(terminalResetOutput(initialText) + pending.join(''));
      }
      if (sizeRef.current?.cols === cols && sizeRef.current.rows === rows) return;
      sizeRef.current = { cols, rows };
      onResize({ cols, rows });
    };

    // A read-only reason outranks a passing status in the shared corner.
    const label = readOnlyReason ?? status;
    return (
      <View style={styles.container}>
        <Surface
          ref={surfaceRef}
          terminalKey="companion"
          directInput={directInput}
          readOnly={Boolean(readOnlyReason)}
          fontSize={11}
          fontFamily={Platform.OS === 'ios' ? 'ui-monospace' : 'monospace'}
          backgroundColor="#000000"
          foregroundColor={colors.textPrimary}
          themeConfig={THEME}
          style={styles.surface}
          onInput={({ nativeEvent }) => {
            if (directInput && !readOnlyReason) onInput(nativeEvent.data);
          }}
          onPaste={({ nativeEvent }) => {
            if (directInput && !readOnlyReason)
              onInput(terminalPasteInput(nativeEvent.text, nativeEvent.bracketed));
          }}
          onRemoteScroll={({ nativeEvent }) => {
            const event = readOnlyReason ? null : remoteScrollEvent(nativeEvent.rows);
            if (event) onRemoteScroll?.(event);
          }}
          onSurfaceFailure={() => onFailure(new Error('The native terminal could not start'))}
          onResize={({ nativeEvent }) => handleResize(nativeEvent)}
        />
        {label ? (
          <Text
            pointerEvents="none"
            style={[styles.label, readOnlyReason ? styles.readOnly : null]}
          >
            {label}
          </Text>
        ) : null}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#000',
    flex: 1,
    // Android's canvas has its own 8 dp of padding.
    padding: Platform.OS === 'ios' ? 8 : 0,
  },
  surface: {
    flex: 1,
  },
  label: {
    backgroundColor: 'rgba(18,18,26,0.82)',
    borderRadius: 10,
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 10,
    maxWidth: '70%',
    overflow: 'hidden',
    paddingHorizontal: 8,
    paddingVertical: 3,
    position: 'absolute',
    right: 8,
    top: 8,
  },
  readOnly: {
    opacity: 0.55,
  },
});
