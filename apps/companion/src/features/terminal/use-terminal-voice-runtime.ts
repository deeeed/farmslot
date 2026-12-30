import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import { getVoiceCopilotAvailability, getVoiceCopilotRuntimeState } from '../../lib/voice-copilot';

interface TerminalVoiceRuntime {
  /** Whether the selected model's engine works in this build; null while it is being checked. */
  ready: boolean | null;
  /** Shows a warning that only holds for the selected model, and goes away with it. */
  showModelWarning: (message: string) => void;
}

export function useTerminalVoiceRuntime(
  modelId: string,
  setWarning: Dispatch<SetStateAction<string | null>>,
  setMessage: Dispatch<SetStateAction<string>>,
): TerminalVoiceRuntime {
  const [checked, setChecked] = useState<{ modelId: string; ready: boolean } | null>(null);
  const shownWarning = useRef<string | null>(null);

  const showModelWarning = useCallback(
    (message: string) => {
      shownWarning.current = message;
      setWarning(message);
    },
    [setWarning],
  );

  useEffect(() => {
    let disposed = false;
    let shownMessage: string | null = null;
    // Newer warnings from other sources stay.
    const clearModelWarning = () => {
      const shown = shownWarning.current;
      shownWarning.current = null;
      if (shown !== null) setWarning((current) => (current === shown ? null : current));
    };
    const fail = (message: string) => {
      shownMessage = message;
      setChecked({ modelId, ready: false });
      shownWarning.current = message;
      setWarning(message);
      setMessage(message);
    };
    getVoiceCopilotRuntimeState(modelId)
      .then((state) => {
        if (disposed) return;
        if (!state.available) {
          fail(state.message);
          return;
        }
        clearModelWarning();
        setChecked({ modelId, ready: true });
      })
      .catch((error: unknown) => {
        const cause = error instanceof Error ? error.message : String(error);
        if (!disposed) fail(`Voice runtime check failed: ${cause}`);
      });
    return () => {
      disposed = true;
      clearModelWarning();
      if (shownMessage === null) return;
      setMessage((current) =>
        current === shownMessage ? getVoiceCopilotAvailability().message : current,
      );
    };
  }, [modelId, setMessage, setWarning]);

  return { ready: checked?.modelId === modelId ? checked.ready : null, showModelWarning };
}
