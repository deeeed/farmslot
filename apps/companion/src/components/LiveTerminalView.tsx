import { terminalSurfaceAvailable } from '@t3tools/mobile-terminal-native';
import React, { forwardRef, useCallback, useState } from 'react';

import { chooseTerminalEngine } from '../lib/native-terminal';
import { useTerminalPrefsStore } from '../store/terminal-prefs';

import { NativeTerminalView } from './NativeTerminalView';
import {
  XtermTerminalView,
  type XtermTerminalViewHandle,
  type XtermTerminalViewProps,
} from './XtermTerminalView';

/** The live terminal: the web one, or the experimental native one where it is on and available. */
export const LiveTerminalView = forwardRef<XtermTerminalViewHandle, XtermTerminalViewProps>(
  function LiveTerminalView(props, ref) {
    const enabled = useTerminalPrefsStore((s) => s.nativeTerminal);
    const [failed, setFailed] = useState(false);
    const handleFailure = useCallback((error: unknown) => {
      console.error('[terminal] native terminal failed, using the web terminal:', error);
      setFailed(true);
    }, []);
    if (chooseTerminalEngine(enabled, terminalSurfaceAvailable, failed) === 'native')
      return <NativeTerminalView {...props} ref={ref} onFailure={handleFailure} />;
    return <XtermTerminalView {...props} ref={ref} />;
  },
);
