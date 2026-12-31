import { terminalSurfaceAvailable } from '@t3tools/mobile-terminal-native';
import React, { forwardRef, useCallback, useEffect, useRef, useState } from 'react';

import { chooseTerminalEngine } from '../lib/native-terminal';
import { useTerminalPrefsStore } from '../store/terminal-prefs';

import { NativeTerminalView } from './NativeTerminalView';
import {
  XtermTerminalView,
  type XtermTerminalViewHandle,
  type XtermTerminalViewProps,
} from './XtermTerminalView';

export type LiveTerminalViewProps = XtermTerminalViewProps & {
  /** The other engine took over mid-stream and starts from old text; send it the current screen. */
  onEngineChange?: () => void;
};

/** The live terminal: the web one, or the experimental native one where it is on and available. */
export const LiveTerminalView = forwardRef<XtermTerminalViewHandle, LiveTerminalViewProps>(
  function LiveTerminalView({ onEngineChange, ...props }, ref) {
    const enabled = useTerminalPrefsStore((s) => s.nativeTerminal);
    const [failed, setFailed] = useState(false);
    const handleFailure = useCallback((error: unknown) => {
      console.error('[terminal] native terminal failed, using the web terminal:', error);
      setFailed(true);
    }, []);
    const engine = chooseTerminalEngine(enabled, terminalSurfaceAvailable, failed);
    const shownEngineRef = useRef(engine);
    useEffect(() => {
      if (shownEngineRef.current === engine) return;
      shownEngineRef.current = engine;
      onEngineChange?.();
    }, [engine, onEngineChange]);
    if (engine === 'native')
      return <NativeTerminalView {...props} ref={ref} onFailure={handleFailure} />;
    return <XtermTerminalView {...props} ref={ref} />;
  },
);
