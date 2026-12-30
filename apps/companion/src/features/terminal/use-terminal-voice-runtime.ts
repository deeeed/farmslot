import { type Dispatch, type SetStateAction, useEffect, useState } from 'react';

import { getVoiceCopilotAvailability, getVoiceCopilotRuntimeState } from '../../lib/voice-copilot';

/**
 * Whether the selected model's engine works in this build; null while it is being checked. A
 * failure is shown to the user until another model, with its own engine, is selected.
 */
export function useTerminalVoiceRuntime(
  modelId: string,
  setWarning: Dispatch<SetStateAction<string | null>>,
  setMessage: Dispatch<SetStateAction<string>>,
): boolean | null {
  const [ready, setReady] = useState<boolean | null>(null);

  useEffect(() => {
    let disposed = false;
    let shown: string | null = null;
    const fail = (message: string) => {
      shown = message;
      setReady(false);
      setWarning(message);
      setMessage(message);
    };
    setReady(null);
    getVoiceCopilotRuntimeState(modelId)
      .then((state) => {
        if (disposed) return;
        if (state.available) setReady(true);
        else fail(state.message);
      })
      .catch((error: unknown) => {
        if (!disposed)
          fail(
            `Voice runtime check failed: ${error instanceof Error ? error.message : String(error)}`,
          );
      });
    return () => {
      disposed = true;
      if (shown === null) return;
      // Newer messages from other sources stay.
      setWarning((current) => (current === shown ? null : current));
      setMessage((current) =>
        current === shown ? getVoiceCopilotAvailability().message : current,
      );
    };
  }, [modelId, setMessage, setWarning]);

  return ready;
}
